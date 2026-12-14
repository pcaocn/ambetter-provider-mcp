import { readFile, writeFile } from "node:fs/promises";

const a = JSON.parse(await readFile(new URL("./matrix-analysis.json", import.meta.url), "utf8"));
const ref = JSON.parse(await readFile(new URL("./reference-records.json", import.meta.url), "utf8"));
const esc = (v) => {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
function srcFields(c) {
  const npi = String(c.recordId ?? "").split("/")[0];
  const key = Object.keys(ref.records).find((k) => k.split(":")[1] === npi);
  if (!key) return "DB-aggregate computation (see explanation)";
  const r = ref.records[key].record;
  return (
    "plans=" + JSON.stringify((r.plans || []).map((p) => [p.plan_id, p.years])) +
    " specialties=" + JSON.stringify(r.specialty || r.facility_type || []) +
    " addresses=" + JSON.stringify((r.addresses || []).map((x) => [x.city, x.state, x.zip, x.phone || ""]))
  );
}
const lines = [["test_id", "area", "record_id", "source_shard_url", "original_source_fields", "expected", "actual", "result", "explanation"].join(",")];
for (const c of a.cases) {
  lines.push([
    c.id, c.area, c.recordId, c.shardUrl || "", srcFields(c),
    JSON.stringify(c.expected), c.actualDesc,
    c.pass === true ? "PASS" : c.pass === false ? "FAIL" : "UNKNOWN",
    c.explanation,
  ].map(esc).join(","));
}
for (const f of a.fidFails) {
  lines.push([
    "FID-" + f.key, "FIDELITY", f.key, f.shardUrl,
    "source vs DB plans/addresses/specialties", true,
    `plansOk=${f.plansOk} addrOk=${f.addrOk} specOk=${f.specOk}`, "FAIL",
    JSON.stringify(f.addrDiffs),
  ].map(esc).join(","));
}
await writeFile(new URL("./test-matrix.csv", import.meta.url), lines.join("\n") + "\n");
console.log("matrix rows:", lines.length - 1, "pass:", a.cases.filter((c) => c.pass).length, "fail:", a.cases.filter((c) => c.pass === false).length);
