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
| `ensure_geographic_coverage` | Build/refresh a persistent local database for a location (e.g. "Allen, TX", 30 miles) from Ambetter's official files |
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

- [Node.js](https://nodejs.org) 22.5 or newer (the built-in SQLite search
  index needs it; on Node 20 the server still runs but searches scan files
  directly and are slower)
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
| `AMBETTER_MAX_CONCURRENT_DOWNLOADS` | `2` | Parallel downloads while building |

All data lives **inside this project** in a `data/` folder (download cache,
databases) — nothing is written to your home directory or temp folder, no
matter where Kilo launches the server from. To start over, delete `data/`.

### How location searches work

When you ask about a place ("cardiologists in Allen, TX"), the server:

1. Resolves the location and 30-mile radius (configurable) to candidate ZIP
   codes using a ZIP-centroid dataset (approximate — ZIP areas aren't exact
   boundaries, and results say so).
2. Checks the persistent local SQLite database: if coverage is complete and
   under 7 days old, it answers instantly.
3. Otherwise it builds/expands coverage by downloading Ambetter's shards in
   small batches, keeping only records in the candidate ZIPs, then deleting
   each raw shard. A failed build never touches the working database.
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
