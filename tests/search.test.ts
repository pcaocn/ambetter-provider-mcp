import { describe, expect, it } from "vitest";

import { searchFacilities } from "../src/ambetter/facility-search.js";
import { getPlanInfo } from "../src/ambetter/plan-lookup.js";
import { getProvider, searchProviders } from "../src/ambetter/provider-search.js";
import {
  INDEX_URL,
  OTHER_PLAN,
  PLANS_URL,
  TARGET,
  facility,
  individual,
  makeDataSource,
  makeMockFetch,
  plan,
  shardUrl,
} from "./fixtures.js";

describe("hybrid search selection and downloads (spec tests 4-5)", () => {
  it("a provider search downloads only individual shards, never facility/plan files", async () => {
    const mock = makeMockFetch({
      individualShards: [[individual()]],
      facilityShards: [[facility()]],
    });
    const ds = await makeDataSource(mock.fetchFn);
    const res = await searchProviders(ds, { nationwideOptIn: true, specialty: "Neurology" });
    expect(res.status).toBe("ok");
    expect(res.count).toBe(1);
    expect(mock.getCount(shardUrl("individual", 0))).toBe(1);
    expect(mock.getCount(shardUrl("facility", 0))).toBe(0);
    expect(mock.getCount(PLANS_URL)).toBe(0);
  });

  it("a capped search downloads only the selected shard(s)", async () => {
    const mock = makeMockFetch({
      individualShards: [[individual()], [individual({ npi: "2222222222" })]],
      facilityShards: [],
    });
    const ds = await makeDataSource(mock.fetchFn);
    const res = await searchProviders(ds, { nationwideOptIn: true, state: "TX", maxShardsToCheck: 1 });
    expect(mock.getCount(shardUrl("individual", 0))).toBe(1);
    expect(mock.getCount(shardUrl("individual", 1))).toBe(0);
    expect(res.completeness.status).toBe("partial");
    expect(res.completeness.shardsTotal).toBe(2);
  });

  it("second search reuses cached index and shards (no new GETs)", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    await searchProviders(ds, { nationwideOptIn: true, state: "TX" });
    const callsAfterFirst = mock.calls.length;
    const res = await searchProviders(ds, { nationwideOptIn: true, state: "TX" });
    expect(mock.calls.length).toBe(callsAfterFirst);
    expect(res.files_checked[0]?.cache).toBe("hit");
    expect(res.files_checked[0]?.bytesDownloaded).toBe(0);
  });
});

describe("completeness labeling (spec tests 11-12)", () => {
  it("complete only when every candidate shard was checked", async () => {
    const mock = makeMockFetch({
      individualShards: [[individual()], [individual({ npi: "2222222222" })]],
      facilityShards: [],
    });
    const ds = await makeDataSource(mock.fetchFn);
    const res = await searchProviders(ds, { nationwideOptIn: true, state: "TX" });
    expect(res.completeness.status).toBe("complete");
    expect(res.completeness.shardsChecked).toBe(2);
    expect(res.completeness.shardsTotal).toBe(2);
    expect(res.total_count).toBe(2);
  });

  it("partial when capped, with an explanatory reason", async () => {
    const mock = makeMockFetch({
      individualShards: [[individual()], [individual({ npi: "2222222222" })]],
      facilityShards: [],
    });
    const ds = await makeDataSource(mock.fetchFn);
    const res = await searchProviders(ds, { nationwideOptIn: true, state: "TX", maxShardsToCheck: 1 });
    expect(res.completeness.status).toBe("partial");
    expect(res.completeness.reason).toContain("max_shards_to_check");
  });

  it("partial when a shard fails; unavailable when all fail", async () => {
    const mock = makeMockFetch({
      individualShards: [[individual()], [individual({ npi: "2222222222" })]],
      facilityShards: [],
    });
    const ds = await makeDataSource(mock.fetchFn);
    mock.failUrls.add(shardUrl("individual", 1));
    const res = await searchProviders(ds, { nationwideOptIn: true, state: "TX" });
    expect(res.completeness.status).toBe("partial");
    expect(res.count).toBe(1);
    expect(res.errors).toHaveLength(1);

    const mock2 = makeMockFetch({ individualShards: [[individual()]], facilityShards: [] });
    const ds2 = await makeDataSource(mock2.fetchFn);
    mock2.failUrls.add(shardUrl("individual", 0));
    const res2 = await searchProviders(ds2, { nationwideOptIn: true, state: "TX" });
    expect(res2.status).toBe("unavailable");
    expect(res2.completeness.status).toBe("unavailable");
    expect(res2.matches).toEqual([]);
  });
});

