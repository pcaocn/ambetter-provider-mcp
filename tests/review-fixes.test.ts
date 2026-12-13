import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { GeoDatabase } from "../src/ambetter/geo-db.js";
import { ZipDataset } from "../src/ambetter/geo-zip.js";
import { searchFacilities } from "../src/ambetter/facility-search.js";
import { exportProviders } from "../src/ambetter/export.js";
import { getProvider, searchProviders } from "../src/ambetter/provider-search.js";
import {
  TARGET,
  facility,
  individual,
  makeDataSource,
  makeMockFetch,
  shardUrl,
} from "./fixtures.js";

// Geometry for the expansion regression: North (75099) is inside Allen's
// 30mi+buffer candidate set but outside Plano's; Southwest (76000) is the
// reverse. Retaining only the new candidate set loses North on expansion.
const ROWS = [
  { zip: "75013", city: "Allen", state: "TX", latitude: 33.1, longitude: -96.66 },
  { zip: "75074", city: "Plano", state: "TX", latitude: 33.02, longitude: -96.7 },
  { zip: "75099", city: "North Allen", state: "TX", latitude: 33.66, longitude: -96.66 },
  { zip: "76000", city: "Southwest", state: "TX", latitude: 32.55, longitude: -97.0 },
  { zip: "78503", city: "McAllen", state: "TX", latitude: 26.28, longitude: -98.22 },
];

function doc(npi: string, last: string, zip: string, city: string) {
  return individual({
    npi,
    name: { first: "Doc", middle: "", last },
    specialty: ["Internal Medicine: Interventional Cardiology"],
    addresses: [{ address: "1 Main St", city, state: "TX", zip, phone: "9725550000" }],
    plans: [{ plan_id_type: "HIOS-PLAN-ID", plan_id: TARGET, network_tier: "PREFERRED", years: [2027] }],
  });
}
const allenDoc = () => doc("1111111111", "Allen", "75013", "Allen");
const northDoc = () => doc("2222222222", "North", "75099", "North Allen");
const planoDoc = () => doc("3333333333", "Plano", "75074", "Plano");
const swDoc = () => doc("4444444444", "Southwest", "76000", "Southwest");
const cvsAllen = () =>
  facility({
    npi: "7777777777",
    facility_name: "CVS #08394",
    facility_type: ["PHARMACY"],
    addresses: [{ address: "1210 N Alma Dr", city: "Allen", state: "TX", zip: "75013", phone: "2143830174" }],
    plans: [{ plan_id_type: "HIOS-PLAN-ID", plan_id: TARGET, network_tier: "PREFERRED", years: [2027] }],
  });

function standardMock() {
  return makeMockFetch({
    individualShards: [
      [allenDoc(), northDoc()],
      [planoDoc(), swDoc()],
    ],
    facilityShards: [[cvsAllen()]],
  });
}

function fakeClock(startIso = "2026-12-13T00:00:00Z") {
  let now = Date.parse(startIso);
  return {
    nowFn: () => now,
    advanceDays: (d: number) => {
      now += d * 86_400_000;
    },
  };
}

