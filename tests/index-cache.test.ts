import { describe, expect, it } from "vitest";

import { loadConfig, DEFAULT_MAX_CACHE_BYTES } from "../src/config.js";
import { searchProviders, getProvider } from "../src/ambetter/provider-search.js";
import {
  TARGET,
  individual,
  makeDataSource,
  makeMockFetch,
  shardUrl,
} from "./fixtures.js";

describe("SQLite normalized index (second-level cache)", () => {
  it("builds on first search and reuses without reparsing on the second", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    const first = await searchProviders(ds, { nationwideOptIn: true, specialty: "Neurology" });
    expect(first.count).toBe(1);
    expect(ds.providerIndex.enabled).toBe(true);
    expect(first.files_checked[0]?.index).toBe("built");
    expect(first.performance?.shardsParsed).toBe(1);
    expect(first.performance?.shardsFromIndex).toBe(0);
    expect(ds.providerIndex.getShard(shardUrl("individual", 0))?.recordCount).toBe(1);

    const second = await searchProviders(ds, { nationwideOptIn: true, specialty: "Neurology" });
    expect(second.count).toBe(1);
    expect(second.files_checked[0]?.index).toBe("hit");
    expect(second.files_checked[0]?.cache).toBe("hit");
    expect(second.performance?.shardsFromIndex).toBe(1);
    expect(second.performance?.shardsParsed).toBe(0);
    expect(second.performance?.indexBuildMs).toBe(0);
    // Raw shard fetched exactly once across both searches.
    expect(mock.getCount(shardUrl("individual", 0))).toBe(1);
  });

  it("rebuilds the index when a shard's content (checksum) changes", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    const url = shardUrl("individual", 0);
    expect((await searchProviders(ds, { nationwideOptIn: true, name: "Chao" })).count).toBe(1);
    // Upstream changes the shard: new record set, same mock ETag.
    const replacement = individual({
      name: { first: "Ada", middle: "", last: "Newperson" },
      addresses: [{ address: "9 Oak St", city: "Austin", state: "TX", zip: "73301", phone: "5125559999" }],
    });
    mock.bodies.set(url, JSON.stringify([replacement]));
    const forced = await searchProviders(ds, { nationwideOptIn: true, name: "Newperson", forceDownload: true });
    expect(forced.count).toBe(1);
    expect(forced.files_checked[0]?.index).toBe("built");
    // Stale indexed record must not leak into results.
    const stale = await searchProviders(ds, { nationwideOptIn: true, name: "Chao" });
    expect(stale.count).toBe(0);
    expect(stale.files_checked[0]?.index).toBe("hit");
  });

  it("get_provider returns the verbatim raw record on an index hit", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    await searchProviders(ds, { nationwideOptIn: true, npi: "1417164153" }); // builds index
    const gp = await getProvider(ds, { npi: "1417164153", planId: TARGET, year: 2027 });
    expect(gp.status).toBe("ok");
    const recs = gp.source_records as Record<string, any>[];
    expect(recs[0]!.record.npi).toBe("1417164153");
    expect(recs[0]!.record.name.first).toBe("Wendy");
    expect(recs[0]!.record.addresses[0].zip).toBe("78257");
    const part = gp.plan_participation as Record<string, unknown>;
    expect(part.status).toBe("listed_for_plan");
  });

  it("prunes index rows for evicted shards, but never during an active operation", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    const url = shardUrl("individual", 0);
    await searchProviders(ds, { nationwideOptIn: true, state: "TX" });
    expect(ds.providerIndex.getShard(url)).not.toBeNull();
    // Simulate raw-file eviction, then try cleanup while an operation is active.
    const entry = await ds.cache.readEntry(url);
    if (!entry) throw new Error("cache entry missing");
    await ds.cache.deleteEntry(entry);
    ds.beginOperation();
    await ds.cleanupCache();
    expect(ds.providerIndex.getShard(url)).not.toBeNull(); // protected
    ds.endOperation();
    await ds.cleanupCache();
    expect(ds.providerIndex.getShard(url)).toBeNull(); // pruned
  });
});

