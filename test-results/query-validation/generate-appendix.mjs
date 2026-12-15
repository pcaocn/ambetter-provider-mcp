// Appendices for REPORT.md: (10) full per-query question/output detail from
// mcp-results.json, (11) complete distinct-city list from the DB (read-only)
// with the Allen / McAllen ZIP evidence. Also writes city-list.csv.
// Read-only DB access; appends to REPORT.md.
import { DatabaseSync } from "node:sqlite";
import { readFile, appendFile, writeFile } from "node:fs/promises";

const mcp = JSON.parse(await readFile(new URL("./mcp-results.json", import.meta.url), "utf8"));
const matrix = JSON.parse(await readFile(new URL("./matrix-analysis.json", import.meta.url), "utf8"));
const byId = new Map(matrix.cases.map((c) => [c.id, c]));

function fmtMatch(m) {
  const lines = [];
  lines.push(`- **${m.display_name ?? "(no name)"}** (NPI ${m.npi}, ${m.record_type ?? ""})`);
  if (Array.isArray(m.addresses)) {
    for (const a of m.addresses) {
      lines.push(`  - ${a.address ?? ""}${a.address_2 ? " " + a.address_2 : ""}, ${a.city ?? ""}, ${a.state ?? ""} ${a.zip ?? ""}${a.phone ? " · phone " + a.phone : ""}`);
    }
  }
  if (m.distance) lines.push(`  - distance: ${JSON.stringify(m.distance)}`);
  if (m.plan_participation) {
    const p = m.plan_participation;
    lines.push(`  - plan_participation: status=${p.status} hios_match=${p.hios_plan_id_match} requested_variant=${p.requested_member_variant ?? "null"} suffix=${p.requested_variant_suffix ?? "null"} exact_verified=${p.exact_member_variant_verified}`);
  }
  if (Array.isArray(m.specialties) && m.specialties.length) lines.push(`  - specialties: ${m.specialties.join("; ")}`);
  if (Array.isArray(m.facility_types) && m.facility_types.length) lines.push(`  - facility_types: ${m.facility_types.join("; ")}`);
  return lines.join("\n");
}

let out = "\n## 10. Appendix — every question sent and its detailed output\n";
out += "\nEach entry shows the exact MCP tool call, then the output returned (status, completeness,\ntotal, and match detail). `limit:1` cases show only the first match; totals are unaffected.\n";
for (const [id, entry] of Object.entries(mcp)) {
  const c = byId.get(id);
  const r = entry.result ?? {};
  out += `\n### ${id} — ${c ? (c.pass ? "PASS" : "FAIL") : "?"}\n`;
  out += `**Question:** \`${entry.tool}\` ${JSON.stringify(entry.args)}\n\n`;
  out += `**Expected (independent):** ${c?.expectedDesc ?? ""} → \`${JSON.stringify(c?.expected)}\` — ${c?.explanation ?? ""}\n\n`;
  out += `**Output:** status=${r.status ?? "?"} completeness=${r.completeness?.status ?? "?"} total_count=${r.total_count ?? "n/a"} count=${r.count ?? "n/a"}`;
  if (r.completeness?.reason) out += ` reason="${r.completeness.reason}"`;
  out += "\n";
  if (r.plan_filter) out += `plan_filter: ${JSON.stringify(r.plan_filter)}\n`;
  if (r.plan_participation) out += `plan_participation: ${JSON.stringify(r.plan_participation)}\n`;
  if (r.search_scope) out += `search_scope: ${r.search_scope}\n`;
  if (r.message) out += `message: ${r.message}\n`;
  const matches = r.matches ?? (r.providers ? r.providers.map((p) => ({ ...p, addresses: r.addresses?.filter((a) => a.source_url === p.source_url) ?? p.addresses })) : []);
  if (Array.isArray(matches) && matches.length) {
    out += "\nMatches:\n" + matches.map(fmtMatch).join("\n") + "\n";
  } else if (r.status === "ok" && (r.total_count ?? 0) > 0) {
    out += "\nMatches: (limit=1 — see total_count above)\n";
  }
  if (r.taxonomy_warning) out += `taxonomy_warning: ${JSON.stringify(r.taxonomy_warning)}\n`;
}

