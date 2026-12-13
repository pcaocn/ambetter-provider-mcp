/**
 * Plan catalog lookup from the plan file(s) listed in the official index.
 * The plan catalog is small (one plans.json, hundreds of plans), so it is
 * downloaded through the same temporary TTL cache and stream-parsed.
 *
 * plans.json carries only network_tier per plan -- there is no network
 * id/name to join against. Provider-level linkage is via `plans[]` in
 * provider records (bare HIOS plan_id + years + tier).
 */
import type { AmbetterDataSource } from "./data-source.js";
import { normalizeHios } from "./manifest.js";
import { streamJsonArray } from "./parser.js";
import { TARGET_HIOS_PLAN_ID } from "../config.js";
import type { Completeness, FileAccess, FileError } from "../types/ambetter.js";

export interface GetPlanInfoParams {
  planId?: string | null;
  year?: number | null;
  forceDownload?: boolean;
}

export async function getPlanInfo(
  ds: AmbetterDataSource,
  params: GetPlanInfoParams = {},
): Promise<Record<string, unknown>> {
  const planId = params.planId ?? TARGET_HIOS_PLAN_ID;
  const hios = normalizeHios(planId);
  const idx = await ds.getManifest();
  const freshness = {
    indexUrl: idx.indexUrlUsed,
    indexRetrievedAt: idx.retrievedAt,
    indexFromCache: idx.fromCache,
    cacheDir: ds.config.cacheDir,
  };

  const planUrls = idx.manifest.planUrls;
  const filesChecked: FileAccess[] = [];
  const errors: FileError[] = [];
  let found: Record<string, unknown> | null = null;
  let foundSourceUrl: string | null = null;
  let foundDownloadedAt: string | null = null;
  let filesOk = 0;

  for (const url of planUrls) {
    let res;
    try {
      res = await ds.ensureDataFile(url, { force: params.forceDownload ?? false });
    } catch (err) {
      errors.push({ url, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    filesChecked.push({
      url,
      cache: res.source,
      bytesDownloaded: res.bytesDownloaded,
      downloadedAt: res.entry.downloadedAt,
      sizeBytes: res.entry.sizeBytes,
    });
    const release = await ds.cache.acquireLease(res.entry.filePath);
    try {
      for await (const item of streamJsonArray(res.entry.filePath)) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        const recPlanId = typeof rec.plan_id === "string" ? normalizeHios(rec.plan_id) : null;
        if (hios && recPlanId === hios && !found) {
          found = rec;
          foundSourceUrl = url;
          foundDownloadedAt = res.entry.downloadedAt;
        }
      }
      filesOk++;
      await ds.cache.setParseStatus(url, "ok").catch(() => undefined);
    } catch (err) {
      errors.push({ url, error: err instanceof Error ? err.message : String(err) });
      await ds.cache.setParseStatus(url, "error").catch(() => undefined);
    } finally {
      release();
    }
  }

  const completeness: Completeness =
    planUrls.length === 0
      ? {
          status: "unavailable",
          reason: "The official index lists no plan files.",
          shardsChecked: 0,
          shardsSelected: 0,
          shardsTotal: 0,
        }
      : filesOk === 0
        ? {
            status: "unavailable",
            reason: "No plan file could be retrieved and parsed (see errors).",
            shardsChecked: 0,
            shardsSelected: planUrls.length,
            shardsTotal: planUrls.length,
          }
        : errors.length > 0
          ? {
              status: "partial",
              reason: `${errors.length} of ${planUrls.length} plan file(s) failed (see errors); the plan may be listed in an unchecked file.`,
              shardsChecked: filesOk,
              shardsSelected: planUrls.length,
              shardsTotal: planUrls.length,
            }
          : {
              status: "complete",
              shardsChecked: filesOk,
              shardsSelected: planUrls.length,
              shardsTotal: planUrls.length,
            };

  await ds.cleanupCache().catch(() => undefined);

  if (!found) {
    return {
      status: completeness.status === "unavailable" ? "unavailable" : "not_found_in_plan_catalog",
      plan_id: planId,
      normalized_hios: hios,
      completeness,
      message:
        "Plan not present in the plan file(s) checked. " +
        (completeness.status === "complete"
          ? "All plan files in the official index were checked."
          : "Coverage was partial, so absence is not conclusive.") +
        " Member-facing codes carry a variant suffix (e.g. -06) that is stripped here, so check for a typo in the HIOS ID itself.",
      files_checked: filesChecked,
      errors,
      freshness,
    };
  }

  const years = Array.isArray(found.years)
    ? found.years.filter((y): y is number => typeof y === "number")
    : [];
  return {
    status: "ok",
    plan_id: typeof found.plan_id === "string" ? found.plan_id : hios,
    plan_id_type: typeof found.plan_id_type === "string" ? found.plan_id_type : null,
    marketing_name: typeof found.marketing_name === "string" ? found.marketing_name : null,
    years,
    year_filter_applies:
      params.year !== undefined && params.year !== null ? years.includes(params.year) : null,
    network: Array.isArray(found.network) ? found.network : [],
    network_note:
      "plans.json carries only network_tier (e.g. PREFERRED); there is no network " +
      "id/name to join against. Provider-level linkage is via plans[].plan_id in " +
      "provider records, and the member-facing variant suffix (-06) is not present there.",
    last_updated_on: typeof found.last_updated_on === "string" ? found.last_updated_on : null,
    source_url: foundSourceUrl,
    fetched_at: foundDownloadedAt,
    completeness,
    local_cache_provider_count_for_plan: null,
    local_cache_note:
      "The hybrid server keeps no persistent provider index, so no local count is available. " +
      "Use search_providers with plan_id/year to count matches across the shards actually checked.",
    raw_record: found,
    files_checked: filesChecked,
    errors,
    freshness,
  };
}
