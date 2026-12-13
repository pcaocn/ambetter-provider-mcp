/**
 * Fetches and parses the official Ambetter/Centene index (the manifest).
 * The index itself is small and is cached for a short TTL; it is the
 * discovery mechanism for every data file -- no shard URL is hardcoded.
 */
import { readFile } from "node:fs/promises";

import type { AmbetterConfig } from "../config.js";
import type { Downloader } from "./downloader.js";
import { fallbackIndexUrls, parseManifest, type Manifest } from "./manifest.js";

export interface ManifestResult {
  manifest: Manifest;
  /** URL actually used (may be the production-host fallback). */
  indexUrlUsed: string;
  isFallback: boolean;
  /** ISO timestamp of the index file download (or revalidation). */
  retrievedAt: string;
  fromCache: boolean;
}

export class IndexClient {
  private readonly config: AmbetterConfig;
  private readonly downloader: Downloader;

  constructor(config: AmbetterConfig, downloader: Downloader) {
    this.config = config;
    this.downloader = downloader;
  }

  async getManifest(opts: { force?: boolean } = {}): Promise<ManifestResult> {
    const candidates = fallbackIndexUrls(this.config.indexUrl);
    const errors: string[] = [];
    for (const [i, url] of candidates.entries()) {
      try {
        const res = await this.downloader.ensure(url, {
          ttlSeconds: this.config.indexTtlSeconds,
          force: opts.force,
        });
        const text = await readFile(res.entry.filePath, "utf8");
        let data: unknown;
        try {
          data = JSON.parse(text) as unknown;
        } catch (err) {
          throw new Error(`index at ${url} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
        }
        const manifest = parseManifest(data, url);
        return {
          manifest,
          indexUrlUsed: url,
          isFallback: i > 0,
          retrievedAt: res.entry.downloadedAt,
          fromCache: res.source !== "miss",
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push(`${url}: ${message}`);
      }
    }
    throw new Error(
      `Could not fetch the Ambetter index from any candidate URL: ${errors.join("; ")}`,
    );
  }
}
