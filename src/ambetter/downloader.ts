/**
 * Streaming downloader with TTL cache reuse, conditional requests,
 * duplicate-download protection, bounded concurrency, and atomic writes
 * (`.part` file renamed into place only after a complete download).
 * A failed download never leaves a valid-looking cache entry behind.
 */
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import { PACKAGE_VERSION } from "../config.js";
import type { CacheEntry, FileCache } from "./cache.js";
import type { CacheSource } from "../types/ambetter.js";

export interface EnsureResult {
  entry: CacheEntry;
  source: CacheSource;
  bytesDownloaded: number;
}

export interface DownloaderOptions {
  requestTimeoutMs: number;
  maxConcurrentDownloads: number;
  maxCacheBytes?: number;
  logger?: (message: string) => void;
  fetchFn?: typeof fetch;
}

export class HttpError extends Error {
  readonly category = "http" as const;
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export class NetworkError extends Error {
  readonly category = "network" as const;
  constructor(message: string) {
    super(message);
    this.name = "NetworkError";
  }
}

export class Downloader {
  private readonly cache: FileCache;
  private readonly opts: Required<Omit<DownloaderOptions, "maxCacheBytes" | "logger">> &
    Pick<DownloaderOptions, "maxCacheBytes" | "logger">;
  private inflight = new Map<string, Promise<EnsureResult>>();
  /** Global download slots: at most maxConcurrentDownloads network fetches
   * run at once, no matter how many ingestion jobs are active. Cache hits
   * never consume a slot. */
  private activeDownloads = 0;
  private downloadWaiters: Array<() => void> = [];
  // Instrumentation (cumulative over this Downloader's lifetime).
  private maxActiveDownloads = 0;
  private totalDownloadQueueWaitMs = 0;
  private totalNetworkMs = 0;
  private totalBytesDownloaded = 0;
  /** Peak active downloads since the last resetBuildPeaks() (per-build gauge). */
  private buildMaxActiveDownloads = 0;

  constructor(cache: FileCache, opts: DownloaderOptions) {
    this.cache = cache;
    this.opts = {
      requestTimeoutMs: opts.requestTimeoutMs,
      maxConcurrentDownloads: opts.maxConcurrentDownloads,
      maxCacheBytes: opts.maxCacheBytes,
      logger: opts.logger,
      fetchFn: opts.fetchFn ?? globalThis.fetch,
    };
  }

  inflightPaths(): Set<string> {
    const paths = new Set<string>();
    for (const url of this.inflight.keys()) paths.add(path.resolve(this.cache.filePathForUrl(url)));
    return paths;
  }

  private log(message: string): void {
    this.opts.logger?.(message);
  }

  /** Cumulative download instrumentation snapshot. Queue wait at the global
   * semaphore is measured separately from actual network transfer time. */
  getStats(): {
    activeDownloads: number;
    maxActiveDownloads: number;
    buildMaxActiveDownloads: number;
    totalQueueWaitMs: number;
    totalNetworkMs: number;
    totalBytesDownloaded: number;
    queuedWaiters: number;
  } {
    return {
      activeDownloads: this.activeDownloads,
      maxActiveDownloads: this.maxActiveDownloads,
      buildMaxActiveDownloads: this.buildMaxActiveDownloads,
      totalQueueWaitMs: this.totalDownloadQueueWaitMs,
      totalNetworkMs: this.totalNetworkMs,
      totalBytesDownloaded: this.totalBytesDownloaded,
      queuedWaiters: this.downloadWaiters.length,
    };
  }

  /** Reset the per-build peak gauge (lifetime totals are untouched). */
  resetBuildPeaks(): void {
    this.buildMaxActiveDownloads = this.activeDownloads;
  }

  private async acquireDownloadSlot(): Promise<number> {
    const waitedFrom = Date.now();
    if (this.activeDownloads < this.opts.maxConcurrentDownloads) {
      this.activeDownloads++;
      this.maxActiveDownloads = Math.max(this.maxActiveDownloads, this.activeDownloads);
      this.buildMaxActiveDownloads = Math.max(this.buildMaxActiveDownloads, this.activeDownloads);
      return 0;
    }
    // Slot transfers directly to the woken waiter (count unchanged).
    await new Promise<void>((resolve) => this.downloadWaiters.push(resolve));
    return Date.now() - waitedFrom;
  }

