// Independent comparison: original source records vs DB rows vs MCP results.
// Read-only DB access. Writes matrix-analysis.json and prints pass/fail summary.
import { DatabaseSync } from "node:sqlite";
import { readFile, writeFile } from "node:fs/promises";
import { ZipDataset } from "../../dist/ambetter/geo-zip.js";
import { normalizeProvider } from "../../dist/ambetter/normalize.js";
import { normalizeHios as normH } from "../../dist/ambetter/manifest.js";

const db = new DatabaseSync("data/databases/active.db", { readOnly: true });
const q = (sql, ...p) => db.prepare(sql).all(...p);
const one = (sql, ...p) => db.prepare(sql).get(...p);
const selected = JSON.parse(await readFile(new URL("./selected.json", import.meta.url), "utf8"));
const reference = JSON.parse(await readFile(new URL("./reference-records.json", import.meta.url), "utf8"));
const mcp = JSON.parse(await readFile(new URL("./mcp-results.json", import.meta.url), "utf8"));
const dataset = ZipDataset.fromText(await readFile("data/cache/geozip/US.txt", "utf8"));
const center = dataset.resolve("Allen, TX");
const TARGET = "87226TX0060015";
const OTHER = "87226TX0060009";

function sourcePlans(raw) {
  const map = new Map();
  for (const e of raw.plans ?? []) {
    const h = normH(e.plan_id);
    if (!h) continue;
    const key = `${h}|${e.network_tier ?? ""}`;
    if (!map.has(key)) map.set(key, new Set());
    (e.years ?? []).map(Number).forEach((y) => map.get(key).add(y));
  }
  return new Map([...map].map(([k, v]) => [k, [...v].sort((a, b) => a - b)]));
}
function dbPlans(kind, npi, rt) {
  const table = kind === "individual" ? "provider_plans" : "facility_plans";
  const map = new Map();
  for (const r of q(`SELECT plan_id,network_tier,years_json FROM ${table} WHERE npi=? AND record_type=?`, npi, rt)) {
    map.set(`${r.plan_id}|${r.network_tier ?? ""}`, JSON.parse(r.years_json));
  }
  return map;
}
function mapsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    const bv = b.get(k);
    if (!bv || JSON.stringify(v) !== JSON.stringify(bv)) return false;
  }
  return true;
}
function sourceHasPlan(raw, hios, year) {
  return (raw.plans ?? []).some((e) => normH(e.plan_id) === hios && (year == null || (e.years ?? []).map(Number).includes(year)));
}
function minDistForAddrs(addrs) {
  let best = null;
  for (const a of addrs) {
    if (!a.zip) continue;
    const d = dataset.distanceMiles(center.latitude, center.longitude, a.zip);
    if (d !== null && (best === null || d < best)) best = d;
  }
  return best;
}
function dbAddresses(kind, npi, rt) {
  return q(
    "SELECT address,address_2,city,state,zip_code,phone,dedupe_key FROM addresses WHERE owner_kind=? AND npi=? AND record_type=?",
    kind === "individual" ? "provider" : "facility", npi, rt,
  );
}

