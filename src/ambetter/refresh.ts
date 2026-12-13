/**
 * refresh_data: refreshes the small official index and explicitly selected
 * small metadata files. It deliberately does NOT download every
 * provider/facility shard: "all" means the index plus selected small
 * files, not a bulk mirror. Provider/facility shards are downloaded only
 * when the caller explicitly caps an selection with max_shards_per_kind
 * (those shards then serve subsequent searches from the TTL cache).
 */
import type { AmbetterDataSource } from "./data-source.js";
import { selectShards } from "./file-selector.js";
import type { FileAccess, FileError } from "../types/ambetter.js";

export interface RefreshParams {
  category?: "providers" | "facilities" | "plans" | "formulary" | "all";
  state?: string | null;
  force?: boolean;
  maxShardsPerKind?: number | null;
}

export async function refreshData(
  ds: AmbetterDataSource,
  params: RefreshParams = {},
): Promise<Record<string, unknown>> {
  const category = params.category ?? "all";
  const force = params.force ?? false;
  const startedAt = new Date().toISOString();
  const notes: string[] = [];
  const errors: FileError[] = [];
  const filesDownloaded: FileAccess[] = [];
  let cacheHits = 0;
  let bytesDownloaded = 0;

  const idx = await ds.getManifest({ force });
  const { manifest } = idx;
  if (idx.isFallback) {
    notes.push(`Index fetched from production-host fallback ${idx.indexUrlUsed} (configured host unavailable).`);
  }

  const collect = async (urls: string[]): Promise<void> => {
    for (const url of urls) {
      try {
        const res = await ds.ensureDataFile(url, { force });
        filesDownloaded.push({
          url,
          cache: res.source,
          bytesDownloaded: res.bytesDownloaded,
          downloadedAt: res.entry.downloadedAt,
          sizeBytes: res.entry.sizeBytes,
        });
        if (res.source !== "miss") cacheHits++;
        bytesDownloaded += res.bytesDownloaded;
      } catch (err) {
        errors.push({ url, error: err instanceof Error ? err.message : String(err) });
      }
    }
  };

  if (category === "plans" || category === "all") {
    await collect(manifest.planUrls);
  }
  if (category === "formulary") {
    notes.push(
      `Formulary selection is metadata-only in this server: ${manifest.formularyUrls.length} formulary file(s) discovered; none downloaded (no formulary tool is exposed).`,
    );
  }

  const wantsProviders = category === "providers" || category === "all";
  const wantsFacilities = category === "facilities" || category === "all";
  const cap = params.maxShardsPerKind ?? null;
  if (cap !== null && cap > 0) {
    if (wantsProviders) {
      notes.push(`Downloading first ${cap} individual shard(s) because max_shards_per_kind was set explicitly.`);
      await collect(selectShards(manifest, "individual", cap).selected);
    }
    if (wantsFacilities) {
      notes.push(`Downloading first ${cap} facility shard(s) because max_shards_per_kind was set explicitly.`);
      await collect(selectShards(manifest, "facility", cap).selected);
    }
  } else if (wantsProviders || wantsFacilities) {
    notes.push(
      "Provider/facility shards were NOT downloaded: the official index carries no state/plan/geography " +
        "partition metadata, so no narrow shard selection can be justified for a bulk refresh. " +
        "Searches download selected shards on demand (exhaustively by default, or capped via " +
        "max_shards_to_check) and reuse them from the temporary cache.",
    );
  }
  if (params.state) {
    notes.push(
      `state=${params.state} cannot narrow shard selection: the index does not document per-shard geography. ` +
        "State filtering is applied to record contents during search instead.",
    );
  }

  await ds.cleanupCache().catch(() => undefined);

  return {
    status: errors.length > 0 && filesDownloaded.length === 0 && category !== "formulary" ? "partial" : "ok",
    index_url: idx.indexUrlUsed,
    index_retrieved_at: idx.retrievedAt,
    index_from_cache: idx.fromCache,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    files_discovered: {
      individual: manifest.individualUrls.length,
      facility: manifest.facilityShardUrls.length,
      plans: manifest.planUrls.length,
      formulary: manifest.formularyUrls.length,
    },
    files_downloaded: filesDownloaded,
    cache_hits: cacheHits,
    bytes_downloaded: bytesDownloaded,
    errors,
    notes,
    cache_dir: ds.config.cacheDir,
  };
}