describe("plan matching (spec test 13)", () => {
  it("member code, bare HIOS, and year are matched exactly; variants not conflated", async () => {
    const sam2026 = individual({
      npi: "3333333333",
      plans: [{ plan_id_type: "HIOS-PLAN-ID", plan_id: TARGET, network_tier: "PREFERRED", years: [2026] }],
    });
    const mock = makeMockFetch({ individualShards: [[individual(), sam2026]], facilityShards: [] });
    const ds = await makeDataSource(mock.fetchFn);
    const byMemberCode = await searchProviders(ds, { nationwideOptIn: true, planId: "87226TX0060015-06", year: 2027 });
    expect(byMemberCode.matches.map((m) => m.npi)).toEqual(["1417164153"]);
    const otherYear = await searchProviders(ds, { nationwideOptIn: true, planId: TARGET, year: 2026 });
    expect(otherYear.matches.map((m) => m.npi)).toContain("3333333333");
    const otherPlan = await searchProviders(ds, { nationwideOptIn: true, planId: OTHER_PLAN, year: 2027 });
    expect(otherPlan.matches.map((m) => m.npi)).toEqual(["1417164153"]);
    const noPlan = await searchProviders(ds, { nationwideOptIn: true, planId: "87226TX0060099", year: 2027 });
    expect(noPlan.count).toBe(0);
  });

  it("participation says listed only for the verified plan/year", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    const res = await searchProviders(ds, { nationwideOptIn: true, npi: "1417164153", planId: TARGET, year: 2027 });
    const m = res.matches[0] as Record<string, any>;
    expect(m.plan_participation.status).toBe("listed_for_plan");
    expect(m.matched_plan.plan_id).toBe(TARGET);
    expect(m.plans).toHaveLength(1); // trimmed payload
    expect(m.plan_entry_count).toBe(2);
    // get_provider keeps the full plans[].
    const gp = await getProvider(ds, { npi: "1417164153", planId: TARGET, year: 2027 });
    expect(gp.status).toBe("ok");
    expect((gp.plans as unknown[]).length).toBeGreaterThanOrEqual(2);
    expect((gp.source_records as Record<string, any>[])[0]!.record.npi).toBe("1417164153");
  });
});

describe("search filter semantics", () => {
  const setup = async () => {
    const pat = individual({
      npi: "2222222222",
      name: { first: "Pat", middle: "", last: "Doe" },
      specialty: ["Family Medicine"],
      addresses: [{ address: "100 Congress Ave", city: "Austin", state: "TX", zip: "73301", phone: "5125550000" }],
      plans: [{ plan_id_type: "HIOS-PLAN-ID", plan_id: OTHER_PLAN, network_tier: "PREFERRED", years: [2027] }],
    });
    const mock = makeMockFetch({ individualShards: [[individual(), pat, { noNpi: true }]], facilityShards: [[facility()]] });
    return { mock, ds: await makeDataSource(mock.fetchFn) };
  };

  it("name/state/specialty/zip/city/npi filters work; no-NPI records skipped", async () => {
    const { ds } = await setup();
    expect((await searchProviders(ds, { nationwideOptIn: true, name: "chao", state: "TX" })).count).toBe(1);
    expect((await searchProviders(ds, { nationwideOptIn: true, specialty: "neurology" })).count).toBe(1);
    expect((await searchProviders(ds, { nationwideOptIn: true, zipCode: "78257" })).count).toBe(1);
    expect((await searchProviders(ds, { nationwideOptIn: true, city: "austin" })).count).toBe(1);
    const byNpi = await searchProviders(ds, { nationwideOptIn: true, npi: "2222222222" });
    expect(byNpi.count).toBe(1);
    expect(byNpi.scan.records_skipped_no_npi).toBe(1);
    const m = byNpi.matches[0] as Record<string, any>;
    expect(m.credentials).toBeNull();
    expect(m.credentials_status).toBe("missing_in_source");
    expect(m.missing_fields).toContain("taxonomy_code");
  });

  it("NUCC taxonomy code returns unsupported without downloading shards", async () => {
    const { ds, mock } = await setup();
    const res = await searchProviders(ds, { nationwideOptIn: true, taxonomy: "207RC0000X" });
    expect(res.status).toBe("unsupported_taxonomy_code");
    expect(res.matches).toEqual([]);
    expect(mock.getCount(shardUrl("individual", 0))).toBe(0);
  });

  it("radius ZIP fallback filters before pagination and never fabricates miles", async () => {
    const aaa = individual({
      npi: "1000000001", name: { first: "Aaa", middle: "", last: "Out" },
      addresses: [{ address: "1 Main", city: "Austin", state: "TX", zip: "73301", phone: "1" }],
    });
    const bbb = individual({
      npi: "1000000002", name: { first: "Bbb", middle: "", last: "In" },
    });
    const mock = makeMockFetch({ individualShards: [[aaa, bbb]], facilityShards: [] });
    const ds = await makeDataSource(mock.fetchFn);
    const res = await searchProviders(ds, { nationwideOptIn: true, nearZip: "78257", radiusMiles: 10, limit: 1 });
    expect(res.total_count).toBe(1);
    expect(res.count).toBe(1);
    const d = (res.matches[0] as Record<string, any>).distance;
    expect(d.basis).toBe("zip_prefix_fallback");
    expect(d.distance_miles).toBeNull();
    expect(d.best_zip_tier).toBe("exact_zip");
  });

  it("haversine miles when provider coordinates and near_lat/near_lon supplied", async () => {
    const houston = individual({
      addresses: [{ address: "1 Main", city: "Houston", state: "TX", zip: "77001", phone: "1", latitude: 29.76, longitude: -95.37 }],
    });
    const mock = makeMockFetch({ individualShards: [[houston]], facilityShards: [] });
    const ds = await makeDataSource(mock.fetchFn);
    const near = await searchProviders(ds, { nationwideOptIn: true, nearLat: 29.76, nearLon: -95.37, radiusMiles: 5 });
    expect(near.count).toBe(1);
    const d = (near.matches[0] as Record<string, any>).distance;
    expect(d.basis).toBe("coordinates");
    expect(d.distance_miles).toBe(0);
    const far = await searchProviders(ds, { nationwideOptIn: true, nearLat: 32.78, nearLon: -96.8, radiusMiles: 5 });
    expect(far.count).toBe(0);
  });

  it("facility search by type downloads only facility shards", async () => {
    const { ds, mock } = await setup();
    const res = await searchFacilities(ds, { nationwideOptIn: true, facilityType: "DENTAL", state: "TX" });
    expect(res.count).toBe(1);
    expect(mock.getCount(shardUrl("facility", 0))).toBe(1);
    expect((await searchFacilities(ds, { nationwideOptIn: true, facilityType: "HOSPITAL" })).count).toBe(0);
  });

  it("validation rejects bad limit/offset/radius/coords", async () => {
    const { ds } = await setup();
    await expect(searchProviders(ds, { nationwideOptIn: true, limit: 0 })).rejects.toThrow(/limit/);
    await expect(searchProviders(ds, { nationwideOptIn: true, limit: -1 })).rejects.toThrow(/limit/);
    await expect(searchProviders(ds, { nationwideOptIn: true, offset: -1 })).rejects.toThrow(/offset/);
    await expect(searchProviders(ds, { nationwideOptIn: true, radiusMiles: -5, nearZip: "78257" })).rejects.toThrow(/radius_miles/);
    await expect(searchProviders(ds, { nationwideOptIn: true, nearLat: 29 })).rejects.toThrow(/near_lat.*near_lon/);
  });
});