// ---- DB-vs-source fidelity for all extracted records ----
const fidelity = [];
for (const [key, entry] of Object.entries(reference.records)) {
  const [kind, npi, rt] = key.split(":");
  const prov = normalizeProvider(entry.record, kind);
  const plansOk = mapsEqual(sourcePlans(entry.record), dbPlans(kind, npi, rt));
  const srcAddr = new Map((prov?.addresses ?? []).map((a) => [a.dedupeKey, a]));
  const dbAddrRows = dbAddresses(kind, npi, rt);
  let addrOk = srcAddr.size === dbAddrRows.length;
  const addrDiffs = [];
  if (addrOk) {
    for (const r of dbAddrRows) {
      const s = srcAddr.get(r.dedupe_key);
      if (!s) { addrOk = false; addrDiffs.push(`db-only ${r.dedupe_key}`); continue; }
      const pairs = [[s.address, r.address], [s.address2, r.address_2], [s.city, r.city], [s.state, r.state], [s.zip, r.zip_code], [s.phone, r.phone]];
      if (pairs.some(([x, y]) => (x ?? null) !== (y ?? null))) { addrOk = false; addrDiffs.push(`field mismatch ${r.dedupe_key}`); }
    }
    for (const k of srcAddr.keys()) if (!dbAddrRows.some((r) => r.dedupe_key === k)) { addrOk = false; addrDiffs.push(`src-only ${k}`); }
  }
  let specOk = null;
  if (kind === "individual") {
    const dbRow = one("SELECT specialties_json FROM providers WHERE npi=? AND record_type=?", npi, rt);
    const dbSpecs = dbRow ? JSON.parse(dbRow.specialties_json) : null;
    specOk = JSON.stringify([...(prov?.specialties ?? [])].sort()) === JSON.stringify([...(dbSpecs ?? [])].sort());
  }
  fidelity.push({ key, kind, npi, recordType: rt, shardUrl: entry.shardUrl, plansOk, addrOk, addrDiffs, specOk, sourcePlanCount: sourcePlans(entry.record).size, dbPlanCount: dbPlans(kind, npi, rt).size, sourceAddrCount: srcAddr.size, dbAddrCount: dbAddrRows.length });
}
const fidFails = fidelity.filter((f) => !f.plansOk || !f.addrOk || f.specOk === false);
console.log(`FIDELITY: ${fidelity.length} records, plansOk=${fidelity.filter((f) => f.plansOk).length}, addrOk=${fidelity.filter((f) => f.addrOk).length}, specOk=${fidelity.filter((f) => f.specOk !== false).length}, failures=${fidFails.length}`);
for (const f of fidFails) console.log("FIDELITY-FAIL", JSON.stringify(f));

function expectedInGeo30(kind, npi, rt, hios, year) {
  const rows = dbAddresses(kind, npi, rt);
  const d = minDistForAddrs(rows.map((r) => ({ zip: r.zip_code })));
  if (d === null || d > 30) return { expected: false, dist: d };
  if (!hios) return { expected: true, dist: d };
  const ref = reference.records[`${kind}:${npi}:${rt}`];
  return { expected: ref ? sourceHasPlan(ref.record, hios, year) : null, dist: d };
}

const cases = [];
function addCase(id, area, recordId, shardUrl, expectedDesc, expected, actualDesc, pass, explanation) {
  cases.push({ id, area, recordId, shardUrl, expectedDesc, expected, actualDesc, pass, explanation });
}
const mcpTotal = (id) => mcp[id]?.result?.total_count ?? null;
const mcpFound = (id) => (mcp[id]?.result?.total_count ?? 0) > 0;
const A = selected.selected.A;
const B = selected.selected.B;
const refOf = (kind, npi, rt) => reference.records[`${kind}:${npi}:${rt}`];

