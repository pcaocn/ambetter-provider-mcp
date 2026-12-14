// Download ONLY the selected shards, extract original records of selected
// NPIs as ground truth, then delete the shard files.
import { promises as fs } from "node:fs";
import path from "node:path";
import { streamJsonArray } from "../../dist/ambetter/parser.js";

const selected = JSON.parse(await fs.readFile(new URL("./selected.json", import.meta.url), "utf8"));
const urls = selected.uniqueShardUrls;
const dir = new URL("./reference-shards/", import.meta.url);
await fs.mkdir(dir, { recursive: true });

// Collect wanted (npi|record_type) keys.
const wanted = new Map(); // key -> {npi, recordType}
const visit = (v) => {
  if (Array.isArray(v)) v.forEach(visit);
  else if (v && typeof v === "object") {
    if (typeof v.npi === "string" && typeof v.record_type === "string") {
      wanted.set(`${v.npi}|${v.record_type.toUpperCase()}`, { npi: v.npi, recordType: v.record_type.toUpperCase() });
    }
    Object.values(v).forEach(visit);
  }
};
visit(selected.selected);
console.log(`wanted records: ${wanted.size}, shards: ${urls.length}`);

const found = {};
let downloaded = 0;
async function processShard(url) {
  const file = path.join(dir.pathname, path.basename(url));
  const resp = await fetch(url, { headers: { "user-agent": "ambetter-provider-mcp/1.2.1 (local directory cache)" }, cache: "no-store" });
  if (!resp.ok) throw new Error(`GET ${url} -> ${resp.status}`);
  const ws = await fs.open(file, "w");
  const reader = resp.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await ws.write(Buffer.from(value));
    }
  } finally { await ws.close(); }
  downloaded++;
  const kind = url.includes("individual") ? "individual" : "facility";
  for await (const raw of streamJsonArray(file)) {
    if (!raw || typeof raw !== "object") continue;
    const npi = raw.npi;
    const rt = String(raw.type ?? "").toUpperCase();
    if (typeof npi === "string" && wanted.has(`${npi}|${rt}`)) {
      found[`${kind}:${npi}:${rt}`] = { shardUrl: url, record: raw };
    }
  }
  await fs.rm(file, { force: true }); // delete reference shard after extraction
  console.log(`done ${path.basename(url)} (downloaded so far: ${downloaded}/${urls.length})`);
}

let next = 0;
const workers = Array.from({ length: 4 }, async () => {
  while (next < urls.length) {
    const url = urls[next++];
    await processShard(url);
  }
});
await Promise.all(workers);

const missing = [...wanted.keys()].filter((k) => !Object.keys(found).some((fk) => fk.endsWith(k.replace("|", ":"))));
await fs.writeFile(new URL("./reference-records.json", import.meta.url), JSON.stringify({ extractedAt: new Date().toISOString(), wanted: [...wanted.keys()], missingKeys: missing, records: found }, null, 2));
console.log(`extracted: ${Object.keys(found).length} records; missing keys: ${JSON.stringify(missing)}`);
const left = await fs.readdir(dir);
console.log(`reference-shards dir after cleanup: ${left.length} files`);
