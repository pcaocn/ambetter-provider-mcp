/**
 * Temporary on-disk cache for downloaded Ambetter files.
 *
 * Layout under the configured cache dir (default <os.tmpdir()>/ambetter-mcp):
 *   downloads/<sha256(url)>.json   data files (written atomically by the downloader)
 *   metadata/<sha256(url)>.json    sidecar metadata per URL
 *
 * This is a short-lived optimization cache, never a permanent mirror of the
 * dataset. Entries expire by TTL; cleanup removes expired files, stale
 * `.part` files, and (when a size limit is configured) least-recently-used
 * files -- always skipping files currently leased/in use.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

export interface CacheEntry {
  url: string;
  filePath: string;
  downloadedAt: string;
  expiresAt: string;
  lastAccessAt: string;
  sizeBytes: number;
  etag: string | null;
  lastModified: string | null;
  checksumSha256: string | null;
  parseStatus?: string;
}

export interface CleanupOptions {
  maxBytes?: number;
  /** Resolved file paths that must never be evicted (in-flight downloads). */
  busyPaths?: ReadonlySet<string>;
  /** Paths to protect from size eviction (e.g. just-downloaded files). */
  protectPaths?: ReadonlySet<string>;
}

const PART_MAX_AGE_MS = 60 * 60 * 1000; // stale .part files older than 1h

export class FileCache {
  readonly rootDir: string;
  readonly downloadsDir: string;
  readonly metadataDir: string;
  private leases = new Map<string, number>();

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.downloadsDir = path.join(rootDir, "downloads");
    this.metadataDir = path.join(rootDir, "metadata");
  }

  urlHash(url: string): string {
    return createHash("sha256").update(url).digest("hex");
  }

  filePathForUrl(url: string): string {
    return path.join(this.downloadsDir, `${this.urlHash(url)}.json`);
  }

  private metadataPathForUrl(url: string): string {
    return path.join(this.metadataDir, `${this.urlHash(url)}.json`);
  }

  async init(): Promise<void> {
    await fs.mkdir(this.downloadsDir, { recursive: true });
    await fs.mkdir(this.metadataDir, { recursive: true });
    // Best-effort startup sweep of stale partial downloads.
    await this.cleanup({ }).catch(() => undefined);
  }

  async readEntry(url: string): Promise<CacheEntry | null> {
    try {
      const raw = await fs.readFile(this.metadataPathForUrl(url), "utf8");
      const entry = JSON.parse(raw) as CacheEntry;
      if (!entry || typeof entry.filePath !== "string") return null;
      const stat = await fs.stat(entry.filePath).catch(() => null);
      if (!stat || stat.size !== entry.sizeBytes) return null;
      return entry;
    } catch {
      return null;
    }
  }

  async getFreshEntry(url: string, now: number = Date.now()): Promise<CacheEntry | null> {
    const entry = await this.readEntry(url);
    if (!entry) return null;
    return Date.parse(entry.expiresAt) > now ? entry : null;
  }

  async writeEntry(entry: CacheEntry): Promise<void> {
    const tmp = `${this.metadataPathForUrl(entry.url)}.tmp-${process.pid}`;
    await fs.writeFile(tmp, JSON.stringify(entry), "utf8");
    await fs.rename(tmp, this.metadataPathForUrl(entry.url));
  }

  async touch(entry: CacheEntry, opts: { ttlSeconds?: number; now?: number } = {}): Promise<CacheEntry> {
    const now = opts.now ?? Date.now();
    entry.lastAccessAt = new Date(now).toISOString();
    if (opts.ttlSeconds !== undefined) {
      entry.expiresAt = new Date(now + opts.ttlSeconds * 1000).toISOString();
    }
    await this.writeEntry(entry);
    return entry;
  }

  async setParseStatus(url: string, status: string): Promise<void> {
    const entry = await this.readEntry(url);
    if (!entry) return;
    entry.parseStatus = status;
    await this.writeEntry(entry);
  }

  async deleteEntry(entry: CacheEntry): Promise<void> {
    await fs.unlink(entry.filePath).catch(() => undefined);
    await fs.unlink(this.metadataPathForUrl(entry.url)).catch(() => undefined);
  }

  async listEntries(): Promise<CacheEntry[]> {
    let names: string[] = [];
    try {
      names = await fs.readdir(this.metadataDir);
    } catch {
      return [];
    }
    const entries: CacheEntry[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        const entry = JSON.parse(await fs.readFile(path.join(this.metadataDir, name), "utf8")) as CacheEntry;
        if (entry && typeof entry.url === "string" && typeof entry.filePath === "string") {
          entries.push(entry);
        }
      } catch {
        // Skip corrupt metadata; the corresponding download is re-fetched.
      }
    }
    return entries;
  }

  isBusy(filePath: string, extraBusy?: ReadonlySet<string>): boolean {
    if ((this.leases.get(path.resolve(filePath)) ?? 0) > 0) return true;
    return extraBusy?.has(path.resolve(filePath)) ?? false;
  }

  /** Hold a lease preventing cleanup from deleting `filePath`. Returns release fn. */
  async acquireLease(filePath: string): Promise<() => void> {
    const key = path.resolve(filePath);
    this.leases.set(key, (this.leases.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.leases.get(key) ?? 1) - 1;
      if (next <= 0) this.leases.delete(key);
      else this.leases.set(key, next);
    };
  }

  async withLease<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const release = await this.acquireLease(filePath);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Remove expired entries, stale `.part` files, and -- when maxBytes is
   * set -- least-recently-used entries until the cache fits. Files in use
   * (leased or in busyPaths) are never removed.
   */
  async cleanup(opts: CleanupOptions = {}, now: number = Date.now()): Promise<void> {
    const entries = await this.listEntries();
    const alive: CacheEntry[] = [];
    for (const entry of entries) {
      const busy = this.isBusy(entry.filePath, opts.busyPaths);
      if (!busy && Date.parse(entry.expiresAt) <= now) {
        await this.deleteEntry(entry);
      } else {
        alive.push(entry);
      }
    }
    // Stale partial downloads (crash leftovers), never the in-flight ones.
    let names: string[] = [];
    try {
      names = await fs.readdir(this.downloadsDir);
    } catch {
      names = [];
    }
    for (const name of names) {
      if (!name.includes(".part")) continue;
      const full = path.join(this.downloadsDir, name);
      if (this.isBusy(full, opts.busyPaths)) continue;
      const stat = await fs.stat(full).catch(() => null);
      if (stat && now - stat.mtimeMs > PART_MAX_AGE_MS) {
        await fs.unlink(full).catch(() => undefined);
      }
    }
    if (opts.maxBytes !== undefined && opts.maxBytes > 0) {
      let total = alive.reduce((sum, e) => sum + e.sizeBytes, 0);
      const lru = [...alive].sort(
        (a, b) => Date.parse(a.lastAccessAt) - Date.parse(b.lastAccessAt),
      );
      for (const entry of lru) {
        if (total <= (opts.maxBytes as number)) break;
        if (this.isBusy(entry.filePath, opts.busyPaths)) continue;
        if (opts.protectPaths?.has(path.resolve(entry.filePath))) continue;
        await this.deleteEntry(entry);
        total -= entry.sizeBytes;
      }
    }
  }
}
