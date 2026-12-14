# ambetter-provider-mcp

An MCP server for [Kilo Code](https://kilo.ai) that lets an AI agent search
Ambetter's official provider directory — the same machine-readable data
Centene publishes — without you scraping websites or downloading bulk
datasets by hand.

## What it does

Ask the agent things like:

- *"Find neurologists in San Antonio who take my Ambetter plan"*
- *"Is Dr. Wendy Chao (NPI 1417164153) in the Streamlined VALUE Silver plan?"*
- *"List dental clinics in Texas on this plan"*
- *"Export those providers to a spreadsheet"*

Behind the scenes it provides six tools:

| Tool | What it does |
|---|---|
| `ensure_geographic_coverage` | Build/refresh a persistent local database for a location (e.g. "Allen, TX", 20 miles) from Ambetter's official files |
| `search_providers` | Find individual providers by name, specialty, city/ZIP/state, distance, NPI, or plan — location searches use the local database |
| `get_provider` | Full details for one provider by NPI — addresses, phone, specialties, plans |
| `search_facilities` | Find hospitals, clinics, dental offices, and other facilities |
| `get_plan_info` | Look up an Ambetter plan by its plan ID (e.g. the Texas Streamlined VALUE Silver) |
| `refresh_data` | Refresh the official data index, plan catalog, or a location's local database |
| `export_providers` | Export search results to CSV or Excel |

A few things to know:

- It downloads only the data files needed for your question, caches them
  temporarily on your machine, and cleans them up automatically. Nothing is
  downloaded when the server starts.
- Every search says whether it checked **everything** (`complete`) or only
  part of the directory (`partial`, e.g. when you cap how much to check for a
  quick answer) — partial results are never presented as complete.
- A provider appearing in Ambetter's directory file is a strong signal, but
  always confirm participation in your exact plan variant with Ambetter or
  the provider's office before relying on it.

Default target plan: Ambetter from Superior HealthPlan (Texas),
**Streamlined VALUE Silver** (`87226TX0060015`, member code
`87226TX0060015-06`), coverage year 2027. Other plans work too — just ask.

## Requirements

- [Node.js](https://nodejs.org) **26.15.0 or newer** (latest stable LTS;
  required: the SQLite databases use Node's built-in `node:sqlite`)

Using [nvm](https://github.com/nvm-sh/nvm)? Run `nvm use` in the repo —
`.nvmrc` pins 26.15.0. Note the Node your terminal uses may differ from the
one Kilo Code launches (GUI apps often get a shorter PATH): if searches fail
with a version error, point Kilo's `command` at an absolute Node path
(`which -a node` lists candidates). You can verify what the server actually
runs by calling `refresh_data` — the response includes the live
`runtime.node` and `runtime.sqlite` versions.
- Git

## Install

```bash
git clone https://github.com/pcaocn/ambetter-provider-mcp.git
cd ambetter-provider-mcp
npm install
npm run build
```

## Connect it to Kilo Code

Add the server to your **global** Kilo config
(`~/.config/kilo/kilo.jsonc`) so it's available in every project:

```jsonc
{
  "mcp": {
    "ambetter-provider": {
      "type": "local",
      "command": [
        "node",
        "/absolute/path/to/ambetter-provider-mcp/dist/index.js"
      ],
      "timeout": 3600000
    }
  }
}
```

Replace `/absolute/path/to/ambetter-provider-mcp` with where you cloned the
repo. Then restart Kilo Code (or start a new session) — the
`ambetter-provider_*` tools will appear automatically.

Prefer it in just one project? Put the same snippet in a `kilo.json` file in
that project's root instead.

The long timeout is intentional: the first comprehensive search may need to
download several large directory files, which takes a while. Later searches
reuse the cache and are fast.

## Optional configuration

Cache location and download behavior can be tuned with environment variables
in the MCP `command` environment, but defaults are fine for most users:

| Variable | Default | Meaning |
|---|---|---|
| `AMBETTER_DATA_TTL_SECONDS` | `86400` | How long (seconds) cached downloads are reused |
| `AMBETTER_MAX_CACHE_BYTES` | `2147483648` (2 GiB) | Maximum total size of downloaded files kept; least-recently-used files are evicted beyond it (never files in use). Set `0` for no limit |
| `AMBETTER_FRESHNESS_DAYS` | `7` | How long (days) a built local area database is trusted before refresh |
| `AMBETTER_MAX_CONCURRENT_DOWNLOADS` | `4` | Global cap on simultaneous HTTP shard downloads across all jobs (jobs themselves = shards ÷ 5, all launched at once — downloads are the limited resource, and 4 measured as the best throughput/consideration balance) |
| `AMBETTER_SHARDS_PER_JOB` | `5` | Shards per parallel ingestion job (job count = ceil(shards ÷ this)) |

All data lives **inside this project** in a `data/` folder (download cache,
databases) — nothing is written to your home directory or temp folder, no
matter where Kilo launches the server from. To start over, delete `data/`.

### How location searches work

When you ask about a place ("cardiologists in Allen, TX"), the server:

1. Resolves the location and 20-mile radius (configurable) to candidate ZIP
   codes using a ZIP-centroid dataset (approximate — ZIP areas aren't exact
   boundaries, and results say so). A ZIP qualifies only if its centroid is
   within the radius + buffer **and** its city's center is within the radius
   itself — so a large neighboring city centered outside the radius (e.g.
   Dallas, ~24 miles from Allen) is not pulled in wholesale just because its
   edge ZIPs overlap.
2. Checks the persistent local SQLite database: if coverage is complete and
   under 7 days old, it answers instantly.
3. Otherwise it builds/expands coverage with parallel jobs of 5 shards each
   (the job count scales with the number of shards — 128 shards = 26 jobs run
   concurrently): jobs download and parse in parallel, one serialized writer
   commits each shard to SQLite, and each raw shard is deleted immediately
   after its transaction commits. Leased in-flight files may briefly push
   the download cache over its size limit; they're protected from eviction
   until processed. A failed build never touches the working database.
4. Later questions reuse the database until it ages out or you ask about a
   wider/new area, which expands coverage incrementally.

## Updating

```bash
git pull
npm install
npm run build
```

Then restart your Kilo session to pick up the new version.

## License

MIT
