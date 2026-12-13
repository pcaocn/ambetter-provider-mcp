import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { loadConfig, findProjectRoot } from "../src/config.js";
import { ZipDataset } from "../src/ambetter/geo-zip.js";
import { searchFacilities } from "../src/ambetter/facility-search.js";
import { getProvider, searchProviders } from "../src/ambetter/provider-search.js";
import {
  OTHER_PLAN,
  TARGET,
  facility,
  individual,
  makeDataSource,
  makeMockFetch,
  shardUrl,
} from "./fixtures.js";

const ROWS = [
  { zip: "75013", city: "Allen", state: "TX", latitude: 33.1, longitude: -96.66 },
  { zip: "75002", city: "Allen", state: "TX", latitude: 33.08, longitude: -96.65 },
  { zip: "75074", city: "Plano", state: "TX", latitude: 33.02, longitude: -96.7 },
  { zip: "75033", city: "Frisco", state: "TX", latitude: 33.15, longitude: -96.82 },
  { zip: "75001", city: "Princeton", state: "TX", latitude: 33.45, longitude: -96.9 },
  { zip: "78503", city: "McAllen", state: "TX", latitude: 26.28, longitude: -98.22 },
  { zip: "73301", city: "Austin", state: "TX", latitude: 30.27, longitude: -97.74 },
];

const allenCardio = () =>
  individual({
    npi: "1111111111",
    name: { first: "Arun", middle: "", last: "Padala" },
    specialty: ["Internal Medicine: Interventional Cardiology"],
    addresses: [{ address: "1105 Central Expy N", address_2: "Ste 120", city: "Allen", state: "TX", zip: "75013", phone: "9727471000" }],
    plans: [{ plan_id_type: "HIOS-PLAN-ID", plan_id: TARGET, network_tier: "PREFERRED", years: [2027] }],
  });
const mcallenCardio = () =>
  individual({
    npi: "2222222222",
    name: { first: "Khaled", middle: "", last: "Sherif" },
    specialty: ["Internal Medicine: Interventional Cardiology"],
    addresses: [{ address: "1200 E Savannah Ave", city: "McAllen", state: "TX", zip: "78503", phone: "9563628400" }],
    plans: [{ plan_id_type: "HIOS-PLAN-ID", plan_id: TARGET, network_tier: "PREFERRED", years: [2027] }],
  });
const austinDoc = () =>
  individual({
    npi: "3333333333",
    addresses: [{ address: "1 Congress Ave", city: "Austin", state: "TX", zip: "73301", phone: "5125550000" }],
  });
const planoCardio = () =>
  individual({
    npi: "4444444444",
    name: { first: "Pat", middle: "", last: "Plano" },
    specialty: ["Internal Medicine: Interventional Cardiology"],
    addresses: [{ address: "6200 W Parker Rd", city: "Plano", state: "TX", zip: "75074", phone: "9725550000" }],
    plans: [{ plan_id_type: "HIOS-PLAN-ID", plan_id: TARGET, network_tier: "PREFERRED", years: [2027] }],
  });
const farDoc = () =>
  individual({
    npi: "5555555555",
    name: { first: "Fay", middle: "", last: "Far" },
    specialty: ["Internal Medicine: Interventional Cardiology"],
    addresses: [{ address: "1 Far Rd", city: "Princeton", state: "TX", zip: "75001", phone: "9725551111" }],
    plans: [{ plan_id_type: "HIOS-PLAN-ID", plan_id: TARGET, network_tier: "PREFERRED", years: [2027] }],
  });
const txHealthAllen = () =>
  facility({
    npi: "6666666666",
    facility_name: "Texas Health Presbyterian Hospital Allen",
    facility_type: ["HOSPITAL"],
    addresses: [{ address: "1105 Central Expy N", city: "Allen", state: "TX", zip: "75013", phone: "9727471000" }],
    plans: [{ plan_id_type: "HIOS-PLAN-ID", plan_id: TARGET, network_tier: "PREFERRED", years: [2026] }],
  });
const cvsAllen = () =>
  facility({
    npi: "7777777777",
    facility_name: "CVS #08394",
    facility_type: ["PHARMACY"],
    addresses: [{ address: "1210 N Alma Dr", city: "Allen", state: "TX", zip: "75013", phone: "2143830174" }],
    plans: [{ plan_id_type: "HIOS-PLAN-ID", plan_id: TARGET, network_tier: "PREFERRED", years: [2027] }],
  });
