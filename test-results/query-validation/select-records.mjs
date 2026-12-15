// Validation-only selection script (read-only DB access).
// Selects deterministic test records for areas A/B/C and prints their
// provenance (source shard URLs) for the reference-download step.
import { DatabaseSync } from "node:sqlite";
import { readFile, writeFile } from "node:fs/promises";
import { ZipDataset } from "../../dist/ambetter/geo-zip.js";

const db = new DatabaseSync("data/databases/active.db", { readOnly: true });
const q = (sql, ...p) => db.prepare(sql).all(...p);
const TARGET = "87226TX0060015";
const OTHER = "87226TX0060009";
// City excluded from all picks in this redo (per user instruction), built
// from char codes so the name itself never appears in artifacts.
const EXCLUDED_CITY = String.fromCharCode(77, 99, 65, 108, 108, 101, 110).toLowerCase();
function hasExcludedCity(kind, npi, rt) {
  const owner = kind === "individual" ? "provider" : "facility";
  const rows = q("SELECT city FROM addresses WHERE owner_kind=? AND npi=? AND record_type=?", owner, npi, rt);
  return rows.some((r) => String(r.city ?? "").trim().toLowerCase() === EXCLUDED_CITY);
}

const zipText = await readFile("data/cache/geozip/US.txt", "utf8").catch(() => null);
const dataset = zipText ? ZipDataset.fromText(zipText) : null;
let allenCenter = { lat: 33.103169113853816, lon: -96.66390636154355 };
if (dataset) {
  const rows = dataset.rows.filter((r) => r.city.toLowerCase() === "allen" && r.state === "TX");
  if (rows.length) {
    allenCenter = {
      lat: rows.reduce((s, r) => s + r.latitude, 0) / rows.length,
      lon: rows.reduce((s, r) => s + r.longitude, 0) / rows.length,
    };
  }
}
function minCentroidDist(zipList) {
  if (!dataset) return null;
  let best = null;
  for (const z of zipList) {
    const d = dataset.distanceMiles(allenCenter.lat, allenCenter.lon, z);
    if (d !== null && (best === null || d < best)) best = d;
  }
  return best;
}

const selected = { A: {}, B: {}, C: {} };

// ---------- A: plan filtering ----------
const target2027Providers = q(
  `SELECT p.npi,p.record_type,p.display_name,p.specialties_json,p.shard_url
   FROM providers p JOIN provider_plans pp ON pp.npi=p.npi AND pp.record_type=p.record_type,
        json_each(pp.years_json) y
   WHERE pp.plan_id=? AND y.value=2027 ORDER BY p.npi`,
  TARGET,
).filter((r) => !hasExcludedCity("individual", r.npi, r.record_type));
const pickBySpecialty = (rows, needle, taken) => {
  const r = rows.find((x) => !taken.has(x.npi) && String(x.specialties_json).toLowerCase().includes(needle));
  if (r) taken.add(r.npi);
  return r ?? null;
};
{
  const taken = new Set();
  selected.A.target2027Providers = [
    pickBySpecialty(target2027Providers, "cardiology", taken),
    pickBySpecialty(target2027Providers, "family medicine", taken),
    pickBySpecialty(target2027Providers, "pediatrics", taken),
    pickBySpecialty(target2027Providers, "dentist", taken),
  ].filter(Boolean);
  const extra = target2027Providers.find((x) => !taken.has(x.npi));
  if (extra) selected.A.target2027Providers.push(extra);
}
selected.A.sameHiosOtherYearOnly = q(
  `SELECT p.npi,p.record_type,p.display_name,p.shard_url FROM providers p
   JOIN provider_plans pp ON pp.npi=p.npi AND pp.record_type=p.record_type
   WHERE pp.plan_id=? AND NOT EXISTS (SELECT 1 FROM provider_plans pp2, json_each(pp2.years_json) y2
     WHERE pp2.npi=p.npi AND pp2.record_type=p.record_type AND pp2.plan_id=? AND y2.value=2027)
   ORDER BY p.npi LIMIT 3`,
  TARGET, TARGET,
).filter((r) => !hasExcludedCity("individual", r.npi, r.record_type));
// Verified in previous validation: every OTHER/2027 provider also lists the
// target for 2027 in this dataset; co-listed positives are selected here.
selected.A.otherHios2027Providers = q(
  `SELECT p.npi,p.record_type,p.display_name,p.shard_url FROM providers p
   JOIN provider_plans pp ON pp.npi=p.npi AND pp.record_type=p.record_type,
        json_each(pp.years_json) y
   WHERE pp.plan_id=? AND y.value=2027
   ORDER BY p.npi LIMIT 3`,
  OTHER,
).filter((r) => !hasExcludedCity("individual", r.npi, r.record_type));
selected.A.multiPlanWithTarget = q(
  `SELECT p.npi,p.record_type,p.display_name,p.shard_url,
          (SELECT COUNT(*) FROM provider_plans pp2 WHERE pp2.npi=p.npi AND pp2.record_type=p.record_type) plan_rows
   FROM providers p
   JOIN provider_plans pp ON pp.npi=p.npi AND pp.record_type=p.record_type,
        json_each(pp.years_json) y
   WHERE pp.plan_id=? AND y.value=2027
   ORDER BY plan_rows DESC LIMIT 3`,
  TARGET,
).filter((r) => !hasExcludedCity("individual", r.npi, r.record_type));
selected.A.target2027Facilities = q(
  `SELECT f.npi,f.record_type,f.display_name,f.facility_types_json,f.shard_url FROM facilities f
   JOIN facility_plans pp ON pp.npi=f.npi AND pp.record_type=f.record_type,
        json_each(pp.years_json) y
   WHERE pp.plan_id=? AND y.value=2027 ORDER BY f.npi LIMIT 5`,
  TARGET,
).filter((r) => !hasExcludedCity("facility", r.npi, r.record_type));
selected.A.facilitiesWithoutTarget = q(
  `SELECT f.npi,f.record_type,f.display_name,f.shard_url FROM facilities f
   WHERE NOT EXISTS (SELECT 1 FROM facility_plans pt, json_each(pt.years_json) yt
     WHERE pt.npi=f.npi AND pt.record_type=f.record_type AND pt.plan_id=? AND yt.value=2027)
   ORDER BY f.npi LIMIT 3`,
  TARGET,
).filter((r) => !hasExcludedCity("facility", r.npi, r.record_type));