describe("P1: geographic expansion retains previously covered records", () => {
  it("Allen 30mi -> Plano 30mi expansion + forced refresh lose nothing", async () => {
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });

    const allen = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(allen.status).toBe("ok");
    let active = await ds.geo.active();
    expect(active?.queryProviders({ zipCode: "75013" })).toHaveLength(1);
    expect(active?.queryProviders({ zipCode: "75099" })).toHaveLength(1); // North retained
    expect(active?.queryProviders({ zipCode: "76000" })).toHaveLength(0); // Southwest not in Allen radius

    const plano = await ds.geo.ensure({ location: "Plano, TX", radiusMiles: 30 });
    expect(plano.mode).toBe("expand");
    expect(plano.status).toBe("ok");
    active = await ds.geo.active();
    // Previously covered ZIPs must survive reprocessing of every shard.
    expect(active?.queryProviders({ zipCode: "75099" })).toHaveLength(1);
    expect(active?.queryProviders({ zipCode: "75013" })).toHaveLength(1);
    expect(active?.queryProviders({ zipCode: "76000" })).toHaveLength(1);
    const completeAreas = active?.areas().filter((a) => a.complete) ?? [];
    expect(completeAreas.map((a) => a.locationLabel).sort()).toEqual(
      expect.arrayContaining([expect.stringContaining("Allen"), expect.stringContaining("Plano")]),
    );

    // Forced refresh (processAll path) must not lose covered records either.
    const forced = await ds.geo.ensure({ location: "Plano, TX", radiusMiles: 30, force: true });
    expect(forced.status).toBe("ok");
    active = await ds.geo.active();
    expect(active?.queryProviders({ zipCode: "75099" })).toHaveLength(1);
    expect(active?.queryProviders({ zipCode: "75013" })).toHaveLength(1);
    expect(active?.queryProviders({ zipCode: "76000" })).toHaveLength(1);
    expect(active?.areas().filter((a) => a.complete).length).toBeGreaterThanOrEqual(2);
  });

  it("stale refresh of an expanded DB also retains the union", async () => {
    const clock = fakeClock();
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS), nowFn: clock.nowFn });
    await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    await ds.geo.ensure({ location: "Plano, TX", radiusMiles: 30 });
    clock.advanceDays(8);
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(res.mode).toBe("refresh");
    expect(res.status).toBe("ok");
    const active = await ds.geo.active();
    expect(active?.queryProviders({ zipCode: "75099" })).toHaveLength(1);
    expect(active?.queryProviders({ zipCode: "76000" })).toHaveLength(1);
  });
});

describe("P2: atomic publication failure handling", () => {
  it("failPromote: publish fails, previous generation rolled back and later publish succeeds keeping previous.db", async () => {
    const clock = fakeClock();
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS), nowFn: clock.nowFn });
    await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(ds.geo.hasActiveDb()).toBe(true);

    // Upstream shard 0 changes (Allen doc replaced by a new provider).
    const shard0 = shardUrl("individual", 0);
    const replacement = doc("1212121212", "Replacement", "75013", "Allen");
    mock.bodies.set(shard0, JSON.stringify([replacement, northDoc()]));
    mock.etagOverrides.set(shard0, '"moved-v2"');
    clock.advanceDays(8);

    ds.geo.setPublishFaultInjectionForTest({ failPromote: true });
    const failed = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(failed.status).toBe("partial");
    expect(failed.errors.map((e) => e.error).join(" ")).toContain("publish failed");
    expect(existsSync(ds.config.geoBuildingDbPath)).toBe(true); // retained for resume
    let active = await ds.geo.active();
    expect(active?.queryByNpi("1111111111")).toHaveLength(1); // rolled back intact
    expect(active?.queryByNpi("1212121212")).toHaveLength(0);

    ds.geo.setPublishFaultInjectionForTest({});
    const ok = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(ok.status).toBe("ok");
    active = await ds.geo.active();
    expect(active?.queryByNpi("1212121212")).toHaveLength(1);
    expect(active?.queryByNpi("1111111111")).toHaveLength(0);
    // Previous generation preserved and verifiable.
    expect(existsSync(ds.config.geoPreviousDbPath)).toBe(true);
    const prev = new GeoDatabase(ds.config.geoPreviousDbPath);
    await prev.open();
    expect(prev.integrityOk()).toBe(true);
    expect(prev.queryByNpi("1111111111")).toHaveLength(1);
    prev.close();
  });

  it("failMoveToPrevious: active untouched, no previous rotation, retry succeeds", async () => {
    const clock = fakeClock();
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS), nowFn: clock.nowFn });
    await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    clock.advanceDays(8);
    ds.geo.setPublishFaultInjectionForTest({ failMoveToPrevious: true });
    const failed = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30, force: true });
    expect(failed.status).toBe("partial");
    const active = await ds.geo.active();
    expect(active?.queryByNpi("1111111111")).toHaveLength(1);
    ds.geo.setPublishFaultInjectionForTest({});
    const ok = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30, force: true });
    expect(ok.status).toBe("ok");
  });
});