const krogerAllen = () =>
  facility({
    npi: "8888888888",
    facility_name: "KROGER PHARMACY",
    facility_type: ["PHARMACY"],
    addresses: [{ address: "1320 W McDermott Dr", city: "Allen", state: "TX", zip: "75013", phone: "2144950204" }],
    plans: [{ plan_id_type: "HIOS-PLAN-ID", plan_id: OTHER_PLAN, network_tier: "PREFERRED", years: [2027] }],
  });
const mcallenPharmacy = () =>
  facility({
    npi: "9999999998",
    facility_name: "CVS #16822",
    facility_type: ["PHARMACY"],
    addresses: [{ address: "7400 N 10th St", city: "McAllen", state: "TX", zip: "78503", phone: "9566869260" }],
  });

function standardMock() {
  return makeMockFetch({
    individualShards: [
      [allenCardio(), mcallenCardio()],
      [austinDoc(), planoCardio(), farDoc()],
    ],
    facilityShards: [
      [txHealthAllen(), cvsAllen()],
      [krogerAllen(), mcallenPharmacy()],
    ],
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

describe("ZIP dataset resolution and candidates", () => {
  it("resolves Allen, TX to a center ZIP and excludes far ZIPs at 30 miles", () => {
    const ds = new ZipDataset(ROWS);
    const center = ds.resolve("Allen, TX");
    expect(["75013", "75002"]).toContain(center.zip);
    const { zips } = ds.candidates(center.latitude, center.longitude, 30);
    expect(zips.has("75013")).toBe(true);
    expect(zips.has("75074")).toBe(true); // Plano within buffered radius
    expect(zips.has("78503")).toBe(false); // McAllen far away
    expect(zips.has("73301")).toBe(false); // Austin far away
  });

  it("rejects unknown locations clearly", () => {
    const ds = new ZipDataset(ROWS);
    expect(() => ds.resolve("Nowhereville, TX")).toThrow(/not found/);
    expect(() => ds.resolve({ zip: "00000" })).toThrow(/Unknown ZIP/);
  });
});

describe("geographic database build (spec tests 1-5)", () => {
  it("first request builds a complete local DB retaining only candidate-ZIP records; raw shards deleted", async () => {
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30, planId: TARGET, year: 2027 });
    expect(res.status).toBe("ok");
    expect(res.completeness.status).toBe("complete");
    expect(res.progress.individualShardsProcessed).toBe(2);
    expect(res.progress.facilityShardsProcessed).toBe(2);
    // Retained: Allen + Plano + Princeton(75001 within 30+buffer) providers; McAllen/Austin excluded.
    expect(res.progress.providersRetained).toBe(3);
    expect(res.progress.facilitiesRetained).toBe(3);
    expect(res.progress.maxBatchSize).toBeLessThanOrEqual(10);
    expect(ds.geo.hasActiveDb()).toBe(true);
    // Raw shards deleted after successful processing.
    for (const url of [shardUrl("individual", 0), shardUrl("individual", 1), shardUrl("facility", 0), shardUrl("facility", 1)]) {
      expect(await ds.cache.readEntry(url)).toBeNull();
      expect(existsSync(ds.cache.filePathForUrl(url))).toBe(false);
    }
    // Geo search answers from SQLite with centroid distances.
    const found = await searchProviders(ds, {
      location: "Allen, TX",
      specialty: "Cardiology",
      planId: TARGET,
      year: 2027,
      limit: 25,
    });
    expect(found.geographic_coverage?.mode).toBe("reuse");
    const names = found.matches.map((m) => m.display_name);
    expect(names).toContain("Arun Padala");
    expect(names).not.toContain("Khaled Sherif"); // McAllen excluded by geography, not substring
    const allen = found.matches.find((m) => m.display_name === "Arun Padala") as Record<string, any>;
    expect(allen.distance.basis).toBe("zip_centroid");
    expect(allen.distance.distance_miles).toBeLessThan(5);
  });

  it("schedules provider+facility shards together into parallel jobs of at most 5", async () => {
    const indiv = Array.from({ length: 12 }, () => [allenCardio()]);
    const fac = Array.from({ length: 12 }, () => [cvsAllen()]);
    const mock = makeMockFetch({ individualShards: indiv, facilityShards: fac });
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(res.completeness.status).toBe("complete");
    expect(res.progress.maxBatchSize).toBeLessThanOrEqual(5);
    expect(res.progress.jobsTotal).toBe(5); // ceil(24/5), kinds scheduled together
    expect(res.progress.batches).toBe(5);
    expect(res.progress.jobsCompleted).toBe(5);
    expect(res.progress.providersRetained).toBe(1); // deduped by NPI across parallel jobs
  });

  it("failed shard processing keeps the raw file, stays partial, and resumes on retry", async () => {
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const badUrl = shardUrl("individual", 1);
    mock.bodies.set(badUrl, "{malformed json");
    mock.etagOverrides.set(badUrl, '"broken-v1"');
    const first = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(first.status).toBe("partial");
    expect(first.completeness.status).toBe("partial");
    expect(ds.geo.hasActiveDb()).toBe(false);
    expect(existsSync(ds.config.geoBuildingDbPath)).toBe(true);
    // Failed shard raw file retained for retry.
    expect(await ds.cache.readEntry(badUrl)).not.toBeNull();
    // Fix upstream and retry: resumes to completion.
    mock.bodies.set(badUrl, JSON.stringify([austinDoc(), planoCardio(), farDoc()]));
    mock.etagOverrides.set(badUrl, '"fixed-v2"');
    const second = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(second.status).toBe("ok");
    expect(ds.geo.hasActiveDb()).toBe(true);
  });

  it("repeated searches reuse the database without downloading shards", async () => {
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    const getsBefore = mock.calls.filter((c) => c.startsWith("GET")).length;
    const s1 = await searchProviders(ds, { location: "Allen, TX", specialty: "Cardiology", limit: 25 });
    const s2 = await searchFacilities(ds, { location: "Allen, TX", facilityType: "PHARMACY", limit: 25 });
    const getsAfter = mock.calls.filter((c) => c.startsWith("GET")).length;
    expect(getsAfter).toBe(getsBefore);
    expect(s1.geographic_coverage?.mode).toBe("reuse");
    expect(s1.files_checked).toHaveLength(0);
    const facNames = s2.matches.map((m) => m.display_name);
    expect(facNames).toContain("CVS #08394");
    expect(facNames).toContain("KROGER PHARMACY");
    expect(facNames).not.toContain("CVS #16822"); // McAllen pharmacy excluded
  });
});

describe("coverage reuse and expansion (spec tests 6-9)", () => {
  it("smaller radius reuses existing coverage", async () => {
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    const gets = mock.calls.filter((c) => c.startsWith("GET")).length;
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 10 });
    expect(res.mode).toBe("reuse");
    expect(mock.calls.filter((c) => c.startsWith("GET")).length).toBe(gets);
  });

  it("larger radius expands coverage and reprocesses shards", async () => {
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const small = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 5 });
    expect(small.status).toBe("ok");
    const activeBefore = await ds.geo.active();
    const farBefore = activeBefore?.queryProviders({ zipCode: "75001" }).length ?? -1;
    const getsBefore = mock.calls.filter((c) => c.startsWith("GET")).length;
    const big = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(big.mode).toBe("expand");
    expect(mock.calls.filter((c) => c.startsWith("GET")).length).toBeGreaterThan(getsBefore);
    const activeAfter = await ds.geo.active();
    const farAfter = activeAfter?.queryProviders({ zipCode: "75001" }).length ?? -1;
    expect(farAfter).toBeGreaterThan(farBefore);
    expect(big.progress.providersRetained).toBeGreaterThan(small.progress.providersRetained);
  });

  it("overlapping Plano request reuses covered ZIPs", async () => {
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    const res = await ds.geo.ensure({ location: "Plano, TX", radiusMiles: 30 });
    expect(res.mode).toBe("reuse");
    const found = await searchProviders(ds, { location: "Plano, TX", specialty: "Cardiology", limit: 25 });
    expect(found.matches.map((m) => m.display_name)).toContain("Pat Plano");
  });

  it("get_provider answers from the local DB when present", async () => {
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    const gp = await getProvider(ds, { npi: "1111111111", planId: TARGET, year: 2027 });
    expect(gp.status).toBe("ok");
    expect(String(gp.source_note ?? "")).toContain("local geographic database");
    const part = gp.plan_participation as Record<string, unknown>;
    expect(part.status).toBe("listed_for_plan");
    expect(part.exact_member_variant_verified).toBe(false);
  });
});

