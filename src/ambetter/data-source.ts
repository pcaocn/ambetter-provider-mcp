/**
 * Composition root for the data-access layer. Independent of MCP tool
 * handlers so it can later be reused by a CLI or a small UI.
 *
 * Hybrid access: the official index (small, short-TTL cached) discovers
 * files; only selected files are streamed into the temporary TTL cache;
 * nothing is downloaded at construction/startup and there is no permanent
 * local mirror of the dataset.
 */
import type { AmbetterConfig } from "../config.js";
import { FileCache } from "./cache.js";
import { Downloader, type EnsureResult } from "./downloader.js";
import { ProviderIndex } from "./index-db.js";
import { IndexClient, type ManifestResult } from "./index-client.js";

export interface DataSourceOptions {
  fetchFn?: typeof fetch;
  logger?: (message: string) => void;
}

export class AmbetterDataSource {
  readonly config: AmbetterConfig;
  readonly cache: FileCache;
  readonly downloader: Downloader;
  readonly indexClient: IndexClient;
  /** SQLite normalized index (second-level parsed-data cache). */
  readonly providerIndex: ProviderIndex;
  private activeOps = 0;

  constructor(config: AmbetterConfig, opts: DataSourceOptions = {}) {
    this.config = config;
    this.cache = new FileCache(config.cacheDir);
    const logger = opts.logger ?? ((m: string) => console.error(`[ambetter-mcp] ${m}`));
    this.downloader = new Downloader(this.cache, {
      requestTimeoutMs: config.requestTimeoutMs,
      maxConcurrentDownloads: config.maxConcurrentDownloads,
      maxCacheBytes: config.maxCacheBytes,
      logger,
      fetchFn: opts.fetchFn ?? globalThis.fetch,
    });
    this.indexClient = new IndexClient(config, this.downloader);
    this.providerIndex = new ProviderIndex(config.indexDbPath, logger);
  }

  /** Prepare cache directories, open the SQLite index, sweep stale partials. No network. */
  async init(): Promise<void> {
    await this.cache.init();
    await this.providerIndex.open();
  }

  close(): void {
    this.providerIndex.close();
  }

  /** Track in-flight search operations so cleanup never prunes under them. */
  beginOperation(): void {
    this.activeOps++;
  }

  endOperation(): void {
    this.activeOps = Math.max(0, this.activeOps - 1);
  }

  get operationsActive(): number {
    return this.activeOps;
  }

  async getManifest(opts: { force?: boolean } = {}): Promise<ManifestResult> {
    return this.indexClient.getManifest(opts);
  }

  /** Ensure a data file (provider/facility shard, plans.json, ...) is cached. */
  async ensureDataFile(url: string, opts: { force?: boolean } = {}): Promise<EnsureResult> {
    return this.downloader.ensure(url, {
      ttlSeconds: this.config.dataTtlSeconds,
      force: opts.force,
    });
  }

  async cleanupCache(): Promise<void> {
    await this.cache.cleanup({
      maxBytes: this.config.maxCacheBytes,
      busyPaths: this.downloader.inflightPaths(),
    });
    // Prune SQLite rows for shards evicted/expired from the raw cache.
    // Never while a search operation is active: another in-flight search
    // may be querying those rows right now.
    if (this.providerIndex.enabled && this.activeOps === 0) {
      try {
        const valid = new Set((await this.cache.listEntries()).map((e) => e.url));
        this.providerIndex.prune(valid);
      } catch {
        // Index pruning is best-effort; stale rows are replaced on rebuild.
      }
    }
  }
}