  private releaseDownloadSlot(): void {
    const next = this.downloadWaiters.shift();
    if (next) next();
    else this.activeDownloads = Math.max(0, this.activeDownloads - 1);
  }

  /**
   * Return the cached file for `url`, downloading only when missing/expired
   * (or forced). Concurrent calls for the same URL share one download.
   * `source` reports hit/miss/revalidated; `bytesDownloaded` is 0 on hits.
   */
  async ensure(
    url: string,
    opts: { ttlSeconds: number; force?: boolean } = { ttlSeconds: 24 * 60 * 60 },
  ): Promise<EnsureResult> {
    const existing = this.inflight.get(url);
    if (existing) return existing;
    const promise = this.ensureInner(url, opts).finally(() => {
      this.inflight.delete(url);
    });
    this.inflight.set(url, promise);
    return promise;
  }

  /** HEAD request for incremental-refresh change detection. Never throws
   * on HTTP status; network failures return empty signals. */
  async head(url: string): Promise<{ etag: string | null; lastModified: string | null; contentLength: number | null }> {
    try {
      const resp = await this.opts.fetchFn(url, {
        method: "HEAD",
        headers: { "user-agent": "ambetter-provider-mcp/1.0.0 (local directory cache)" },
        signal: AbortSignal.timeout(this.opts.requestTimeoutMs),
      });
      const cl = resp.headers.get("content-length");
      return {
        etag: resp.headers.get("etag"),
        lastModified: resp.headers.get("last-modified"),
        contentLength: cl ? Number(cl) : null,
      };
    } catch {
      return { etag: null, lastModified: null, contentLength: null };
    }
  }

  /** Download many URLs with bounded concurrency; settles per URL. */
  async ensureManySettled(
    urls: string[],
    opts: { ttlSeconds: number; force?: boolean },
  ): Promise<Array<{ url: string; result?: EnsureResult; error?: string }>> {
    const out: Array<{ url: string; result?: EnsureResult; error?: string }> = new Array(urls.length);
    let next = 0;
    const workers = Array.from(
      { length: Math.max(1, Math.min(this.opts.maxConcurrentDownloads, urls.length || 1)) },
      async () => {
        while (next < urls.length) {
          const index = next++;
          const url = urls[index] as string;
          try {
            out[index] = { url, result: await this.ensure(url, opts) };
          } catch (err) {
            out[index] = { url, error: err instanceof Error ? err.message : String(err) };
          }
        }
      },
    );
    await Promise.all(workers);
    return out;
  }

  /** Download many URLs with bounded concurrency; throws the first error. */
  async downloadMany(
    urls: string[],
    opts: { ttlSeconds: number; force?: boolean },
  ): Promise<EnsureResult[]> {
    const settled = await this.ensureManySettled(urls, opts);
    const results: EnsureResult[] = [];
    for (const s of settled) {
      if (s.error) throw new Error(s.error);
      results.push(s.result as EnsureResult);
    }
    return results;
  }

