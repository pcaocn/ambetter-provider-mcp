/**
 * Shard selection for searches.
 *
 * The official index provides NO reliable partition metadata (no state,
 * plan, or geography mapping per shard -- verified against the live
 * index). Selecting shards by filename geography would be guessing.
 * Therefore the narrowest *honest* selection is:
 * - every shard in the requested category (complete search), or
 * - the first N shards when the caller explicitly caps the scan with
 *   max_shards_to_check (a clearly-labeled partial search).
 * Files are checked sequentially in manifest order; downloaded shards are
 * reused from the temporary TTL cache on later searches.
 */
import type { Manifest } from "./manifest.js";
import type { ProviderKind } from "../types/ambetter.js";

export interface ShardSelection {
  kind: ProviderKind;
  /** All candidate shard URLs in this category, in manifest order. */
  candidates: string[];
  /** Shards selected for this search (candidates, possibly capped). */
  selected: string[];
  capped: boolean;
}

export function selectShards(
  manifest: Manifest,
  kind: ProviderKind,
  maxShardsToCheck?: number | null,
): ShardSelection {
  const candidates = kind === "individual" ? manifest.individualUrls : manifest.facilityShardUrls;
  if (maxShardsToCheck === undefined || maxShardsToCheck === null) {
    return { kind, candidates, selected: [...candidates], capped: false };
  }
  return {
    kind,
    candidates,
    selected: candidates.slice(0, maxShardsToCheck),
    capped: maxShardsToCheck < candidates.length,
  };
}
