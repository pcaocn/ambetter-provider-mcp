import { describe, expect, it } from "vitest";

import {
  classifyUrl,
  fallbackIndexUrls,
  normalizeHios,
  parseManifest,
  SchemaError,
} from "../src/ambetter/manifest.js";
import { selectShards } from "../src/ambetter/file-selector.js";

const LIVE_SHAPE = {
  provider_urls: [
    "https://api.centene.com/ambetter/reference/provider_individual_0_0_0_array.json",
    "https://api.centene.com/ambetter/reference/provider_facility_0_0_0_array.json",
  ],
  formulary_urls: ["https://api.centene.com/ambetter/reference/drugs-AMB-TX.json"],
  plan_urls: ["https://api.centene.com/ambetter/reference/plans.json"],
};

describe("manifest parsing (spec tests 1-2)", () => {
  it("parses a representative live index fixture", () => {
    const m = parseManifest(LIVE_SHAPE, "https://x/index.json");
    expect(m.individualUrls).toHaveLength(1);
    expect(m.facilityShardUrls).toHaveLength(1);
    expect(m.planUrls).toEqual(LIVE_SHAPE.plan_urls);
    expect(m.formularyUrls).toHaveLength(1);
  });

  it("merges a future facility_urls key and de-duplicates", () => {
    const m = parseManifest(
      {
        provider_urls: ["https://x/provider_facility_0_0_0_array.json"],
        facility_urls: [
          "https://x/provider_facility_0_0_0_array.json",
          "https://x/provider_facility_0_1_0_array.json",
        ],
      },
      "https://x/index.json",
    );
    expect(m.allProviderUrls).toHaveLength(2);
  });

  it("rejects missing/invalid required schema with a clear error", () => {
    expect(() => parseManifest(["not", "a", "dict"], "https://x/index.json")).toThrow(SchemaError);
    expect(() => parseManifest({ formulary_urls: [] }, "https://x/index.json")).toThrow(/provider_urls.*missing/);
    expect(() => parseManifest({ provider_urls: "https://x/one.json" }, "https://x/index.json")).toThrow(SchemaError);
    expect(() => parseManifest({ provider_urls: [123] }, "https://x/index.json")).toThrow(SchemaError);
    expect(() => parseManifest({ provider_urls: [] }, "https://x/index.json")).toThrow(/empty/);
  });

  it.each([
    ["https://x/provider_individual_3_2_0_array.json", "individual"],
    ["https://x/provider_facility_3_2_0_array.json", "facility"],
    ["https://x/drugs-AMB-TX.json", "formulary"],
    ["https://x/plans.json", "plan"],
    ["https://x/other.json", "other"],
  ])("classifies %s as %s", (url, kind) => {
    expect(classifyUrl(url)).toBe(kind);
  });

  it("adds the production-host fallback for the apitest index host", () => {
    const urls = fallbackIndexUrls(
      "https://apitest.centene.com/ambetter/reference/cms-data-index.json",
    );
    expect(urls[0]).toContain("apitest.centene.com");
    expect(urls[1]).toBe("https://api.centene.com/ambetter/reference/cms-data-index.json");
  });
});

describe("HIOS normalization (plan variants never conflated)", () => {
  it.each([
    ["87226TX0060015-06", "87226TX0060015"],
    ["87226tx0060015", "87226TX0060015"],
    [" 87226TX0060015 ", "87226TX0060015"],
    ["", null],
    [null, null],
    [undefined, null],
  ])("normalizeHios(%j) === %j", (raw, expected) => {
    expect(normalizeHios(raw as string | null | undefined)).toBe(expected);
  });

  it("keeps distinct HIOS IDs distinct", () => {
    expect(normalizeHios("87226TX0060009-01")).toBe("87226TX0060009");
    expect(normalizeHios("87226TX0060009")).not.toBe(normalizeHios("87226TX0060015"));
  });
});

describe("file selection (spec test 3)", () => {
  it("selects only the requested category; cap makes selection partial-sized", () => {
    const m = parseManifest(
      {
        provider_urls: [
          "https://x/provider_individual_0_0_0_array.json",
          "https://x/provider_individual_0_1_0_array.json",
          "https://x/provider_facility_0_0_0_array.json",
        ],
        plan_urls: ["https://x/plans.json"],
      },
      "https://x/index.json",
    );
    const all = selectShards(m, "individual");
    expect(all.selected).toHaveLength(2);
    expect(all.capped).toBe(false);
    const capped = selectShards(m, "individual", 1);
    expect(capped.selected).toEqual(["https://x/provider_individual_0_0_0_array.json"]);
    expect(capped.capped).toBe(true);
    const fac = selectShards(m, "facility");
    expect(fac.selected).toEqual(["https://x/provider_facility_0_0_0_array.json"]);
  });
});