for (const r of A.target2027Providers) {
  const ref = refOf("individual", r.npi, r.record_type);
  for (const [suffix, year] of [["2027", 2027], ["2026", 2026], ["noyear", null]]) {
    const exp = expectedInGeo30("individual", r.npi, r.record_type, TARGET, year);
    const id = `A1-${r.npi}-${suffix}`;
    addCase(id, "A", `${r.npi}/${r.record_type}`, ref?.shardUrl ?? r.shard_url,
      `geo30+source has target=${year ?? "any"}`,
      exp.expected === null ? "unknown(no ref)" : exp.expected,
      `total_count=${mcpTotal(id)} dist=${exp.dist?.toFixed(1) ?? "null"}`,
      exp.expected === null ? null : mcpFound(id) === exp.expected,
      `source years for target: ${JSON.stringify((ref.record.plans ?? []).filter((e) => normH(e.plan_id) === TARGET).map((e) => e.years))}; minCentroidDist=${exp.dist?.toFixed(1)}mi`);
  }
  const get = mcp[`A1-${r.npi}-get`]?.result;
  const part = get?.plan_participation ?? {};
  addCase(`A1-${r.npi}-get`, "A", `${r.npi}/${r.record_type}`, ref?.shardUrl ?? r.shard_url,
    "get_provider listed_for_plan, exact_member_variant_verified=false",
    true, `status=${get?.status} part=${part.status} hiosMatch=${part.hios_plan_id_match} exactVerified=${part.exact_member_variant_verified} scope=${get?.search_scope}`,
    get?.status === "ok" && part.exact_member_variant_verified === false && part.requested_member_variant === "87226TX0060015-06",
    "variant disclaimer fields inspected in live response");
}
for (const r of A.otherHios2027Providers) {
  const ref = refOf("individual", r.npi, r.record_type);
  for (const [suffix, hios, year] of [["other2027", OTHER, 2027], ["other2025", OTHER, 2025]]) {
    const exp = expectedInGeo30("individual", r.npi, r.record_type, hios, year);
    const id = `A3-${r.npi}-${suffix}`;
    addCase(id, "A", `${r.npi}/${r.record_type}`, ref?.shardUrl ?? r.shard_url,
      `geo30+source has ${hios}/${year}`, exp.expected,
      `total_count=${mcpTotal(id)} dist=${exp.dist?.toFixed(1) ?? "null"}`,
      exp.expected === null ? null : mcpFound(id) === exp.expected,
      `source ${OTHER} years: ${JSON.stringify((ref.record.plans ?? []).filter((e) => normH(e.plan_id) === OTHER).map((e) => e.years))}`);
  }
}
{
  const r = A.target2027Providers[0];
  addCase("A-nonexistent-plan", "A", `${r.npi}/${r.record_type}`, refOf("individual", r.npi, r.record_type)?.shardUrl ?? r.shard_url,
    "nonexistent HIOS matches nothing", false, `total_count=${mcpTotal("A-nonexistent-plan")}`, mcpFound("A-nonexistent-plan") === false, "negative control");
}
for (const r of A.target2027Facilities) {
  const ref = refOf("facility", r.npi, r.record_type);
  const exp = expectedInGeo30("facility", r.npi, r.record_type, TARGET, 2027);
  const id = `A5-${r.npi}-2027`;
  addCase(id, "A", `${r.npi}/${r.record_type}`, ref?.shardUrl ?? r.shard_url,
    "facility geo30+source target2027", exp.expected, `total_count=${mcpTotal(id)} dist=${exp.dist?.toFixed(1) ?? "null"}`,
    exp.expected === null ? null : mcpFound(id) === exp.expected, `source target years: ${JSON.stringify((ref.record.plans ?? []).filter((e) => normH(e.plan_id) === TARGET).map((e) => e.years))}`);
}
for (const r of A.facilitiesWithoutTarget) {
  const ref = refOf("facility", r.npi, r.record_type);
  const id = `A6-${r.npi}-target2027`;
  addCase(id, "A", `${r.npi}/${r.record_type}`, ref?.shardUrl ?? r.shard_url,
    "facility without target2027 excluded", false, `total_count=${mcpTotal(id)}`,
    mcpFound(id) === false, `source target entries: ${JSON.stringify((ref.record.plans ?? []).filter((e) => normH(e.plan_id) === TARGET).map((e) => e.years))}`);
}