describe("seven-day freshness and safe refresh (spec tests 10-12)", () => {
  it("stale DB refreshes only changed shards (ETag) and reconciles records", async () => {
    const clock = fakeClock();
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS), nowFn: clock.nowFn });
    await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    const shard0 = shardUrl("individual", 0);
    const shard1 = shardUrl("individual", 1);
    const shard0Gets = mock.getCount(shard0);
    const shard1Gets = mock.getCount(shard1);
    // Shard 0 changes upstream (Allen cardio replaced), shard 1 unchanged.
    const replacement = individual({
      npi: "1212121212",
      name: { first: "New", middle: "", last: "Cardio" },
      specialty: ["Internal Medicine: Interventional Cardiology"],
      addresses: [{ address: "200 Central Expy", city: "Allen", state: "TX", zip: "75013", phone: "9725557777" }],
      plans: [{ plan_id_type: "HIOS-PLAN-ID", plan_id: TARGET, network_tier: "PREFERRED", years: [2027] }],
    });
    mock.bodies.set(shard0, JSON.stringify([replacement, mcallenCardio()]));
    mock.etagOverrides.set(shard0, '"shard0-v2"');
    clock.advanceDays(8);
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(res.mode).toBe("refresh");
    expect(res.status).toBe("ok");
    expect(mock.getCount(shard0)).toBe(shard0Gets + 1);
    expect(mock.getCount(shard1)).toBe(shard1Gets); // unchanged shard not re-downloaded
    const found = await searchProviders(ds, { location: "Allen, TX", specialty: "Cardiology", limit: 25 });
    const names = found.matches.map((m) => m.display_name);
    expect(names).toContain("New Cardio");
    expect(names).not.toContain("Arun Padala"); // reconciled away with old shard version
  });

  it("unchanged shards are not reprocessed on refresh", async () => {
    const clock = fakeClock();
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS), nowFn: clock.nowFn });
    await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    const getsBefore = mock.calls.filter((c) => c.startsWith("GET")).length;
    clock.advanceDays(8);
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(res.mode).toBe("refresh");
    expect(res.status).toBe("ok");
    expect(res.progress.shardsDownloaded).toBe(0);
    expect(mock.calls.filter((c) => c.startsWith("GET")).length).toBe(getsBefore);
  });

  it("failed refresh preserves the active database", async () => {
    const clock = fakeClock();
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS), nowFn: clock.nowFn });
    await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    const activeBefore = await ds.geo.active();
    expect(activeBefore?.queryByNpi("1111111111")).toHaveLength(1);
    const shard0 = shardUrl("individual", 0);
    mock.bodies.set(shard0, "{broken");
    mock.etagOverrides.set(shard0, '"shard0-broken"');
    clock.advanceDays(8);
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(res.status).toBe("partial");
    expect(res.stale).toBe(true);
    // Active database untouched and still queryable.
    expect(ds.geo.hasActiveDb()).toBe(true);
    const activeAfter = await ds.geo.active();
    expect(activeAfter?.queryByNpi("1111111111")).toHaveLength(1);
  });
});

