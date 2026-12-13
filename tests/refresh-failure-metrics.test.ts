import { describe, expect, it, vi, afterEach } from "vitest";

import { GeoDatabase } from "../src/ambetter/geo-db.js";
import { ZipDataset } from "../src/ambetter/geo-zip.js";
import {
  TARGET,
  facility,
  individual,
  makeDataSource,
  makeMockFetch,
  shardUrl,
} from "./fixtures.js";

const ROWS = [
  { zip: "75013", city: "Allen", state: "TX", latitude: 33.1, longitude: -96.66 },
  { zip: "78503", city: "McAllen", state: "TX", latitude: 26.28, longitude: -98.22 },
];

function doc(npi: string, last: string) {
  return individual({
    npi,
    name: { first: "Doc", middle: "", last },
    specialty: ["Internal Medicine: Interventional Cardiology"],
    addresses: [{ address: "1 Main St", city: "Allen", state: "TX", zip: "75013", phone: "9725550000" }],
    plans: [{ plan_id_type: "HIOS-PLAN-ID", plan_id: TARGET, network_tier: "PREFERRED", years: [2027] }],
  });
}
const cvsAllen = () =>
  facility({
    npi: "7777777777",
    facility_name: "CVS #08394",
    facility_type: ["PHARMACY"],
    addresses: [{ address: "1210 N Alma Dr", city: "Allen", state: "TX", zip: "75013", phone: "2143830174" }],
    plans: [{ plan_id_type: "HIOS-PLAN-ID", plan_id: TARGET, network_tier: "PREFERRED", years: [2027] }],
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("job-level failure handling", () => {
  it("lease-acquisition failure during forced refresh: recorded per-shard, not published, active preserved, leases released", async () => {
    const mock = makeMockFetch({
      individualShards: [[doc("1111111111", "Old")]],
      facilityShards: [[cvsAllen()]],
    });
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const first = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(first.status).toBe("ok");
    expect((await ds.geo.active())?.queryByNpi("1111111111")).toHaveLength(1);

    // Upstream shard 0 changes; forced refresh would reprocess it.
    const shard0 = shardUrl("individual", 0);
    mock.bodies.set(shard0, JSON.stringify([doc("1212121212", "New")]));
    mock.etagOverrides.set(shard0, '"moved-v2"');

    const setSpy = vi.spyOn(globalThis, "setInterval");
    const clearSpy = vi.spyOn(globalThis, "clearInterval");
    ds.geo.setJobFaultInjectionForTest({ failLeaseForUrls: new Set([shard0]) });
    const failed = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30, force: true });
    expect(failed.status).toBe("partial");
    expect(failed.mode).toBe("refresh");
    // Every shard in the failed job is reported by URL.
    const errorUrls = failed.errors.map((e) => e.url);
    expect(errorUrls).toContain(shard0);
    expect(errorUrls).toContain(shardUrl("facility", 0));
    expect(failed.errors.map((e) => e.error).join(" ")).toContain("job failed before processing");
    expect(failed.progress.shardsFailed).toBe(2);
    // Not published: old active DB intact, new record absent.
    const active = await ds.geo.active();
    expect(active?.queryByNpi("1111111111")).toHaveLength(1);
    expect(active?.queryByNpi("1212121212")).toHaveLength(0);
    // Building DB marks the shard error (not inherited ok).
    const building = new GeoDatabase(ds.config.geoBuildingDbPath);
    await building.open();
    expect(building.processedShards().get(shard0)?.status).toBe("error");
    building.close();
    // Leases released despite the job failure.
    expect(ds.cache.isBusy(ds.cache.filePathForUrl(shard0))).toBe(false);
    // Monitor interval cleaned up on the failure path too.
    const handles = setSpy.mock.results
      .filter((_, i) => setSpy.mock.calls[i]?.[1] === 30_000)
      .map((r) => r.value);
    expect(handles.length).toBeGreaterThanOrEqual(1);
    for (const h of handles) expect(clearSpy.mock.calls.some((c) => c[0] === h)).toBe(true);

    // Clearing the fault lets the same refresh complete and publish.
    ds.geo.setJobFaultInjectionForTest({});
    const ok = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30, force: true });
    expect(ok.status).toBe("ok");
    expect((await ds.geo.active())?.queryByNpi("1212121212")).toHaveLength(1);
  });

  it("download failure is recorded with downloadsFailed and does not publish", async () => {
    const mock = makeMockFetch({
      individualShards: [[doc("1111111111", "Old")], [doc("2222222222", "Other")]],
      facilityShards: [[cvsAllen()]],
    });
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    mock.failUrls.add(shardUrl("individual", 1));
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(res.status).toBe("partial");
    expect(res.progress.downloadsFailed).toBe(1);
    expect(res.progress.downloadsSucceeded).toBe(2);
    expect(res.errors.map((e) => e.url)).toContain(shardUrl("individual", 1));
    expect(ds.geo.hasActiveDb()).toBe(false);
  });

  it("parse failure is not a download failure and leaves no partial shard records", async () => {
    const mock = makeMockFetch({
      individualShards: [[doc("1111111111", "Old")]],
      facilityShards: [[cvsAllen()]],
    });
    mock.bodies.set(shardUrl("individual", 0), "[{broken");
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(res.status).toBe("partial");
    expect(res.progress.downloadsFailed).toBe(0);
    expect(res.progress.downloadsSucceeded).toBe(2);
    expect(res.progress.shardsFailed).toBe(1);
    const building = new GeoDatabase(ds.config.geoBuildingDbPath);
    await building.open();
    expect(building.queryByNpi("1111111111")).toHaveLength(0);
    building.close();
  });

  it("multiple jobs failing independently are each recorded with their shard URLs", async () => {
    const indiv = Array.from({ length: 6 }, (_, i) => [doc(String(1000000000 + i), `Doc${i}`)]);
    const mock = makeMockFetch({ individualShards: indiv, facilityShards: [[cvsAllen()]] });
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    // Jobs: [indiv0..4] and [indiv5, facility0]. Fail the first lease of each.
    ds.geo.setJobFaultInjectionForTest({
      failLeaseForUrls: new Set([shardUrl("individual", 0), shardUrl("individual", 5)]),
    });
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    // No shard committed and no prior active DB: unavailable (not partial).
    expect(res.status).toBe("unavailable");
    const errorUrls = res.errors.map((e) => e.url);
    expect(errorUrls).toContain(shardUrl("individual", 0));
    expect(errorUrls).toContain(shardUrl("individual", 5));
    expect(res.progress.shardsFailed).toBe(7); // every shard in both failed jobs
    expect(ds.geo.hasActiveDb()).toBe(false);
  });
});

