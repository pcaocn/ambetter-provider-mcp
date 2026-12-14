/**
 * Location-aware searches against the persistent geographic database.
 * The coverage manager is invoked first (building/expanding/refreshing as
 * needed); results are then answered from SQLite without rescanning the
 * nationwide source. Returns null when no usable local database exists so
 * callers can fall back to the legacy shard scan.
 *
 * Distance honesty: exact haversine miles only when the record carries
 * coordinates; otherwise ZIP-centroid distance labeled
 * basis:"zip_centroid" (approximate — ZIP areas are not ZCTAs and a
 * centroid is not an address). ZIP3-prefix matching is never used here.
 */
import type { AmbetterDataSource } from "./data-source.js";
import { haversineMiles } from "./geo.js";
import type { ZipDataset } from "./geo-zip.js";
import { normalizeHios } from "./manifest.js";
import { missingFields } from "./normalize.js";
import {
  addressesToJson,
  filterExactCity,
  participationAssessment,
  planToJson,
  providerToJson,
  recordMatches,
  validateSearchParams,
  type SearchParams,
  type SearchResponse,
} from "./search-core.js";
import {
  PARTICIPATION_DISCLAIMER,
  type Completeness,
  type NormalizedProvider,
  type ProviderKind,
} from "../types/ambetter.js";

const NUCC_CODE_RE = /^\d{2}[A-Za-z0-9]{8}$/;

interface GeoDistance {
  basis: "coordinates" | "zip_centroid" | "unknown";
  reference_zip: string;
  best_zip_tier: null;
  distance_miles: number | null;
  within_radius: boolean | null;
  note?: string;
}

function geoDistance(
  provider: NormalizedProvider,
  centerLat: number,
  centerLon: number,
  centerZip: string,
  dataset: ZipDataset,
  radiusMiles: number,
): GeoDistance {
  const coords = provider.addresses.filter((a) => a.latitude !== null && a.longitude !== null);
  if (coords.length > 0) {
    const d = Math.min(
      ...coords.map((a) => haversineMiles(centerLat, centerLon, a.latitude as number, a.longitude as number)),
    );
    return {
      basis: "coordinates",
      reference_zip: centerZip,
      best_zip_tier: null,
      distance_miles: Math.round(d * 100) / 100,
      within_radius: d <= radiusMiles,
    };
  }
  let best: number | null = null;
  for (const a of provider.addresses) {
    if (!a.zip) continue;
    const d = dataset.distanceMiles(centerLat, centerLon, a.zip);
    if (d !== null && (best === null || d < best)) best = d;
  }
  if (best !== null) {
    return {
      basis: "zip_centroid",
      reference_zip: centerZip,
      best_zip_tier: null,
      distance_miles: Math.round(best * 100) / 100,
      within_radius: best <= radiusMiles,
      note:
        "Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the " +
        "street address); treat as approximate. Source records carry no coordinates for this address.",
    };
  }
  return {
    basis: "unknown",
    reference_zip: centerZip,
    best_zip_tier: null,
    distance_miles: null,
    within_radius: null,
    note: "No coordinates and ZIP not present in the ZIP dataset; distance cannot be estimated.",
  };
}

