// Spawn the current built MCP server (fresh process, foreign cwd) and run
// the A/B/C query battery. Writes mcp-results.json.
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";

const selected = JSON.parse(await readFile(new URL("./selected.json", import.meta.url), "utf8"));
const A = selected.selected.A;
const B = selected.selected.B;
const TARGET = "87226TX0060015";
const OTHER = "87226TX0060009";

const queries = [];
const add = (id, tool, args) => queries.push({ id, tool, args });

for (const r of A.target2027Providers) {
  add(`A1-${r.npi}-2027`, "search_providers", { location: "Allen, TX", npi: r.npi, plan_id: TARGET, year: 2027, limit: 5 });
  add(`A1-${r.npi}-2026`, "search_providers", { location: "Allen, TX", npi: r.npi, plan_id: TARGET, year: 2026, limit: 5 });
  add(`A1-${r.npi}-noyear`, "search_providers", { location: "Allen, TX", npi: r.npi, plan_id: TARGET, limit: 5 });
  add(`A1-${r.npi}-get`, "get_provider", { npi: r.npi, plan_id: "87226TX0060015-06", year: 2027 });
}
for (const r of A.otherHios2027Providers) {
  add(`A3-${r.npi}-other2027`, "search_providers", { location: "Allen, TX", npi: r.npi, plan_id: OTHER, year: 2027, limit: 5 });
  add(`A3-${r.npi}-other2025`, "search_providers", { location: "Allen, TX", npi: r.npi, plan_id: OTHER, year: 2025, limit: 5 });
}
add("A-nonexistent-plan", "search_providers", { location: "Allen, TX", npi: A.target2027Providers[0].npi, plan_id: "87226TX0060099", year: 2027, limit: 5 });
for (const r of A.target2027Facilities) {
  add(`A5-${r.npi}-2027`, "search_facilities", { location: "Allen, TX", npi: r.npi, plan_id: TARGET, year: 2027, limit: 5 });
}
for (const r of A.facilitiesWithoutTarget) {
  add(`A6-${r.npi}-target2027`, "search_facilities", { location: "Allen, TX", npi: r.npi, plan_id: TARGET, year: 2027, limit: 5 });
}

for (const [label, rows] of [["multiTx", B.multiTxLocations], ["txOos", B.txAndOutOfState], ["boundaryIn", B.nearBoundaryInside], ["bufferOut", B.bufferOnlyOutside30]]) {
  for (const r of rows ?? []) {
    add(`B-${label}-${r.npi}`, "search_providers", { location: "Allen, TX", npi: r.npi, limit: 5 });
  }
}
for (const r of B.facilitiesMultiAddress ?? []) {
  add(`B-fac-${r.npi}`, "search_facilities", { location: "Allen, TX", npi: r.npi, limit: 5 });
}
const emptyZip = B.candidateZipNoAddresses?.[0]?.zip;
if (emptyZip) add(`B-emptyzip-${emptyZip}`, "search_providers", { location: "Allen, TX", zip_code: emptyZip, limit: 5 });

for (const term of ["Cardiology", "cardiology", "CARDIOLOGY", "Cardiologist", "Internal Medicine", "Internal Medicine Physician", "Family Medicine", "Family Nurse Practitioner", "Pediatrics", "Pediatric", "Pediatric Cardiology", "OB/GYN", "Obstetrics & Gynecology", "OBGYN", "Gynecology"]) {
  add(`C:${term}`, "search_providers", { location: "Allen, TX", specialty: term, limit: 1 });
}
add("C:Cardiology+target2027", "search_providers", { location: "Allen, TX", specialty: "Cardiology", plan_id: TARGET, year: 2027, limit: 1 });
add("C:facility-specialty", "search_facilities", { location: "Allen, TX", specialty: "Cardiology", limit: 1 });
add("C:get-multi-specialty", "get_provider", { npi: selected.selected.C.multiSpecialtyProviders[0].npi });
// Exact-city cases (post-fix contract): city term must match the whole city name.
add("C:city-exact-allen", "search_providers", { location: "Allen, TX", city: "Allen", specialty: "Cardiology", limit: 1 });
add("C:city-partial-all", "search_providers", { location: "Allen, TX", city: "All", limit: 1 });

const env = { ...process.env };
for (const k of Object.keys(env)) if (k.startsWith("AMBETTER_")) delete env[k];
const child = spawn("node", ["/Users/pcaocn/Playground/ambetter-provider-mcp/dist/index.js"], {
  cwd: "/tmp",
  env,
  stdio: ["pipe", "pipe", "pipe"],
});
child.stderr.on("data", () => {});
let buffer = "";
const pending = new Map();
child.stdout.on("data", (d) => {
  buffer += d.toString();
  let i;
  while ((i = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, i).trim();
    buffer = buffer.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  }
});
let nextId = 0;
function request(method, params, timeoutMs = 300000) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout ${method}`)), timeoutMs);
    pending.set(id, { resolve: (m) => { clearTimeout(timer); resolve(m); } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
const notify = (m, p) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: m, params: p }) + "\n");

const results = {};
try {
  await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "query-validation-redo", version: "0" } }, 60000);
  notify("notifications/initialized", {});
  for (const q of queries) {
    const msg = await request("tools/call", { name: q.tool, arguments: q.args });
    const text = msg.result?.content?.[0]?.text ?? "";
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500), isError: msg.result?.isError }; }
    results[q.id] = { tool: q.tool, args: q.args, result: data };
    console.log(`${q.id}: status=${data.status} total=${data.total_count ?? ""} count=${data.count ?? ""}`);
  }
} finally {
  child.kill();
}
await writeFile(new URL("./mcp-results.json", import.meta.url), JSON.stringify(results, null, 2));
console.log(`wrote ${Object.keys(results).length} query results`);
