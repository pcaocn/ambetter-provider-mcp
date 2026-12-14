import { describe, expect, it } from "vitest";

import { ZipDataset } from "../src/ambetter/geo-zip.js";
import { searchProviders } from "../src/ambetter/provider-search.js";
import { individual, makeDataSource, makeMockFetch } from "./fixtures.js";

const ROWS = [
  { zip: "75013", city: "Allen", state: "TX", latitude: 33.1, longitude: -96.66 },
  { zip: "75074", city: "Plano", state: "TX", latitude: 33.02, longitude: -96.7 },
  { zip: "78503", city: "McAllen", state: "TX", latitude: 26.28, longitude: -98.22 },
];

const provider = (npi: string, addresses: Array<Record<string, unknown>>) =>
  individual({
    npi,
    name: { first: "Test", middle: "", last: npi.slice(-4) },
    specialty: ["Cardiology"],
    addresses,
    plans: [],
  });

describe("candidate ZIP generation: city-center gate", () => {
  it("excludes edge ZIPs of a city whose center is outside the radius (e.g. Dallas at 20mi from Allen)", () => {
    const dataset = new ZipDataset([
      { zip: "75013", city: "Allen", state: "TX", latitude: 33.1, longitude: -96.66 },
      { zip: "75002", city: "Allen", state: "TX", latitude: 33.08, longitude: -96.65 },
      // BigCity: one edge ZIP near Allen, one far ZIP; city center ~26mi away.
      { zip: "75240", city: "BigCity", state: "TX", latitude: 33.0, longitude: -96.75 },
      { zip: "75201", city: "BigCity", state: "TX", latitude: 32.5, longitude: -96.9 },
    ]);
    const center = dataset.resolve("Allen, TX");
    const at20 = dataset.candidates(center.latitude, center.longitude, 20);
    expect(at20.zips.has("75013")).toBe(true);
    expect(at20.zips.has("75240")).toBe(false); // near edge ZIP, but BigCity center is outside 20mi
    expect(at20.zips.has("75201")).toBe(false);
    const at30 = dataset.candidates(center.latitude, center.longitude, 30);
    expect(at30.zips.has("75240")).toBe(true); // BigCity center (~26mi) inside 30mi now
  });
});

describe("geographic storage: out-of-coverage addresses are not retained", () => {
  it("keeps only candidate-ZIP addresses while retaining a multi-local-address provider", async () => {
    const doc = provider("1000000001", [
      { address: "1 Allen Rd", city: "Allen", state: "TX", zip: "75013", phone: "2140000001" },
      { address: "9 Nearby Rd", city: "Plano", state: "TX", zip: "75074", phone: "2140000002" },
      { address: "88 Far Ave", city: "McAllen", state: "TX", zip: "78503", phone: "2140000003" },
    ]);
    const mock = makeMockFetch({ individualShards: [[doc]], facilityShards: [] });
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    const active = await ds.geo.active();
    const stored = active?.queryProviders({ npi: "1000000001" }) ?? [];
    expect(stored).toHaveLength(1);
    expect(stored[0]!.addresses.map((a) => a.city).sort()).toEqual(["Allen", "Plano"]);
    expect(stored[0]!.addresses.map((a) => a.zip)).toEqual(expect.arrayContaining(["75013", "75074"]));
    expect(stored[0]!.addresses.some((a) => a.city === "McAllen")).toBe(false);
    expect(stored[0]!.addresses.map((a) => a.phone)).toEqual(expect.arrayContaining(["2140000001", "2140000002"]));
  });

  it("drops a record with only out-of-coverage addresses", async () => {
    const doc = provider("1000000002", [
      { address: "88 Far Ave", city: "McAllen", state: "TX", zip: "78503", phone: "2140000003" },
    ]);
    const mock = makeMockFetch({ individualShards: [[doc]], facilityShards: [] });
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const result = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(result.status).toBe("ok");
    expect(result.progress.providersRetained).toBe(0);
    const found = await searchProviders(ds, { location: "Allen, TX", name: "Test", limit: 5 });
    expect(found.total_count).toBe(0);
  });

  it("with city=Allen, output contains only Allen addresses even when another local address exists", async () => {
    const doc = provider("1000000003", [
      { address: "1 Allen Rd", city: "Allen", state: "TX", zip: "75013", phone: "2140000001" },
      { address: "9 Nearby Rd", city: "Plano", state: "TX", zip: "75074", phone: "2140000002" },
    ]);
    const mock = makeMockFetch({ individualShards: [[doc]], facilityShards: [] });
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const result = await searchProviders(ds, { location: "Allen, TX", city: "Allen", limit: 5 });
    expect(result.total_count).toBe(1);
    const addresses = result.matches[0]?.addresses as Array<{ city: string | null }>;
    expect(addresses).toHaveLength(1);
    expect(addresses[0]!.city).toBe("Allen");
  });
});