describe("per-build metrics isolation", () => {
  it("second build on the same Downloader reports only its own deltas; lifetime totals remain separate", async () => {
    const mock = makeMockFetch({
      individualShards: [[doc("1111111111", "Old")], [doc("2222222222", "Other")]],
      facilityShards: [[cvsAllen()]],
    });
    const ds = await makeDataSource(mock.fetchFn, {
      zipDataset: new ZipDataset(ROWS),
      maxConcurrentDownloads: 4,
    });
    const first = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(first.status).toBe("ok");
    expect(first.progress.bytesDownloaded).toBeGreaterThan(0);
    const lifetimeAfterFirst = ds.downloader.getStats();
    expect(lifetimeAfterFirst.totalBytesDownloaded).toBeGreaterThanOrEqual(first.progress.bytesDownloaded);
    expect(first.progress.processLifetime?.bytesDownloaded).toBe(lifetimeAfterFirst.totalBytesDownloaded);
    expect(first.progress.maxActiveDownloads).toBeLessThanOrEqual(4);
    expect(first.progress.maxActiveDownloads).toBeGreaterThanOrEqual(1);

    // Second build: forced refresh re-downloads every shard.
    const second = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30, force: true });
    expect(second.status).toBe("ok");
    const lifetimeAfterSecond = ds.downloader.getStats();
    // Per-build bytes = only this build's downloads (matches its files list),
    // while lifetime keeps accumulating across both builds.
    const secondFilesBytes = (second.files_downloaded ?? []).reduce((s, f) => s + f.bytesDownloaded, 0);
    expect(second.progress.bytesDownloaded).toBe(secondFilesBytes);
    expect(second.progress.downloadNetworkMs).toBeGreaterThanOrEqual(0);
    expect(second.progress.downloadNetworkMs).toBeLessThanOrEqual(lifetimeAfterSecond.totalNetworkMs);
    expect(second.progress.processLifetime?.bytesDownloaded).toBe(lifetimeAfterSecond.totalBytesDownloaded);
    expect(lifetimeAfterSecond.totalBytesDownloaded).toBeGreaterThan(lifetimeAfterFirst.totalBytesDownloaded);
    expect(second.progress.maxActiveDownloads).toBeLessThanOrEqual(4);

    // Third ensure is a pure reuse: per-build metrics are zero even though
    // lifetime counters are large — peaks/gauges do not leak across builds.
    const third = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(third.mode).toBe("reuse");
    expect(third.progress.bytesDownloaded).toBe(0);
    expect(third.progress.downloadNetworkMs).toBe(0);
    expect(third.progress.downloadQueueWaitMs).toBe(0);
    expect(third.progress.maxActiveDownloads).toBe(0);
    expect(ds.downloader.getStats().totalBytesDownloaded).toBeGreaterThan(0);
    expect(ds.downloader.getStats().maxActiveDownloads).toBeGreaterThanOrEqual(1);
  });
});