describe("project-local storage (spec tests 13-14)", () => {
  it("loadConfig always resolves under the project root regardless of cwd/env", () => {
    const c = loadConfig({ AMBETTER_CACHE_DIR: "/tmp/evil", AMBETTER_INDEX_DB_PATH: "/tmp/evil/x.db" });
    expect(c.cacheDir.startsWith(c.projectRoot)).toBe(true);
    expect(c.geoActiveDbPath.startsWith(c.projectRoot)).toBe(true);
    expect(c.cacheDir).not.toContain("/tmp/evil");
  });

  it("findProjectRoot resolves from src/ambetter and from dist/ambetter", () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    expect(findProjectRoot(path.join(repoRoot, "src", "ambetter"))).toBe(repoRoot);
    expect(findProjectRoot(path.join(repoRoot, "dist", "ambetter"))).toBe(repoRoot);
  });

  it("data directories are created inside the project-local root", async () => {
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    expect(existsSync(ds.config.dataDir)).toBe(true);
    expect(existsSync(ds.config.databasesDir)).toBe(true);
    expect(ds.config.cacheDir).toBe(path.join(ds.config.dataDir, "cache"));
  });

  it(".gitignore excludes generated data", async () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const gitignore = await readFile(path.join(repoRoot, ".gitignore"), "utf8");
    expect(gitignore).toContain("/data/");
  });
});

describe("geo search plan filtering", () => {
  it("facility plan+year filtering works from the local DB (2026-only hospital excluded for 2027)", async () => {
    const mock = standardMock();
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const hosp2027 = await searchFacilities(ds, {
      location: "Allen, TX",
      facilityType: "HOSPITAL",
      planId: TARGET,
      year: 2027,
      limit: 10,
    });
    expect(hosp2027.total_count).toBe(0);
    const hosp2026 = await searchFacilities(ds, {
      location: "Allen, TX",
      facilityType: "HOSPITAL",
      planId: TARGET,
      year: 2026,
      limit: 10,
    });
    expect(hosp2026.matches.map((m) => m.display_name)).toContain("Texas Health Presbyterian Hospital Allen");
    const cvsPart = hosp2026.matches[0] as Record<string, any> | undefined;
    void cvsPart;
  });
});
