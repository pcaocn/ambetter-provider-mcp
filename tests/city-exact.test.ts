import { describe, expect, it } from "vitest";

import { ZipDataset } from "../src/ambetter/geo-zip.js";
import { recordMatches } from "../src/ambetter/search-core.js";
import { searchProviders } from "../src/ambetter/provider-search.js";
import { individual, makeDataSource, makeMockFetch } from "./fixtures.js";
import type { NormalizedProvider } from "../src/types/ambetter.js";

const ROWS = [
  { zip: "75013", city: "Allen", state: "TX", latitude: 33.1, longitude: -96.66 },
  // Decoy: a same-sounding city name near Allen (retained in Allen's candidate set).
  { zip: "75099", city: "McAllen", state: "TX", latitude: 33.3, longitude: -96.7 },
];

const allenDoc = () =>
  individual({
    npi: "1111111111",
    name: { first: "Al", middle: "", last: "Allenby" },
    addresses: [{ address: "1 Main St", city: "Allen", state: "TX", zip: "75013", phone: "9725550001" }],
  });
const mcallenDoc = () =>
  individual({
    npi: "2222222222",
    name: { first: "Mac", middle: "", last: "Allenby" },
    addresses: [{ address: "2 Main St", city: "McAllen", state: "TX", zip: "75099", phone: "9725550002" }],
  });

describe("exact city matching (Allen must not match McAllen)", () => {
  it("recordMatches requires exact city (case-insensitive)", () => {
    const prov = {
      npi: "2222222222",
      displayName: "Mac Allenby",
      specialties: [],
      facilityTypes: [],
      addresses: [{ city: "McAllen", state: "TX", zip: "75099" }],
      plans: [],
    } as unknown as NormalizedProvider;
    expect(recordMatches(prov, { city: "Allen" }, null)).toBe(false);
    expect(recordMatches(prov, { city: "McAllen" }, null)).toBe(true);
    expect(recordMatches(prov, { city: "mcallen" }, null)).toBe(true);
    expect(recordMatches(prov, { city: "All" }, null)).toBe(false);
    expect(recordMatches(prov, { city: " McAllen " }, null)).toBe(true);
  });

  it("legacy nationwide search (index SQL + matcher) does not return McAllen for city=Allen", async () => {
    const mock = makeMockFetch({ individualShards: [[allenDoc(), mcallenDoc()]], facilityShards: [] });
    const ds = await makeDataSource(mock.fetchFn);
    const allen = await searchProviders(ds, { nationwideOptIn: true, city: "Allen", limit: 10 });
    expect(allen.matches.map((m) => m.npi)).toEqual(["1111111111"]);
    const partial = await searchProviders(ds, { nationwideOptIn: true, city: "All", limit: 10 });
    expect(partial.total_count).toBe(0);
    const lower = await searchProviders(ds, { nationwideOptIn: true, city: "allen", limit: 10 });
    expect(lower.matches.map((m) => m.npi)).toEqual(["1111111111"]);
  });

  it("geo search city=Allen excludes the McAllen provider retained in the same DB", async () => {
    const mock = makeMockFetch({ individualShards: [[allenDoc(), mcallenDoc()]], facilityShards: [[]] });
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    const allen = await searchProviders(ds, { location: "Allen, TX", city: "Allen", limit: 10 });
    expect(allen.matches.map((m) => m.npi)).toEqual(["1111111111"]);
    const mcallen = await searchProviders(ds, { location: "Allen, TX", city: "McAllen", limit: 10 });
    expect(mcallen.matches.map((m) => m.npi)).toEqual(["2222222222"]);
    const partial = await searchProviders(ds, { location: "Allen, TX", city: "All", limit: 10 });
    expect(partial.total_count).toBe(0);
  });
});