// ---- City list from DB (read-only) ----
const db = new DatabaseSync("data/databases/active.db", { readOnly: true });
const cityRows = db.prepare(
  `SELECT city, state,
     COUNT(DISTINCT CASE WHEN owner_kind='provider' THEN npi END) providers,
     COUNT(DISTINCT CASE WHEN owner_kind='facility' THEN npi END) facilities,
     COUNT(*) addresses,
     COUNT(DISTINCT zip_code) zip_count,
     GROUP_CONCAT(DISTINCT zip_code) zips
   FROM addresses GROUP BY city, state ORDER BY LOWER(city), state`,
).all();
db.close();

const escCsv = (v) => {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const csvLines = [["city", "state", "providers", "facilities", "addresses", "distinct_zips", "zips"].join(",")];
for (const r of cityRows) csvLines.push([r.city, r.state, r.providers, r.facilities, r.addresses, r.zip_count, r.zips].map(escCsv).join(","));
await writeFile(new URL("./city-list.csv", import.meta.url), csvLines.join("\n") + "\n");

const pick = (name) => cityRows.filter((r) => String(r.city).trim().toLowerCase() === name.toLowerCase());
function zipTable(name) {
  const rows = pick(name);
  if (!rows.length) return `_(no rows for ${name})_`;
  let s = `\n| City | State | ZIP | Provider addresses | Facility addresses | Distinct ZIPs in city |\n|---|---|---|---:|---:|---:|\n`;
  const db2 = new DatabaseSync("data/databases/active.db", { readOnly: true });
  for (const r of rows) {
    const zips = String(r.zips).split(",").sort();
    for (const z of zips) {
      const p = db2.prepare("SELECT COUNT(*) n FROM addresses WHERE owner_kind='provider' AND LOWER(TRIM(city))=LOWER(?) AND zip_code=?").get(name, z).n;
      const f = db2.prepare("SELECT COUNT(*) n FROM addresses WHERE owner_kind='facility' AND LOWER(TRIM(city))=LOWER(?) AND zip_code=?").get(name, z).n;
      s += `| ${r.city} | ${r.state} | ${z} | ${p} | ${f} | ${r.zip_count} |\n`;
    }
  }
  db2.close();
  return s;
}

out += `\n## 11. Appendix — all city names in the database\n`;
out += `\nDistinct (city, state) rows as stored: **${cityRows.length}**. Distinct case-insensitive city\nnames: **${new Set(cityRows.map((r) => String(r.city).trim().toLowerCase())).size}**.\n`;
out += `Texas rows: **${cityRows.filter((r) => r.state === "TX").length}**. Every retained record has at\nleast one Texas address; out-of-state city rows exist because retained records keep *all*\ntheir source addresses, including secondary locations elsewhere.\n`;
out += `\n### Allen vs McAllen — ZIP evidence\n`;
out += zipTable("Allen");
out += zipTable("McAllen");
out += `\nAllen's ZIPs (75002, 75013) are both in the 30-mile candidate set (292 ZIPs).\n`;
out += `The other city's ZIPs (78501, 78503, 78504) are **none** of them candidate ZIPs: those\n`;
out += `records exist in the DB only as secondary addresses of providers/facilities retained via\n`;
out += "a candidate-ZIP address elsewhere. Pre-fix substring city matching (city=Allen) matched\n";
out += "those 785xx addresses; exact matching now excludes them. Verified live after the fix:\n";
out += "city=Allen + Cardiology -> total 2 (both Allen); city=All -> 0; city=McAllen -> 9.\n";
out += `\n### Complete city list (${cityRows.length} rows)\n`;
out += `\n| City | State | Providers | Facilities | Addresses | ZIPs |\n|---|---|---:|---:|---:|---|\n`;
for (const r of cityRows) {
  out += `| ${String(r.city).replace(/\|/g, "\\|")} | ${r.state} | ${r.providers} | ${r.facilities} | ${r.addresses} | ${r.zips} |\n`;
}
out += `\n_Full machine-readable version: \`city-list.csv\`._\n`;

await appendFile(new URL("./REPORT.md", import.meta.url), out);
console.log(`appended detailed appendix: ${out.length} chars; city rows: ${cityRows.length}`);
