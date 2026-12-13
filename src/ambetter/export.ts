/**
 * CSV/XLSX export of a specified search's results only (never the whole
 * upstream dataset by default). One row per practice location. Missing
 * source data is exported as empty cells PLUS explicit *_status /
 * missing_fields columns, so a blank credential is visibly
 * "missing_in_source", never indistinguishable from a verified negative.
 * The response reports whether the exported search was complete or partial.
 */
import { existsSync, realpathSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import * as XLSX from "xlsx";

import type { AmbetterDataSource } from "./data-source.js";
import { executeSearch, type SearchParams } from "./search-core.js";
import { normalizeHios } from "./manifest.js";
import type { Completeness } from "../types/ambetter.js";

export const EXPORT_COLUMNS = [
  "npi", "provider_name", "record_type", "kind", "credentials", "credentials_status",
  "specialty", "facility_types", "accepting", "languages",
  "address", "address_2", "city", "state", "zip", "phone",
  "matched_plan_id", "matched_network_tier", "matched_plan_years",
  "participation_status", "participation_basis_plan_hios",
  "all_plan_ids_count", "missing_fields",
  "source_url", "last_updated_on", "retrieved_at",
] as const;

export interface ExportParams extends SearchParams {
  format?: string;
  outputPath: string;
  kinds?: string[];
}

function expandUser(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith(`~${path.sep}`)) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Resolve symlinks for the deepest existing ancestor (macOS: /tmp -> /private/tmp, $TMPDIR -> /private/var/...). */
function canonical(p: string): string {
  let cur = path.resolve(p);
  const suffix: string[] = [];
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    suffix.unshift(path.basename(cur));
    cur = parent;
  }
  let real = cur;
  try {
    real = realpathSync(cur);
  } catch {
    // Keep unresolved path; the containment check below still applies.
  }
  return suffix.length > 0 ? path.join(real, ...suffix) : real;
}

function resolveOutputPath(ds: AmbetterDataSource, outputPath: string): string {
  const out = canonical(expandUser(outputPath));
  const roots = [
    process.cwd(),
    os.tmpdir(),
    ds.config.cacheDir,
    path.join(os.homedir(), ".ambetter-provider-mcp"),
    // /tmp is the conventional Unix temp dir and may differ from os.tmpdir()
    // (e.g. macOS $TMPDIR under /var/folders vs /private/tmp).
    "/tmp",
  ].map(canonical);
  const inside = roots.some((root) => out === root || out.startsWith(root + path.sep));
  if (!inside) {
    throw new Error(
      `output_path ${JSON.stringify(outputPath)} is outside the allowed export locations ` +
        "(working directory, temp directory, or local cache directory)",
    );
  }
  return out;
}

type Match = Record<string, any>;

function flatten(matches: Match[], requestedHios: string | null): Record<string, string>[] {
  const rows: Record<string, string>[] = [];
  for (const m of matches) {
    const matched: Match | null =
      m.matched_plan ??
      (requestedHios
        ? (m.plans ?? []).find((p: Match) => p.plan_id === requestedHios) ?? null
        : null);
    const participation: Match = m.plan_participation ?? {};
    const base: Record<string, string> = {
      npi: String(m.npi ?? ""),
      provider_name: String(m.display_name ?? ""),
      record_type: String(m.record_type ?? ""),
      kind: String(m.kind ?? ""),
      credentials: String(m.credentials ?? ""),
      credentials_status: String(m.credentials_status ?? "missing_in_source"),
      specialty: (m.specialties ?? []).join("; "),
      facility_types: (m.facility_types ?? []).join("; "),
      accepting: String(m.accepting ?? ""),
      languages: (m.languages ?? []).join("; "),
      matched_plan_id: matched ? String(matched.plan_id ?? "") : "",
      matched_network_tier: matched ? String(matched.network_tier ?? "") : "",
      matched_plan_years: matched ? (matched.years ?? []).join(",") : "",
      participation_status: String(participation.status ?? "not_evaluated"),
      participation_basis_plan_hios: requestedHios ?? "",
      all_plan_ids_count: String(
        m.plan_ids_count ?? new Set((m.plans ?? []).map((p: Match) => p.plan_id)).size,
      ),
      missing_fields: (m.missing_fields ?? []).join(";"),
      source_url: String(m.source_url ?? ""),
      last_updated_on: String(m.last_updated_on ?? ""),
      retrieved_at: String(m.fetched_at ?? ""),
    };
    const addresses: Match[] = (m.addresses as Match[])?.length ? (m.addresses as Match[]) : [{}];
    for (const a of addresses) {
      rows.push({
        ...base,
        address: String(a.address ?? ""),
        address_2: String(a.address_2 ?? ""),
        city: String(a.city ?? ""),
        state: String(a.state ?? ""),
        zip: String(a.zip ?? ""),
        phone: String(a.phone ?? ""),
      });
    }
  }
  return rows;
}