function checkB(id, kind, r, label) {
  const ref = refOf(kind, r.npi, r.record_type);
  const exp = expectedInGeo30(kind, r.npi, r.record_type, null, null);
  const res = mcp[id]?.result;
  const actualFound = (res?.total_count ?? 0) > 0;
  const srcProv = ref ? normalizeProvider(ref.record, kind) : null;
  const mcpAddrs = res?.matches?.[0]?.addresses ?? [];
  const addrMatch = srcProv ? mcpAddrs.length === srcProv.addresses.length : null;
  const pass = exp.expected === null ? null : actualFound === exp.expected && (exp.expected === false || addrMatch === true || addrMatch === null);
  addCase(id, "B", `${r.npi}/${r.record_type}`, ref?.shardUrl ?? r.shard_url ?? "",
    `${label}: geo30 inclusion by min centroid dist`,
    exp.expected,
    `total=${res?.total_count} dist=${exp.dist?.toFixed(1) ?? "null"} mcpAddrCount=${mcpAddrs.length} srcAddrCount=${srcProv?.addresses.length ?? "?"}`,
    pass,
    `minDist=${exp.dist?.toFixed(1) ?? "null"}mi; source addresses=${srcProv?.addresses.length ?? "?"}`);
}
for (const r of B.multiTxLocations ?? []) checkB(`B-multiTx-${r.npi}`, "individual", r, "multi-TX locations");
for (const r of B.txAndOutOfState ?? []) checkB(`B-txOos-${r.npi}`, "individual", r, "TX+out-of-state");
for (const r of B.nearBoundaryInside ?? []) checkB(`B-boundaryIn-${r.npi}`, "individual", r, "near-boundary inside (27-30mi)");
for (const r of B.bufferOnlyOutside30 ?? []) checkB(`B-bufferOut-${r.npi}`, "individual", r, "buffer-only 30-40mi (excluded at radius30)");
for (const r of B.facilitiesMultiAddress ?? []) checkB(`B-fac-${r.npi}`, "facility", r, "facility multi-address");
{
  const zip = B.candidateZipNoAddresses?.[0]?.zip;
  const id = `B-emptyzip-${zip}`;
  addCase(id, "B", zip, "", "candidate ZIP with no retained addresses returns 0", 0, `total_count=${mcpTotal(id)}`, mcpTotal(id) === 0, "DB verified: no addresses rows for this candidate ZIP");
}

// C: specialty totals expected from DB (substring + centroid<=30 [+ exact city])
const providersAll = q("SELECT npi,record_type,specialties_json FROM providers");
const addrByProvider = new Map();
for (const a of q("SELECT npi,record_type,zip_code,city FROM addresses WHERE owner_kind='provider'")) {
  const k = `${a.npi}|${a.record_type}`;
  if (!addrByProvider.has(k)) addrByProvider.set(k, []);
  addrByProvider.get(k).push(a);
}
const minDistCache = new Map();
function providerMinDist(npi, rt) {
  const k = `${npi}|${rt}`;
  if (!minDistCache.has(k)) minDistCache.set(k, minDistForAddrs((addrByProvider.get(k) ?? []).map((a) => ({ zip: a.zip_code }))));
  return minDistCache.get(k);
}
const targetSet = new Set(q("SELECT DISTINCT npi,record_type FROM provider_plans pp, json_each(pp.years_json) y WHERE pp.plan_id=? AND y.value=2027", TARGET).map((r) => `${r.npi}|${r.record_type}`));
function expectedSpecialtyTotal(term, withTarget, exactCity = null) {
  const needle = term.toLowerCase();
  let n = 0;
  for (const p of providersAll) {
    if (!JSON.parse(p.specialties_json).some((s) => String(s).toLowerCase().includes(needle))) continue;
    if (withTarget && !targetSet.has(`${p.npi}|${p.record_type}`)) continue;
    const d = providerMinDist(p.npi, p.record_type);
    if (d === null || d > 30) continue;
    if (exactCity !== null) {
      const addrs = addrByProvider.get(`${p.npi}|${p.record_type}`) ?? [];
      if (!addrs.some((a) => String(a.city ?? "").trim().toLowerCase() === exactCity)) continue;
    }
    n++;
  }
  return n;
}
for (const term of ["Cardiology", "cardiology", "CARDIOLOGY", "Cardiologist", "Internal Medicine", "Internal Medicine Physician", "Family Medicine", "Family Nurse Practitioner", "Pediatrics", "Pediatric", "Pediatric Cardiology", "OB/GYN", "Obstetrics & Gynecology", "OBGYN", "Gynecology"]) {
  const id = `C:${term}`;
  const exp = expectedSpecialtyTotal(term, false);
  const actual = mcpTotal(id);
  addCase(id, "C", `specialty:${term}`, "", `geo30 substring count for '${term}'`, exp, `total_count=${actual}`, actual === exp, "expected computed independently from DB specialties_json + ZIP-centroid <=30mi");
}
{
  const exp = expectedSpecialtyTotal("Cardiology", true);
  addCase("C:Cardiology+target2027", "C", "specialty:Cardiology+target2027", "", "geo30 cardiology substring AND target2027", exp, `total_count=${mcpTotal("C:Cardiology+target2027")}`, mcpTotal("C:Cardiology+target2027") === exp, "combined specialty+plan+geo");
  addCase("C:facility-specialty", "C", "facilities", "", "facility specialty filter matches nothing (source has no facility specialty)", 0, `total_count=${mcpTotal("C:facility-specialty")}`, mcpTotal("C:facility-specialty") === 0, "facilities carry no specialty text");
  const gp = mcp["C:get-multi-specialty"]?.result;
  const top = selected.selected.C.multiSpecialtyProviders[0];
  const ref = refOf("individual", top.npi, top.record_type);
  const srcSpecs = ref ? [...new Set(ref.record.specialty ?? [])].sort() : [];
  const mcpSpecs = [...(gp?.providers?.[0]?.specialties ?? [])].sort();
  addCase("C:get-multi-specialty", "C", `${top.npi}/${top.record_type}`, ref?.shardUrl ?? top.shard_url ?? "",
    "multiple specialties preserved without duplication", `${srcSpecs.length} specialties`,
    `mcp specialties=${JSON.stringify(mcpSpecs)}`, JSON.stringify(srcSpecs) === JSON.stringify(mcpSpecs), "get_provider specialties vs source specialty[]");
  const expAllen = expectedSpecialtyTotal("Cardiology", false, "allen");
  const allenActual = mcpTotal("C:city-exact-allen");
  const allenMatches = mcp["C:city-exact-allen"]?.result?.matches ?? [];
  const allAllenExact = allenMatches.every((m) => (m.addresses ?? []).some((a) => String(a.city ?? "").trim().toLowerCase() === "allen"));
  addCase("C:city-exact-allen", "C", "specialty:Cardiology+city=Allen", "", "exact city=Allen (case-insensitive whole-name) cardiology geo30 count", expAllen, `total_count=${allenActual} returnedMatchesAllHaveExactAllenAddress=${allAllenExact}`, allenActual === expAllen, "city filter is exact equality, not substring; expected computed with exact-city predicate over DB addresses");
  const expAll = expectedSpecialtyTotal("Cardiology", false, "all");
  addCase("C:city-partial-all", "C", "city=All", "", "partial city term 'All' matches no city exactly", expAll, `total_count=${mcpTotal("C:city-partial-all")}`, mcpTotal("C:city-partial-all") === expAll, "no city is exactly named 'All' in retained addresses");
}

