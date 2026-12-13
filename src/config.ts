import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_VERSION = "1.2.1";

export const TARGET_MEMBER_PLAN_CODE = "87226TX0060015-06";
export const TARGET_HIOS_PLAN_ID = "87226TX0060015";
export const TARGET_YEAR = 2027;
export const TARGET_STATE = "TX";

export const DEFAULT_INDEX_URL =
  "https://api.centene.com/ambetter/reference/cms-data-index.json";

/** Default raw-file cache size limit: 2 GiB (AMBETTER_MAX_CACHE_BYTES=0 disables it). */
export const DEFAULT_MAX_CACHE_BYTES = 2 * 1024 * 1024 * 1024;

/** Default geographic freshness window: 7 days. */
export const DEFAULT_FRESHNESS_DAYS = 7;

/**
 * Resolve the project root from this module's own location (never from
 * process.cwd(), which is wherever the MCP host happened to launch us).
 * Walks up from the module directory looking for our package.json.
 */
export function findProjectRoot(startDir: string = path.dirname(fileURLToPath(import.meta.url))): string {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 10; i++) {
    const pkgPath = path.join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: string };
        if (pkg.name === "ambetter-provider-mcp") return dir;
      } catch {
        // Keep walking; a malformed package.json is not our anchor.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    `Could not locate the ambetter-provider-mcp project root from ${startDir}; ` +
      "project-local data storage requires running from the project checkout",
  );
}

export interface DataDirs {
  projectRoot: string;
  dataDir: string;
  cacheDir: string;
  databasesDir: string;
  metadataDir: string;
  geocodingDir: string;
  geoActiveDbPath: string;
  geoBuildingDbPath: string;
  geoPreviousDbPath: string;
  indexDbPath: string;
}

/** Mandatory project-local storage layout (no external data-dir override). */
export function dataDirsForProjectRoot(projectRoot: string): DataDirs {
  const dataDir = path.join(projectRoot, "data");
  const cacheDir = path.join(dataDir, "cache");
  const databasesDir = path.join(dataDir, "databases");
  return {
    projectRoot,
    dataDir,
    cacheDir,
    databasesDir,
    metadataDir: path.join(dataDir, "metadata"),
    geocodingDir: path.join(dataDir, "geocoding"),
    geoActiveDbPath: path.join(databasesDir, "active.db"),
    geoBuildingDbPath: path.join(databasesDir, "building.db"),
    geoPreviousDbPath: path.join(databasesDir, "previous.db"),
    indexDbPath: path.join(cacheDir, "index", "providers.sqlite"),
  };
}

export interface AmbetterConfig extends DataDirs {
  indexUrl: string;
  /** How long the small official index/manifest is reused. */
  indexTtlSeconds: number;
  /** How long downloaded provider/facility/plan data files are reused. */
  dataTtlSeconds: number;
  maxConcurrentDownloads: number;
  /** Idle timeout for streaming downloads / total timeout for small fetches. */
  requestTimeoutMs: number;
  /** Maximum total bytes retained in the raw-file cache (undefined = unlimited). */
  maxCacheBytes?: number;
  /** Geographic database freshness window in days (default 7). */
  freshnessDays: number;
  /** Shards per parallel ingestion job (default 5; job count = ceil(shards / shardsPerJob)). */
  shardsPerJob: number;
}

function parsePositiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid configuration: ${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AmbetterConfig {
  const indexUrl = env.AMBETTER_INDEX_URL?.trim() || DEFAULT_INDEX_URL;
  let parsed: URL;
  try {
    parsed = new URL(indexUrl);
  } catch {
    throw new Error(`Invalid configuration: AMBETTER_INDEX_URL is not a valid URL: ${indexUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Invalid configuration: AMBETTER_INDEX_URL must use https, got ${parsed.protocol}`);
  }
  // Project-local storage is mandatory: AMBETTER_CACHE_DIR /
  // AMBETTER_INDEX_DB_PATH are intentionally NOT honored.
  const dirs = dataDirsForProjectRoot(findProjectRoot());

  const config: AmbetterConfig = {
    ...dirs,
    indexUrl,
    indexTtlSeconds: parsePositiveInt(env, "AMBETTER_INDEX_TTL_SECONDS", 3 * 60 * 60),
    dataTtlSeconds: parsePositiveInt(env, "AMBETTER_DATA_TTL_SECONDS", 24 * 60 * 60),
    // Global HTTP download semaphore (shared by all ingestion jobs).
    // Distinct from the job count: jobs = ceil(shards / shardsPerJob) and all
    // run concurrently, but at most this many network transfers are active
    // at once. Benchmark-supported balance point (see README).
    maxConcurrentDownloads: parsePositiveInt(env, "AMBETTER_MAX_CONCURRENT_DOWNLOADS", 4),
    requestTimeoutMs: parsePositiveInt(env, "AMBETTER_REQUEST_TIMEOUT_MS", 60_000),
    freshnessDays: parsePositiveInt(env, "AMBETTER_FRESHNESS_DAYS", DEFAULT_FRESHNESS_DAYS),
    shardsPerJob: parsePositiveInt(env, "AMBETTER_SHARDS_PER_JOB", 5),
  };
  const maxCacheRaw = env.AMBETTER_MAX_CACHE_BYTES?.trim();
  if (maxCacheRaw === "0") {
    // Explicitly unlimited.
  } else if (maxCacheRaw) {
    config.maxCacheBytes = parsePositiveInt(env, "AMBETTER_MAX_CACHE_BYTES", DEFAULT_MAX_CACHE_BYTES);
  } else {
    config.maxCacheBytes = DEFAULT_MAX_CACHE_BYTES;
  }
  return config;
}