describe("plan-variant semantics", () => {
  it("reports HIOS match separately and never claims exact variant verification", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    const res = await searchProviders(ds, { nationwideOptIn: true,
      npi: "1417164153",
      planId: "87226TX0060015-06",
      year: 2027,
    });
    const m = res.matches[0] as Record<string, any>;
    expect(m.plan_participation.hios_plan_id_match).toBe(true);
    expect(m.plan_participation.requested_member_variant).toBe("87226TX0060015-06");
    expect(m.plan_participation.requested_variant_suffix).toBe("06");
    expect(m.plan_participation.exact_member_variant_verified).toBe(false);
    expect(res.plan_filter?.requested_member_variant).toBe("87226TX0060015-06");
    expect(res.plan_filter?.exact_member_variant_verified).toBe(false);
  });

  it("bare HIOS request has no variant suffix but still never claims verification", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    const res = await searchProviders(ds, { nationwideOptIn: true, npi: "1417164153", planId: TARGET, year: 2027 });
    const m = res.matches[0] as Record<string, any>;
    expect(m.plan_participation.requested_variant_suffix).toBeNull();
    expect(m.plan_participation.exact_member_variant_verified).toBe(false);
  });
});

describe("ZIP radius fallback with provider coordinates (regression)", () => {
  const houston = () =>
    individual({
      addresses: [
        {
          address: "1 Main St", city: "Houston", state: "TX", zip: "77001", phone: "7135550000",
          latitude: 29.76, longitude: -95.37,
        },
      ],
    });

  it("provider coords + far near_zip + no reference coords -> excluded by ZIP tier (not passed through)", async () => {
    const mock = makeMockFetch({ individualShards: [[houston()]], facilityShards: [] });
    const ds = await makeDataSource(mock.fetchFn);
    const res = await searchProviders(ds, { nationwideOptIn: true, nearZip: "78257", radiusMiles: 10 });
    expect(res.count).toBe(0);
    expect(res.total_count).toBe(0);
  });

  it("provider coords + exact near_zip + no reference coords -> included via ZIP tier, distance still null", async () => {
    const mock = makeMockFetch({ individualShards: [[houston()]], facilityShards: [] });
    const ds = await makeDataSource(mock.fetchFn);
    const res = await searchProviders(ds, { nationwideOptIn: true, nearZip: "77001", radiusMiles: 10 });
    expect(res.count).toBe(1);
    const d = (res.matches[0] as Record<string, any>).distance;
    expect(d.basis).toBe("zip_prefix_fallback");
    expect(d.distance_miles).toBeNull();
    expect(d.within_radius).toBe(true);
  });

  it("provider coords + same ZIP3 + small radius -> excluded (ZIP3 needs >=25mi)", async () => {
    const mock = makeMockFetch({ individualShards: [[houston()]], facilityShards: [] });
    const ds = await makeDataSource(mock.fetchFn);
    const res = await searchProviders(ds, { nationwideOptIn: true, nearZip: "77002", radiusMiles: 10 });
    expect(res.count).toBe(0);
  });
});

describe("cache size limit configuration", () => {
  it("defaults to 2 GiB, honors explicit values, and 0 means unlimited", () => {
    expect(loadConfig({}).maxCacheBytes).toBe(DEFAULT_MAX_CACHE_BYTES);
    expect(DEFAULT_MAX_CACHE_BYTES).toBe(2 * 1024 * 1024 * 1024);
    expect(loadConfig({ AMBETTER_MAX_CACHE_BYTES: "1073741824" }).maxCacheBytes).toBe(1073741824);
    expect(loadConfig({ AMBETTER_MAX_CACHE_BYTES: "0" }).maxCacheBytes).toBeUndefined();
    expect(() => loadConfig({ AMBETTER_MAX_CACHE_BYTES: "-5" })).toThrow(/AMBETTER_MAX_CACHE_BYTES/);
  });

  it("storage is project-local regardless of cache env vars", () => {
    const c = loadConfig({ AMBETTER_CACHE_DIR: "/tmp/some-cache", AMBETTER_INDEX_DB_PATH: "/tmp/custom/idx.sqlite" });
    // Env overrides for the data directory are intentionally not honored.
    expect(c.cacheDir).toBe(`${c.projectRoot}/data/cache`);
    expect(c.indexDbPath).toBe(`${c.projectRoot}/data/cache/index/providers.sqlite`);
    expect(c.geoActiveDbPath).toBe(`${c.projectRoot}/data/databases/active.db`);
    expect(c.dataDir).toBe(`${c.projectRoot}/data`);
  });
});