export async function geoSearch(
  ds: AmbetterDataSource,
  kind: ProviderKind,
  params: SearchParams,
): Promise<SearchResponse> {
  const { limit, offset } = validateSearchParams(params);
  const requestedHios = params.planId ? normalizeHios(params.planId) : null;
  const startedAt = Date.now();

  const coverage = await ds.geo.ensure({
    location: params.location as NonNullable<SearchParams["location"]>,
    radiusMiles: params.radiusMiles ?? undefined,
    planId: params.planId ?? null,
    year: params.year ?? null,
  });
  const active = await ds.geo.active();
  if (!active || !coverage.location) {
    // Location was explicitly requested but no usable local database could
    // be established. Per contract this is `unavailable` — never a silent
    // fall back to nationwide scanning.
    return {
      status: "unavailable",
      completeness: {
        status: "unavailable",
        reason: coverage.message ?? coverage.completeness.reason ?? "Geographic coverage could not be established.",
        shardsChecked: coverage.progress.individualShardsProcessed + coverage.progress.facilityShardsProcessed,
        shardsSelected: coverage.progress.individualShardsTotal + coverage.progress.facilityShardsTotal,
        shardsTotal: coverage.progress.individualShardsTotal + coverage.progress.facilityShardsTotal,
      },
      taxonomy_warning: null,
      plan_filter: requestedHios
        ? {
            requested_hios: requestedHios,
            year: params.year ?? null,
            requested_member_variant: params.planId?.trim() || null,
            requested_variant_suffix: /-(\d+)$/.exec(params.planId?.trim() ?? "")?.[1] ?? null,
            exact_member_variant_verified: false,
          }
        : null,
      disclaimer: PARTICIPATION_DISCLAIMER,
      count: 0,
      total_count: 0,
      limit,
      offset,
      matches: [],
      files_checked: coverage.files_downloaded ?? [],
      errors: coverage.errors,
      geographic_coverage: coverage,
      performance: {
        totalMs: Date.now() - startedAt,
        downloadMs: coverage.timings?.networkMs ?? coverage.timings?.downloadMs ?? 0,
        parseMs: coverage.timings?.parseMs ?? coverage.timings?.ingestMs ?? 0,
        indexBuildMs: coverage.timings?.sqliteTransactionMs ?? coverage.timings?.ingestMs ?? 0,
        indexQueryMs: 0,
        shardsFromIndex: 0,
        shardsParsed: 0,
      },
      scan: { records_seen: 0, records_skipped_no_npi: 0 },
      freshness: {
        indexUrl: coverage.sourceIndexUrl ?? ds.config.indexUrl,
        indexRetrievedAt: coverage.lastRefreshAt ?? coverage.builtAt ?? "",
        indexFromCache: true,
        cacheDir: ds.config.cacheDir,
      },
      message:
        "Geographic coverage could not be established, so no search was performed. " +
        "Retry (the building database resumes), or explicitly opt into a nationwide scan with nationwide_opt_in=true.",
    } satisfies SearchResponse;
  }

  const freshness = {
    indexUrl: coverage.sourceIndexUrl ?? ds.config.indexUrl,
    indexRetrievedAt: coverage.lastRefreshAt ?? coverage.builtAt ?? "",
    indexFromCache: true,
    cacheDir: ds.config.cacheDir,
  };

  if (params.taxonomy?.trim() && NUCC_CODE_RE.test(params.taxonomy.trim())) {
    return {
      status: "unsupported_taxonomy_code",
      completeness: {
        status: "unavailable",
        reason: "No search was performed: taxonomy codes are not present in the source data.",
        shardsChecked: 0,
        shardsSelected: 0,
        shardsTotal: 0,
      },
      taxonomy_warning: {
        status: "unsupported_taxonomy_code",
        note:
          "The Centene source carries specialty text only, no NUCC taxonomy codes. " +
          "Search by specialty text instead; a code match cannot be verified from this source.",
      },
      plan_filter: requestedHios
        ? {
            requested_hios: requestedHios,
            year: params.year ?? null,
            requested_member_variant: params.planId?.trim() || null,
            requested_variant_suffix: /-(\d+)$/.exec(params.planId?.trim() ?? "")?.[1] ?? null,
            exact_member_variant_verified: false,
          }
        : null,
      disclaimer: PARTICIPATION_DISCLAIMER,
      count: 0,
      total_count: 0,
      limit,
      offset,
      matches: [],
      files_checked: coverage.files_downloaded ?? [],
      errors: coverage.errors,
      geographic_coverage: coverage,
      performance: {
        totalMs: Date.now() - startedAt,
        downloadMs: coverage.timings?.networkMs ?? coverage.timings?.downloadMs ?? 0,
        parseMs: coverage.timings?.parseMs ?? coverage.timings?.ingestMs ?? 0,
        indexBuildMs: coverage.timings?.sqliteTransactionMs ?? coverage.timings?.ingestMs ?? 0,
        indexQueryMs: 0,
        shardsFromIndex: 1,
        shardsParsed: 0,
      },
      scan: { records_seen: 0, records_skipped_no_npi: 0 },
      freshness,
      message: "No search was performed: taxonomy codes are not present in the source data.",
    };
  }

  const dataset = await ds.geo.dataset();
  const center = coverage.location;
  const effectiveRadius = params.radiusMiles ?? center.radiusMiles;
  const specialtyTerm = (params.specialty || params.taxonomy || "").trim() || null;
  const query = {
    name: params.name,
    npi: params.npi,
    zipCode: params.zipCode,
    city: params.city,
    state: params.state,
    specialtyTerm,
    facilityType: params.facilityType,
    requestedHios,
    year: params.year ?? null,
  };
  const tq = Date.now();
  const rows = kind === "individual" ? active.queryProviders(query) : active.queryFacilities(query);
  const queryMs = Date.now() - tq;

  const matches: Record<string, unknown>[] = [];
  for (const p of rows) {
    if (!recordMatches(p, params, requestedHios)) continue;
    const outProvider = filterExactCity(p, params.city);
    const distance = geoDistance(outProvider, center.centerLat, center.centerLon, center.centerZip, dataset, effectiveRadius);
    if (distance.within_radius === false) continue;
    const prov = active.provenanceOf(kind, p.npi, p.recordType);
    const sourceUrl = prov?.shardUrl ?? "";
    const downloadedAt = prov?.sourceDownloadedAt ?? prov?.processedAt ?? "";
    const matchedEntries = p.plans.filter(
      (pl) => requestedHios && pl.planId === requestedHios && (params.year == null || pl.years.includes(params.year)),
    );
    matches.push({
      ...providerToJson(outProvider, sourceUrl, downloadedAt),
      addresses: addressesToJson(outProvider, sourceUrl),
      plans: matchedEntries.map(planToJson),
      matched_plan: matchedEntries.length > 0 ? planToJson(matchedEntries[0]!) : null,
      plan_entry_count: p.plans.length,
      plan_ids_count: new Set(p.plans.map((pl) => pl.planId)).size,
      plan_participation: participationAssessment(p.plans, requestedHios, params.year ?? null, params.planId),
      distance,
      missing_fields: missingFields(outProvider),
    });
  }
  matches.sort((a, b) => String(a.display_name ?? "").localeCompare(String(b.display_name ?? "")));
  const total = matches.length;
  const page = matches.slice(offset, offset + limit);

  const prog = coverage.progress;
  const indiv = kind === "individual";
  const completeness: Completeness = {
    status: coverage.completeness.status,
    ...(coverage.completeness.reason ? { reason: coverage.completeness.reason } : {}),
    shardsChecked: indiv ? prog.individualShardsProcessed : prog.facilityShardsProcessed,
    shardsSelected: indiv ? prog.individualShardsTotal : prog.facilityShardsTotal,
    shardsTotal: indiv ? prog.individualShardsTotal : prog.facilityShardsTotal,
  };
  const counts = active.counts();

  return {
    status: coverage.status === "unavailable" ? "unavailable" : "ok",
    completeness,
    taxonomy_warning: params.taxonomy?.trim()
      ? {
          status: "taxonomy_as_specialty_text",
          note: "Source has no taxonomy codes; matching the term against specialty text only.",
        }
      : null,
    plan_filter: requestedHios
      ? {
          requested_hios: requestedHios,
          year: params.year ?? null,
          requested_member_variant: params.planId?.trim() || null,
          requested_variant_suffix: /-(\d+)$/.exec(params.planId?.trim() ?? "")?.[1] ?? null,
          exact_member_variant_verified: false,
        }
      : null,
    disclaimer: PARTICIPATION_DISCLAIMER,
    count: page.length,
    total_count: total,
    limit,
    offset,
    matches: page,
    files_checked: coverage.files_downloaded ?? [],
    errors: coverage.errors,
    geographic_coverage: coverage,
    performance: {
      totalMs: Date.now() - startedAt,
      downloadMs: coverage.timings?.networkMs ?? coverage.timings?.downloadMs ?? 0,
      parseMs: coverage.timings?.parseMs ?? coverage.timings?.ingestMs ?? 0,
      indexBuildMs: coverage.timings?.sqliteTransactionMs ?? coverage.timings?.ingestMs ?? 0,
      indexQueryMs: queryMs,
      shardsFromIndex: coverage.mode === "reuse" ? 1 : 0,
      shardsParsed: 0,
    },
    scan: {
      records_seen: indiv ? counts.providers : counts.facilities,
      records_skipped_no_npi: 0,
    },
    freshness,
  };
}