function csvEscape(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function toCsv(rows: Record<string, string>[]): string {
  const lines = [EXPORT_COLUMNS.join(",")];
  for (const row of rows) {
    lines.push(EXPORT_COLUMNS.map((c) => csvEscape(row[c] ?? "")).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

export async function exportProviders(
  ds: AmbetterDataSource,
  params: ExportParams,
): Promise<Record<string, unknown>> {
  const format = (params.format ?? "csv").toLowerCase();
  if (format !== "csv" && format !== "xlsx") {
    throw new Error(`format must be 'csv' or 'xlsx', got ${JSON.stringify(params.format)}`);
  }
  const requestedHios = params.planId ? normalizeHios(params.planId) : null;
  const kinds = params.kinds && params.kinds.length > 0 ? params.kinds : ["individual", "facility"];
  const { format: _format, outputPath: _outputPath, kinds: _kinds, ...rest } = params;
  const searchParams: SearchParams = { ...rest, limit: params.limit ?? 1000, offset: 0 };

  const allMatches: Match[] = [];
  const completenesses: Completeness[] = [];
  const filesChecked: unknown[] = [];
  const errors: unknown[] = [];
  for (const kind of kinds) {
    if (kind !== "individual" && kind !== "facility") {
      throw new Error(`kinds entries must be 'individual' or 'facility', got ${JSON.stringify(kind)}`);
    }
    const res = await executeSearch(ds, kind, searchParams);
    if (
      res.status === "unsupported_taxonomy_code" ||
      res.status === "missing_location" ||
      res.status === "unavailable"
    ) {
      // No search was (fully) performed: write no file and surface the reason.
      return { ...res, output_path: params.outputPath };
    }
    allMatches.push(...(res.matches as Match[]));
    completenesses.push(res.completeness);
    filesChecked.push(...res.files_checked);
    errors.push(...res.errors);
  }
  allMatches.sort((a, b) => String(a.display_name ?? "").localeCompare(String(b.display_name ?? "")));

  const completeness: Completeness = (() => {
    const shardsChecked = completenesses.reduce((s, c) => s + c.shardsChecked, 0);
    const shardsSelected = completenesses.reduce((s, c) => s + c.shardsSelected, 0);
    const shardsTotal = completenesses.reduce((s, c) => s + c.shardsTotal, 0);
    if (completenesses.length > 0 && completenesses.every((c) => c.status === "unavailable")) {
      return { status: "unavailable", reason: "No selected shard could be retrieved/parsed for any requested kind.", shardsChecked, shardsSelected, shardsTotal };
    }
    if (completenesses.some((c) => c.status === "partial" || c.status === "unavailable")) {
      return {
        status: "partial",
        reason: completenesses.map((c) => c.reason).filter(Boolean).join(" "),
        shardsChecked,
        shardsSelected,
        shardsTotal,
      };
    }
    return { status: "complete", shardsChecked, shardsSelected, shardsTotal };
  })();

  const rows = flatten(allMatches, requestedHios);
  const out = resolveOutputPath(ds, params.outputPath);
  await fs.mkdir(path.dirname(out), { recursive: true });

  if (format === "csv") {
    await fs.writeFile(out, toCsv(rows), "utf8");
  } else {
    const aoa: string[][] = [
      [...EXPORT_COLUMNS],
      ...rows.map((r) => EXPORT_COLUMNS.map((c) => r[c] ?? "")),
    ];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "providers");
    XLSX.writeFile(wb, out);
  }

  return {
    status: completeness.status === "unavailable" ? "unavailable" : "ok",
    format,
    output_path: out,
    row_count: rows.length,
    provider_count: allMatches.length,
    columns: [...EXPORT_COLUMNS],
    completeness,
    files_checked: filesChecked,
    errors,
    note:
      "Blank cells are paired with explicit *_status/missing_fields columns: " +
      "missing_in_source means the field is absent from the Centene source, not a verified negative. " +
      (completeness.status === "complete"
        ? "The exported search was complete over the selected categories."
        : "The exported search was PARTIAL: see completeness.reason; exported records cover only the shards actually checked."),
    exported_at: new Date().toISOString(),
  };
}