describe("get_provider completeness", () => {
  it("exhaustive miss is not_found+complete; capped miss is partial", async () => {
    const mock = makeMockFetch({
      individualShards: [[individual()], [individual({ npi: "2222222222" })]],
      facilityShards: [[facility()]],
    });
    const ds = await makeDataSource(mock.fetchFn);
    const full = await getProvider(ds, { npi: "9999999999" });
    expect(full.status).toBe("not_found");
    expect((full.completeness as Record<string, unknown>).status).toBe("complete");
    expect(String(full.message)).toContain("checked Ambetter files only");
    const capped = await getProvider(ds, { npi: "9999999999", maxShardsToCheck: 1 });
    expect((capped.completeness as Record<string, unknown>).status).toBe("partial");
    expect(String(capped.message)).toContain("NOT proof");
  });

  it("finds facility records by NPI too", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    const gp = await getProvider(ds, { npi: "1548118060" });
    expect(gp.status).toBe("ok");
    const providers = gp.providers as Record<string, any>[];
    expect(providers[0]!.kind).toBe("facility");
    expect(providers[0]!.display_name).toBe("SCD FLORESVILLE");
  });
});

describe("get_plan_info", () => {
  it("looks up target plan by member code and bare HIOS; misses are explicit", async () => {
    const mock = makeMockFetch({ plans: [plan(), plan({ plan_id: OTHER_PLAN, marketing_name: "Other" })] });
    const ds = await makeDataSource(mock.fetchFn);
    for (const pid of [TARGET, "87226TX0060015-06"]) {
      const info = await getPlanInfo(ds, { planId: pid, year: 2027 });
      expect(info.status).toBe("ok");
      expect(info.marketing_name).toBe("Streamlined VALUE Silver");
      expect(info.network).toEqual([{ network_tier: "PREFERRED" }]);
      expect(info.year_filter_applies).toBe(true);
      expect((info.completeness as Record<string, unknown>).status).toBe("complete");
    }
    const miss = await getPlanInfo(ds, { planId: "00000XX0000000" });
    expect(miss.status).toBe("not_found_in_plan_catalog");
    // Default plan id works with no args.
    const def = await getPlanInfo(ds, {});
    expect(def.status).toBe("ok");
    void INDEX_URL;
  });
});