export interface GeoLookupResult {
  found: Array<{ provider: NormalizedProvider; sourceUrl: string; downloadedAt: string }>;
  completeness: Completeness;
  coverage: import("./geo-coverage.js").CoverageResult | null;
}

/**
 * Provider lookup in the local geographic database. Returns null when no
 * usable database exists (caller falls back to the legacy shard scan).
 * With a location, coverage is ensured first; without one, only an
 * already-built database is consulted (misses fall back to legacy).
 */
export async function geoLookupProvider(
  ds: AmbetterDataSource,
  params: {
    npi: string;
    location?: import("./geo-zip.js").LocationInput | null;
    radiusMiles?: number | null;
    planId?: string | null;
    year?: number | null;
  },
): Promise<GeoLookupResult | null> {
  let coverage: import("./geo-coverage.js").CoverageResult | null = null;
  if (params.location) {
    coverage = await ds.geo.ensure({
      location: params.location,
      radiusMiles: params.radiusMiles ?? undefined,
      planId: params.planId ?? null,
      year: params.year ?? null,
    });
  }
  const active = await ds.geo.active().catch(() => null);
  if (!active) {
    if (!params.location) return null; // no-location lookup may still fall back to legacy scan
    // Location was explicit but coverage could not be established: scope is
    // the local database, so report unavailable instead of scanning nationwide.
    return {
      found: [],
      completeness: {
        status: "unavailable",
        reason: coverage?.message ?? coverage?.completeness.reason ?? "Geographic database unavailable.",
        shardsChecked: coverage
          ? coverage.progress.individualShardsProcessed + coverage.progress.facilityShardsProcessed
          : 0,
        shardsSelected: coverage ? coverage.progress.individualShardsTotal + coverage.progress.facilityShardsTotal : 0,
        shardsTotal: coverage ? coverage.progress.individualShardsTotal + coverage.progress.facilityShardsTotal : 0,
      },
      coverage,
    };
  }
  const detailed = active.queryByNpiDetailed(params.npi);
  if (detailed.length === 0 && !params.location) return null; // legacy fallback may find it elsewhere
  const found = detailed.map((d) => ({
    provider: d.provider,
    sourceUrl: d.shardUrl,
    downloadedAt: d.sourceDownloadedAt ?? d.processedAt ?? "",
  }));
  const processed = active.processedShards();
  const okCount = [...processed.values()].filter((s) => s.status === "ok").length;
  const completeness: Completeness = coverage
    ? {
        status: coverage.completeness.status,
        ...(coverage.completeness.reason ? { reason: coverage.completeness.reason } : {}),
        shardsChecked: coverage.progress.individualShardsProcessed + coverage.progress.facilityShardsProcessed,
        shardsSelected: coverage.progress.individualShardsTotal + coverage.progress.facilityShardsTotal,
        shardsTotal: coverage.progress.individualShardsTotal + coverage.progress.facilityShardsTotal,
      }
    : {
        status: "partial",
        reason: "Served from the local geographic database; not a whole-directory scan scope.",
        shardsChecked: okCount,
        shardsSelected: processed.size,
        shardsTotal: processed.size,
      };
  return { found, completeness, coverage };
}