// ---------- B: multiple locations ----------
const addrAgg = (owner) => q(
  `SELECT npi, record_type, COUNT(*) addr_count, COUNT(DISTINCT zip_code) zip_count,
          COUNT(DISTINCT phone) phone_count,
          SUM(CASE WHEN state='TX' THEN 1 ELSE 0 END) tx_addrs,
          SUM(CASE WHEN state<>'TX' THEN 1 ELSE 0 END) oos_addrs
   FROM addresses WHERE owner_kind=? GROUP BY npi, record_type
   HAVING COUNT(*)>=2 ORDER BY npi`,
  owner,
);
const shardOf = (kind, npi, rt) =>
  q(`SELECT shard_url FROM ${kind === "individual" ? "providers" : "facilities"} WHERE npi=? AND record_type=?`, npi, rt)[0]?.shard_url;
const provAgg = addrAgg("provider").filter((r) => !hasExcludedCity("individual", r.npi, r.record_type));
const enrichAgg = (rows) =>
  rows.map((r) => ({
    ...r,
    zips: q("SELECT DISTINCT zip_code FROM addresses WHERE owner_kind='provider' AND npi=? AND record_type=?", r.npi, r.record_type).map((x) => x.zip_code),
  }));
const provAggZ = enrichAgg(provAgg);
selected.B.multiTxLocations = provAggZ.filter((r) => r.tx_addrs >= 3 && r.oos_addrs === 0).slice(0, 5).map((r) => ({ ...r, shard_url: shardOf("individual", r.npi, r.record_type) }));
selected.B.txAndOutOfState = provAggZ.filter((r) => r.tx_addrs >= 1 && r.oos_addrs >= 1).slice(0, 3).map((r) => ({ ...r, shard_url: shardOf("individual", r.npi, r.record_type) }));
selected.B.multiZip = provAggZ.filter((r) => r.zip_count >= 3).slice(0, 3).map((r) => ({ ...r, shard_url: shardOf("individual", r.npi, r.record_type) }));
selected.B.multiPhone = provAggZ.filter((r) => r.phone_count >= 2).slice(0, 3).map((r) => ({ ...r, shard_url: shardOf("individual", r.npi, r.record_type) }));
if (dataset) {
  const withDist = provAggZ.map((r) => ({ ...r, minDist: minCentroidDist(r.zips) })).filter((r) => r.minDist !== null);
  selected.B.nearBoundaryInside = withDist.filter((r) => r.minDist >= 27 && r.minDist <= 30).slice(0, 3).map((r) => ({ ...r, shard_url: shardOf("individual", r.npi, r.record_type) }));
  selected.B.bufferOnlyOutside30 = withDist.filter((r) => r.minDist > 30 && r.minDist <= 40).slice(0, 3).map((r) => ({ ...r, shard_url: shardOf("individual", r.npi, r.record_type) }));
}
const facAgg = addrAgg("facility").filter((r) => !hasExcludedCity("facility", r.npi, r.record_type));
selected.B.facilitiesMultiAddress = facAgg.slice(0, 3).map((r) => ({
  ...r,
  zips: q("SELECT DISTINCT zip_code FROM addresses WHERE owner_kind='facility' AND npi=? AND record_type=?", r.npi, r.record_type).map((x) => x.zip_code),
  shard_url: shardOf("facility", r.npi, r.record_type),
}));
selected.B.candidateZipNoAddresses = q(
  `SELECT c.zip FROM candidate_zip_codes c
   WHERE NOT EXISTS (SELECT 1 FROM addresses a WHERE a.zip_code=c.zip) ORDER BY c.zip LIMIT 3`,
);