  private async ensureInner(
    url: string,
    opts: { ttlSeconds: number; force?: boolean },
  ): Promise<EnsureResult> {
    const now = Date.now();
    if (!opts.force) {
      const fresh = await this.cache.getFreshEntry(url, now);
      if (fresh) {
        await this.cache.touch(fresh, { now }).catch(() => undefined);
        this.log(`cache hit ${url} (${fresh.sizeBytes} bytes)`);
        return { entry: fresh, source: "hit", bytesDownloaded: 0 };
      }
    }
    const stale = opts.force ? null : await this.cache.readEntry(url);
    const headers: Record<string, string> = { "user-agent": `ambetter-provider-mcp/${PACKAGE_VERSION} (local directory cache)` };
    if (stale?.etag) headers["if-none-match"] = stale.etag;
    if (stale?.lastModified) headers["if-modified-since"] = stale.lastModified;

    const queueWaitMs = await this.acquireDownloadSlot();
    this.totalDownloadQueueWaitMs += queueWaitMs;
    const started = Date.now(); // network transfer starts once the slot is held
    let fetched: Awaited<ReturnType<Downloader["beginFetch"]>>;
    try {
      fetched = await this.beginFetch(url, headers);
    } catch (err) {
      this.totalNetworkMs += Date.now() - started;
      this.releaseDownloadSlot();
      throw err;
    }
    const { response, controller, resetTimer, clearTimer } = fetched;
    try {
      if (response.status === 304 && stale) {
        clearTimer();
        const touched = await this.cache.touch(stale, { ttlSeconds: opts.ttlSeconds, now: Date.now() });
        this.log(`cache revalidated ${url} (304)`);
        return { entry: touched, source: "revalidated", bytesDownloaded: 0 };
      }
      if (!response.ok) {
        throw new HttpError(`GET ${url} failed with HTTP ${response.status}`, response.status);
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("text/html")) {
        throw new HttpError(`GET ${url} returned HTML instead of JSON (content-type: ${contentType})`, response.status);
      }
      if (!response.body) {
        throw new NetworkError(`GET ${url} returned no response body`);
      }
      const finalPath = this.cache.filePathForUrl(url);
      const partPath = `${finalPath}.part-${process.pid}-${randomUUID()}`;
      const sha = createHash("sha256");
      let size = 0;
      const handle = await fs.open(partPath, "w");
      try {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          resetTimer();
          sha.update(value);
          size += value.byteLength;
          await handle.write(Buffer.from(value));
        }
      } catch (err) {
        this.totalBytesDownloaded += size; // partial bytes were transferred
        await handle.close().catch(() => undefined);
        await fs.unlink(partPath).catch(() => undefined);
        throw this.asNetworkError(url, err);
      }
      await handle.close();
      clearTimer();
      await fs.rename(partPath, finalPath);
      const downloadedAt = new Date().toISOString();
      const entry: CacheEntry = {
        url,
        filePath: finalPath,
        downloadedAt,
        expiresAt: new Date(Date.now() + opts.ttlSeconds * 1000).toISOString(),
        lastAccessAt: downloadedAt,
        sizeBytes: size,
        etag: response.headers.get("etag"),
        lastModified: response.headers.get("last-modified"),
        checksumSha256: sha.digest("hex"),
      };
      await this.cache.writeEntry(entry);
      this.log(
        `downloaded ${url} -> ${size} bytes in ${Date.now() - started}ms cache=miss`,
      );
      if (this.opts.maxCacheBytes) {
        await this.cache
          .cleanup({
            maxBytes: this.opts.maxCacheBytes,
            busyPaths: this.inflightPaths(),
            protectPaths: new Set([path.resolve(finalPath)]),
          })
          .catch(() => undefined);
      }
      this.totalBytesDownloaded += size;
      return { entry, source: "miss", bytesDownloaded: size };
    } finally {
      this.totalNetworkMs += Date.now() - started;
      clearTimer();
      controller.abort();
      this.releaseDownloadSlot();
    }
  }

  private asNetworkError(url: string, err: unknown): Error {
    if (err instanceof HttpError || err instanceof NetworkError) return err;
    const name = err instanceof Error ? err.name : "";
    if (name === "AbortError" || name === "TimeoutError") {
      return new NetworkError(
        `GET ${url} timed out after ${this.opts.requestTimeoutMs}ms without progress`,
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    return new NetworkError(`GET ${url} failed: ${message}`);
  }

  private async beginFetch(
    url: string,
    headers: Record<string, string>,
  ): Promise<{
    response: Response;
    controller: AbortController;
    resetTimer: () => void;
    clearTimer: () => void;
  }> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resetTimer = (): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), this.opts.requestTimeoutMs);
    };
    const clearTimer = (): void => {
      if (timer) clearTimeout(timer);
      timer = undefined;
    };
    resetTimer();
    try {
      const response = await this.opts.fetchFn(url, { headers, signal: controller.signal });
      return { response, controller, resetTimer, clearTimer };
    } catch (err) {
      clearTimer();
      throw this.asNetworkError(url, err);
    }
  }
}