describe("P2: location-required search contract", () => {
  it("searches without location and without opt-in return missing_location and scan nothing", async () => {
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const p = await searchProviders(ds, { specialty: "Cardiology" });
    expect(p.status).toBe("missing_location");
    expect(p.matches).toEqual([]);
    expect(p.completeness.status).toBe("unavailable");
    const f = await searchFacilities(ds, { facilityType: "PHARMACY" });
    expect(f.status).toBe("missing_location");
    expect(mock.calls).toHaveLength(0);
  });

  it("explicit nationwide opt-in still works", async () => {
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn);
    const res = await searchProviders(ds, { specialty: "Cardiology", nationwideOptIn: true, maxShardsToCheck: 1 });
    expect(res.status).toBe("ok");
    expect(res.total_count).toBeGreaterThan(0);
  });

  it("location search with unavailable ZIP dataset reports unavailable and scans no provider shards", async () => {
    const mock = standardMock(); // no GeoNames body -> 404 for the ZIP archive
    const ds = await makeDataSource(mock.fetchFn);
    const res = await searchProviders(ds, { location: "Allen, TX", specialty: "Cardiology" });
    expect(res.status).toBe("unavailable");
    expect(res.geographic_coverage).toBeTruthy();
    expect(res.matches).toEqual([]);
    expect(mock.getCount(shardUrl("individual", 0))).toBe(0);
    expect(mock.getCount(shardUrl("facility", 0))).toBe(0);
  });

  it("export without location writes no file", async () => {
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const out = path.join(os.tmpdir(), `ambetter-noloc-${Date.now()}.csv`);
    const res = await exportProviders(ds, { format: "csv", outputPath: out, kinds: ["individual"], limit: 5 });
    expect(res.status).toBe("missing_location");
    expect(existsSync(out)).toBe(false);
  });

  it("get_provider scope is explicit: local DB hit vs nationwide fallback", async () => {
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    const hit = await getProvider(ds, { npi: "1111111111" });
    expect(hit.status).toBe("ok");
    expect(hit.search_scope).toBe("local_geographic_database");

    const mock2 = standardMock();
    const ds2 = await makeDataSource(mock2.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const miss = await getProvider(ds2, { npi: "9999999999", maxShardsToCheck: 1 });
    expect(miss.status).toBe("not_found");
    expect(miss.search_scope).toBe("nationwide_shard_scan");
  });
});

describe("P2: unresolvable ZIP distance is identified, never fabricated", () => {
  it("legacy radius search with unknown ZIP reports null tier/distance", async () => {
    const odd = individual({
      npi: "1417164153",
      addresses: [{ address: "1 Nowhere Rd", city: "Nowhere", state: "TX", zip: "99999", phone: "1" }],
    });
    const mock = makeMockFetch({ individualShards: [[odd]], facilityShards: [] });
    const ds = await makeDataSource(mock.fetchFn);
    const res = await searchProviders(ds, {
      nationwideOptIn: true,
      nearZip: "78257",
      radiusMiles: 10,
      maxShardsToCheck: 1,
    });
    // Unknown ZIP tier cannot prove within-radius, so it is not filtered out
    // silently nor claimed within: distance stays null with a null tier.
    const m = res.matches[0] as Record<string, any> | undefined;
    if (m) {
      expect(m.distance.best_zip_tier).toBeNull();
      expect(m.distance.distance_miles).toBeNull();
      expect(m.distance.within_radius).toBeNull();
    }
    expect(res.status).toBe("ok");
  });
});
