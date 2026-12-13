import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";

import { exportProviders } from "../src/ambetter/export.js";
import { facility, individual, makeDataSource, makeMockFetch, TARGET } from "./fixtures.js";

describe("export_providers", () => {
  it("exports CSV with explicit missing-data flags and completeness", async () => {
    const mock = makeMockFetch({ individualShards: [[individual()]], facilityShards: [] });
    const ds = await makeDataSource(mock.fetchFn);
    const out = path.join(os.tmpdir(), `ambetter-export-${Date.now()}.csv`);
    const res = await exportProviders(ds, { nationwideOptIn: true,
      format: "csv",
      outputPath: out,
      kinds: ["individual"],
      state: "TX",
      planId: TARGET,
      year: 2027,
    });
    expect(res.status).toBe("ok");
    expect(res.row_count).toBe(1);
    expect((res.completeness as Record<string, unknown>).status).toBe("complete");
    const text = await readFile(out, "utf8");
    const [header, ...lines] = text.trim().split("\r\n");
    expect(header).toContain("credentials_status");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("1417164153");
    expect(lines[0]).toContain("missing_in_source");
    expect(lines[0]).toContain("listed_for_plan");
  });

  it("exports XLSX readable by a spreadsheet parser", async () => {
    const mock = makeMockFetch({ individualShards: [[individual()]], facilityShards: [] });
    const ds = await makeDataSource(mock.fetchFn);
    const out = path.join(os.tmpdir(), `ambetter-export-${Date.now()}.xlsx`);
    const res = await exportProviders(ds, { nationwideOptIn: true, format: "xlsx", outputPath: out, kinds: ["individual"] });
    expect(res.row_count).toBe(1);
    const wb = XLSX.readFile(out);
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]!] as never, { header: 1 }) as unknown[][];
    expect(rows).toHaveLength(2); // header + 1 data row
  });

  it("facility branch applies npi/specialty filters (no silent drops)", async () => {
    const mock = makeMockFetch({ individualShards: [[]], facilityShards: [[facility()]] });
    const ds = await makeDataSource(mock.fetchFn);
    const mk = (suffix: string) => path.join(os.tmpdir(), `ambetter-fac-${suffix}-${Date.now()}.csv`);
    const byNpi = await exportProviders(ds, { nationwideOptIn: true, format: "csv", outputPath: mk("a"), kinds: ["facility"], npi: "1548118060" });
    expect(byNpi.row_count).toBe(1);
    const wrongNpi = await exportProviders(ds, { nationwideOptIn: true, format: "csv", outputPath: mk("b"), kinds: ["facility"], npi: "9999999999" });
    expect(wrongNpi.row_count).toBe(0);
    const bySpecialty = await exportProviders(ds, { nationwideOptIn: true, format: "csv", outputPath: mk("c"), kinds: ["facility"], specialty: "Neurology" });
    expect(bySpecialty.row_count).toBe(0);
  });

  it("partial exports are labeled partial in the response and note", async () => {
    const mock = makeMockFetch({
      individualShards: [[individual()], [individual({ npi: "2222222222" })]],
      facilityShards: [],
    });
    const ds = await makeDataSource(mock.fetchFn);
    const out = path.join(os.tmpdir(), `ambetter-partial-${Date.now()}.csv`);
    const res = await exportProviders(ds, { nationwideOptIn: true,
      format: "csv",
      outputPath: out,
      kinds: ["individual"],
      state: "TX",
      maxShardsToCheck: 1,
    });
    expect((res.completeness as Record<string, unknown>).status).toBe("partial");
    expect(String(res.note)).toContain("PARTIAL");
  });

  it("accepts /tmp paths even when os.tmpdir() differs (macOS symlink case)", async (ctx) => {
    if (process.platform === "win32") {
      ctx.skip();
      return;
    }
    const mock = makeMockFetch({ individualShards: [[individual()]], facilityShards: [] });
    const ds = await makeDataSource(mock.fetchFn);
    const out = path.join("/tmp", `ambetter-tmp-test-${Date.now()}.csv`);
    const res = await exportProviders(ds, { nationwideOptIn: true, format: "csv", outputPath: out, kinds: ["individual"], limit: 1 });
    expect(res.status).toBe("ok");
    expect(String(res.output_path)).toContain("ambetter-tmp-test-");
  });

  it("rejects output paths outside allowed roots and bad formats", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    const evil = path.join(os.homedir(), "ambetter-evil-export.csv");
    await expect(
      exportProviders(ds, { nationwideOptIn: true, format: "csv", outputPath: evil, kinds: ["individual"] }),
    ).rejects.toThrow(/outside the allowed export locations/);
    await expect(
      exportProviders(ds, { nationwideOptIn: true, format: "pdf", outputPath: path.join(os.tmpdir(), "x.pdf") }),
    ).rejects.toThrow(/format must be/);
  });
});
