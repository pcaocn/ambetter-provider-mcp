import { existsSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { GeoDatabase } from "../src/ambetter/geo-db.js";
import { partitionJobs, SHARDS_PER_JOB } from "../src/ambetter/geo-coverage.js";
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

function allenDoc(npi = "1111111111", last = "Padala") {
  return individual({
    npi,
    name: { first: "Doc", middle: "", last },
    specialty: ["Internal Medicine: Interventional Cardiology"],
    addresses: [{ address: "1105 Central Expy N", city: "Allen", state: "TX", zip: "75013", phone: "9727471000" }],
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

describe("job scheduling", () => {
  it.each([
    [1, 1],
    [5, 1],
    [6, 2],
    [10, 2],
    [11, 3],
  ])("%i shards -> %i job(s)", (n, expectedJobs) => {
    const items = Array.from({ length: n }, (_, i) => `shard-${i}`);
    const jobs = partitionJobs(items);
    expect(jobs).toHaveLength(expectedJobs);
    expect(jobs.every((j) => j.length <= SHARDS_PER_JOB)).toBe(true);
    expect(SHARDS_PER_JOB).toBe(5);
  });

  it("partitions the combined provider+facility list (kinds scheduled together)", async () => {
    const mock = makeMockFetch({
      individualShards: [[allenDoc()], [allenDoc("2222222222", "B")], [allenDoc("3333333333", "C")]],
      facilityShards: [[cvsAllen()], [cvsAllen()]],
    });
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(res.completeness.status).toBe("complete");
    expect(res.progress.jobsTotal).toBe(1); // ceil(5/5) across both kinds
    expect(res.progress.shardsCommitted).toBe(5);
    expect(res.progress.shardsFailed).toBe(0);
  });
});

describe("parallel execution", () => {
  it("downloads overlap across jobs (concurrency observed) with correctly committed records", async () => {
    const indiv = Array.from({ length: 10 }, (_, i) => [allenDoc(String(1000000000 + i), `Doc${i}`)]);
    const mock = makeMockFetch({ individualShards: indiv, facilityShards: [[cvsAllen()]] });
    let concurrent = 0;
    let maxConcurrent = 0;
    const base = mock.fetchFn;
    const instrumented = (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      const isShardGet = url.includes("provider_individual") && (init?.method ?? "GET") === "GET";
      if (isShardGet) {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((r) => setTimeout(r, 60));
      }
      try {
        return await base(input as string, init);
      } finally {
        if (isShardGet) concurrent--;
      }
    }) as typeof fetch;
    const ds = await makeDataSource(instrumented, { zipDataset: new ZipDataset(ROWS) });
    const t0 = Date.now();
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    const elapsed = Date.now() - t0;
    expect(res.completeness.status).toBe("complete");
    expect(res.errors).toHaveLength(0);
    expect(maxConcurrent).toBeGreaterThanOrEqual(2); // downloads overlapped (semaphore cap is 2)
    expect(maxConcurrent).toBeLessThanOrEqual(2);
    expect(elapsed).toBeLessThan(1500); // 11 shards x 60ms serial downloads alone would be 660ms+parse overhead if fully sequential jobs parsing
    const active = await ds.geo.active();
    expect(active?.counts().providers).toBe(10);
    expect(active?.counts().facilities).toBe(1);
    expect(res.progress.jobsTotal).toBe(3); // ceil(11/5)
    expect(res.progress.jobsCompleted).toBe(3);
    expect(res.progress.shardsCommitted).toBe(11);
  });

  it("serialized writer commits concurrent jobs exactly once (no nested-transaction errors)", async () => {
    // Same provider in every shard: parallel jobs race to insert it; the
    // single serialized writer must produce exactly one row, no errors.
    const indiv = Array.from({ length: 8 }, () => [allenDoc()]);
    const mock = makeMockFetch({ individualShards: indiv, facilityShards: [[cvsAllen()]] });
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(res.completeness.status).toBe("complete");
    expect(res.errors).toHaveLength(0);
    expect(res.progress.providersRetained).toBe(1);
    const active = await ds.geo.active();
    expect(active?.queryByNpi("1111111111")).toHaveLength(1);
  });
});

describe("cache safety under parallel jobs", () => {
  it("leased shards cannot be evicted mid-build even with a 1-byte cache limit; raw files deleted on success", async () => {
    const indiv = Array.from({ length: 6 }, (_, i) => [allenDoc(String(1000000000 + i), `Doc${i}`)]);
    const mock = makeMockFetch({ individualShards: indiv, facilityShards: [[cvsAllen()]] });
    const ds = await makeDataSource(mock.fetchFn, {
      zipDataset: new ZipDataset(ROWS),
      maxCacheBytes: 1, // absurdly small: LRU wants to evict everything
    });
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(res.completeness.status).toBe("complete");
    expect(res.progress.providersRetained).toBe(6);
    expect(res.progress.peakRawCacheBytes).toBeGreaterThan(1); // temporarily over limit while leased
    // All raw shards deleted after successful ingestion.
    for (let i = 0; i < 6; i++) {
      expect(await ds.cache.readEntry(shardUrl("individual", i))).toBeNull();
    }
    expect(res.progress.rawCacheBytes).toBeLessThan(res.progress.peakRawCacheBytes);
  });

  it("leases are released after failure: retained failed shard can be evicted by later cleanup", async () => {
    const mock = makeMockFetch({
      individualShards: [[allenDoc()], [allenDoc("2222222222", "Bad")]],
      facilityShards: [[cvsAllen()]],
    });
    const badUrl = shardUrl("individual", 1);
    mock.bodies.set(badUrl, "{malformed");
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(res.status).toBe("partial");
    // Failed shard raw retained for retry...
    expect(await ds.cache.readEntry(badUrl)).not.toBeNull();
    expect(existsSync(ds.cache.filePathForUrl(badUrl))).toBe(true);
    // ...but its lease was released: a later size cleanup can evict it.
    await ds.cache.cleanup({ maxBytes: 1 });
    expect(await ds.cache.readEntry(badUrl)).toBeNull();
  });
});

describe("failure isolation and retry", () => {
  it("one malformed shard fails without partial inserts; others commit; retry succeeds", async () => {
    const good = allenDoc("1111111111", "Good");
    const halfBadFirst = allenDoc("2222222222", "Halfbad");
    const mock = makeMockFetch({
      individualShards: [[good], [halfBadFirst]],
      facilityShards: [[cvsAllen()]],
    });
    const badUrl = shardUrl("individual", 1);
    // Valid first record then malformed element: stream yields one record
    // then throws -- nothing from this shard may be committed.
    mock.bodies.set(badUrl, `[${JSON.stringify(halfBadFirst)},{broken json]`);
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(res.status).toBe("partial");
    expect(res.progress.shardsFailed).toBe(1);
    expect(res.progress.shardsCommitted).toBe(2); // good individual + facility
    const building = new GeoDatabase(ds.config.geoBuildingDbPath);
    await building.open();
    expect(building.queryByNpi("2222222222")).toHaveLength(0); // no partial insert
    expect(building.queryByNpi("1111111111")).toHaveLength(1);
    expect(building.processedShards().get(badUrl)?.status).toBe("error");
    building.close();
    expect(ds.geo.hasActiveDb()).toBe(false);

    // Fix upstream; retry resumes and completes.
    mock.bodies.set(badUrl, JSON.stringify([halfBadFirst]));
    mock.etagOverrides.set(badUrl, '"fixed-v2"');
    const retry = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(retry.status).toBe("ok");
    const active = await ds.geo.active();
    expect(active?.queryByNpi("2222222222")).toHaveLength(1);
  });
});