const cardioDbWide = providersAll.filter((p) => JSON.parse(p.specialties_json).some((s) => String(s).toLowerCase().includes("cardiology"))).length;
const cardioTargetDbWide = providersAll.filter((p) => JSON.parse(p.specialties_json).some((s) => String(s).toLowerCase().includes("cardiology")) && targetSet.has(`${p.npi}|${p.record_type}`)).length;

const pass = cases.filter((c) => c.pass === true).length;
const fail = cases.filter((c) => c.pass === false).length;
const unknown = cases.filter((c) => c.pass === null).length;
console.log(`\nCASES: pass=${pass} fail=${fail} unknown=${unknown} total=${cases.length}`);
for (const c of cases.filter((x) => x.pass !== true)) console.log("CASE", c.id, "pass=", c.pass, "expected=", JSON.stringify(c.expected), "actual=", c.actualDesc, "|", c.explanation);
console.log(`CARDIOLOGY DB-wide substring=${cardioDbWide} target2027=${cardioTargetDbWide} geo30=${expectedSpecialtyTotal("Cardiology", false)} geo30+target=${expectedSpecialtyTotal("Cardiology", true)} geo30+exactCityAllen=${expectedSpecialtyTotal("Cardiology", false, "allen")}`);
await writeFile(new URL("./matrix-analysis.json", import.meta.url), JSON.stringify({ fidelity, fidFails, cases, cardioDbWide, cardioTargetDbWide }, null, 2));
db.close();
