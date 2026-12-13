import os from "node:os";
import path from "node:path";

export const PACKAGE_VERSION = "1.0.0";

export const TARGET_MEMBER_PLAN_CODE = "87226TX0060015-06";
export const TARGET_HIOS_PLAN_ID = "87226TX0060015";
export const TARGET_YEAR = 2027;
export const TARGET_STATE = "TX";

export const DEFAULT_INDEX_URL =
  "https://apitest.centene.com/ambetter/reference/cms-data-index.json";

/** Default raw-file cache size limit: 2 GiB (AMBETTER_MAX_CACHE_BYTES=0 disables it). */
export const DEFAULT_MAX_CACHE_BYTES = 2 * 1024 * 1024 * 1024;

export interface AmbetterConfig {
  indexUrl: string;
  /** Root of the temporary download cache (default: <os.tmpdir()>/ambetter-mcp). */
  cacheDir: string;
  /** SQLite normalized-index database path (default: <cacheDir>/index/providers.sqlite). */
  indexDbPath: string;
  /** How long the small official index/manifest is reused. */
  indexTtlSeconds: number;
  /** How long downloaded provider/facility/plan data files are reused. */
  dataTtlSeconds: number;
  maxConcurrentDownloads: number;
  /** Idle timeout for streaming downloads / total timeout for small fetches. */
  requestTimeoutMs: number;
  /** Maximum total bytes retained in the raw-file cache (undefined = unlimited). */
  maxCacheBytes?: number;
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
  const cacheDir = env.AMBETTER_CACHE_DIR?.trim()
    ? path.resolve(env.AMBETTER_CACHE_DIR)
    : path.join(os.tmpdir(), "ambetter-mcp");

  const indexDbPath = env.AMBETTER_INDEX_DB_PATH?.trim()
    ? path.resolve(env.AMBETTER_INDEX_DB_PATH)
    : path.join(cacheDir, "index", "providers.sqlite");

  const config: AmbetterConfig = {
    indexUrl,
    cacheDir,
    indexDbPath,
    indexTtlSeconds: parsePositiveInt(env, "AMBETTER_INDEX_TTL_SECONDS", 3 * 60 * 60),
    dataTtlSeconds: parsePositiveInt(env, "AMBETTER_DATA_TTL_SECONDS", 24 * 60 * 60),
    maxConcurrentDownloads: parsePositiveInt(env, "AMBETTER_MAX_CONCURRENT_DOWNLOADS", 2),
    requestTimeoutMs: parsePositiveInt(env, "AMBETTER_REQUEST_TIMEOUT_MS", 60_000),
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