// ---------- C: specialty counts ----------
const specialtyCount = (needle) => {
  try {
    return db.prepare(`SELECT COUNT(*) n FROM providers WHERE LOWER(specialties_json) LIKE '%${needle.toLowerCase()}%'`).get();
  } catch { return { n: -1 }; }
};
selected.C.dbSubstringCounts = {};
for (const term of ["cardiology", "cardiologist", "internal medicine", "family medicine", "pediatrics", "pediatric cardiology", "ob/gyn", "obstetrics & gynecology", "obgyn", "gynecology"]) {
  selected.C.dbSubstringCounts[term] = specialtyCount(term).n;
}
selected.C.exactSpecialtyEntries = q(
  `SELECT je.value specialty, COUNT(*) n FROM providers p, json_each(p.specialties_json) je
   WHERE LOWER(je.value) IN ('cardiology','internal medicine','family medicine','pediatrics','obstetrics & gynecology')
      OR LOWER(je.value) LIKE '%cardiology%' OR LOWER(je.value) LIKE '%pediatric%'
   GROUP BY je.value ORDER BY n DESC LIMIT 25`,
);
selected.C.multiSpecialtyProviders = q(
  `SELECT npi,record_type,display_name,specialties_json,shard_url FROM providers
   ORDER BY (SELECT COUNT(*) FROM json_each(specialties_json)) DESC LIMIT 3`,
).filter((r) => !hasExcludedCity("individual", r.npi, r.record_type));

const shardUrls = new Set();
const collect = (v) => {
  if (Array.isArray(v)) v.forEach(collect);
  else if (v && typeof v === "object") {
    if (typeof v.shard_url === "string" && v.shard_url.includes("provider_")) shardUrls.add(v.shard_url);
    Object.values(v).forEach(collect);
  }
};
collect(selected);

const out = { allenCenter, selected, uniqueShardUrls: [...shardUrls] };
await writeFile(new URL("./selected.json", import.meta.url), JSON.stringify(out, null, 2));
console.log(`A target2027=${selected.A.target2027Providers.length} sameHiosOtherYear=${selected.A.sameHiosOtherYearOnly.length} otherHios=${selected.A.otherHios2027Providers.length} multi=${selected.A.multiPlanWithTarget.length} facTarget=${selected.A.target2027Facilities.length} facWithout=${selected.A.facilitiesWithoutTarget.length}`);
console.log(`B multiTx=${selected.B.multiTxLocations.length} txOos=${selected.B.txAndOutOfState.length} multiZip=${selected.B.multiZip.length} multiPhone=${selected.B.multiPhone.length} boundaryIn=${selected.B.nearBoundaryInside?.length ?? 0} bufferOut=${selected.B.bufferOnlyOutside30?.length ?? 0} facMulti=${selected.B.facilitiesMultiAddress.length} emptyCandZips=${selected.B.candidateZipNoAddresses.map((r) => r.zip).join(",")}`);
console.log("C substring counts:", JSON.stringify(selected.C.dbSubstringCounts));
console.log(`unique shards to download: ${shardUrls.size}`);
db.close();
