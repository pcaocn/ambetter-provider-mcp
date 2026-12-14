/**
 * Hybrid search core: fetch/reuse the cached official index, select the
 * narrowest honest shard set (see file-selector.ts), ensure each selected
 * shard is in the temporary TTL cache (downloading only missing/expired
 * files), stream-parse it, and filter records locally.
 *
 * Every response reports completeness honestly:
 * - complete: every candidate shard in the category was checked;
 * - partial: only a capped subset was checked, or some shards failed;
 * - unavailable: no selected shard could be retrieved/parsed.
 * A partial result is never described as exhaustive.
 */
import type { AmbetterDataSource } from "./data-source.js";
import { selectShards, type ShardSelection } from "./file-selector.js";
import { haversineMiles, zipProximityTier, zipTierWithinRadius, type ZipTier } from "./geo.js";
import { normalizeHios } from "./manifest.js";
import { missingFields, normalizeProvider, participationFor } from "./normalize.js";
import { streamJsonArray } from "./parser.js";
import {
  PARTICIPATION_DISCLAIMER,
  type Completeness,
  type FileAccess,
  type FileError,
  type Freshness,
  type NormalizedProvider,
  type PerformanceStats,
  type PlanParticipation,
  type ProviderKind,
} from "../types/ambetter.js";

export interface SearchParams {
  /** Geographic search: when set, ensure local geo coverage and query the local database. */
  location?: import("./geo-zip.js").LocationInput | null;
  name?: string | null;
  npi?: string | null;
  zipCode?: string | null;
  city?: string | null;
  state?: string | null;
  specialty?: string | null;
  taxonomy?: string | null;
  facilityType?: string | null;
  planId?: string | null;
  year?: number | null;
  nearZip?: string | null;
  nearLat?: number | null;
  nearLon?: number | null;
  radiusMiles?: number | null;
  limit?: number;
  offset?: number;
  /** Explicit scan cap; omitting it means an exhaustive (complete) search. */
  maxShardsToCheck?: number | null;
  forceDownload?: boolean;
  /**
   * Explicit opt-in to the legacy nationwide shard scan. Ordinary searches
   * require `location`; without one (and without this flag) the search
   * returns `missing_location` and scans nothing.
   */
  nationwideOptIn?: boolean;
}

export const MAX_LIMIT = 10000;
export const MAX_OFFSET = 1_000_000;
export const MAX_RADIUS_MILES = 1000;

const NUCC_CODE_RE = /^\d{2}[A-Za-z0-9]{8}$/;

export function validateSearchParams(params: SearchParams): Required<Pick<SearchParams, "limit" | "offset">> {
  const limit = params.limit ?? 25;
  const offset = params.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new Error(`limit must be an integer between 1 and ${MAX_LIMIT}, got ${String(params.limit)}`);
  }
  if (!Number.isInteger(offset) || offset < 0 || offset > MAX_OFFSET) {
    throw new Error(`offset must be an integer between 0 and ${MAX_OFFSET}, got ${String(params.offset)}`);
  }
  if (params.radiusMiles !== undefined && params.radiusMiles !== null) {
    if (!(params.radiusMiles >= 0 && params.radiusMiles <= MAX_RADIUS_MILES)) {
      throw new Error(`radius_miles must be between 0 and ${MAX_RADIUS_MILES}, got ${String(params.radiusMiles)}`);
    }
  }
  const hasLat = params.nearLat !== undefined && params.nearLat !== null;
  const hasLon = params.nearLon !== undefined && params.nearLon !== null;
  if (hasLat !== hasLon) throw new Error("near_lat and near_lon must be provided together");
  if (hasLat && !(params.nearLat as number >= -90 && (params.nearLat as number) <= 90)) {
    throw new Error(`near_lat must be between -90 and 90, got ${String(params.nearLat)}`);
  }
  if (hasLon && !(params.nearLon as number >= -180 && (params.nearLon as number) <= 180)) {
    throw new Error(`near_lon must be between -180 and 180, got ${String(params.nearLon)}`);
  }
  if (params.maxShardsToCheck !== undefined && params.maxShardsToCheck !== null) {
    if (!Number.isInteger(params.maxShardsToCheck) || params.maxShardsToCheck < 1) {
      throw new Error(`max_shards_to_check must be a positive integer, got ${String(params.maxShardsToCheck)}`);
    }
  }
  if (params.year !== undefined && params.year !== null && !Number.isInteger(params.year)) {
    throw new Error(`year must be an integer, got ${String(params.year)}`);
  }
  return { limit, offset };
}

interface Participation {
  status: string;
  basis_plan_hios: string | null;
  /** True when the record's bare HIOS plan_id matches the requested HIOS ID. */
  hios_plan_id_match: boolean;
  /** Member-facing code exactly as requested (e.g. "87226TX0060015-06"), or null. */
  requested_member_variant: string | null;
  /** Variant suffix as requested (e.g. "06"), or null when none was given. */
  requested_variant_suffix: string | null;
  /**
   * Always false: the source stores bare HIOS IDs only, so an exact
   * member-variant match can never be verified from this data.
   */
  exact_member_variant_verified: false;
  variant_note: string;
  network_tier?: string | null;
  years?: number[];
  note: string;
}

export function participationAssessment(
  plans: PlanParticipation[],
  requestedHios: string | null,
  year: number | null | undefined,
  requestedPlanRaw?: string | null,
): Participation {
  const requestedMemberVariant = requestedPlanRaw?.trim() ? requestedPlanRaw.trim() : null;
  const suffixMatch = requestedMemberVariant ? /-(\d+)$/.exec(requestedMemberVariant) : null;
  const variantFields = {
    requested_member_variant: requestedMemberVariant,
    requested_variant_suffix: suffixMatch ? (suffixMatch[1] as string) : null,
    exact_member_variant_verified: false as const,
    variant_note:
      "The provider source stores bare HIOS plan IDs only; the member-facing variant suffix " +
      "is stripped for matching and the exact variant cannot be verified from this source.",
  };
  if (!requestedHios) {
    return {
      status: "not_evaluated",
      basis_plan_hios: null,
      hios_plan_id_match: false,
      ...variantFields,
      note: "No plan was requested; provider_plans in the record are listed verbatim.",
    };
  }
  if (plans.length === 0) {
    return {
      status: "unknown",
      basis_plan_hios: requestedHios,
      hios_plan_id_match: false,
      ...variantFields,
      note: "No plan participation rows are stored for this record.",
    };
  }
  for (const p of plans) {
    if (p.planId === requestedHios && (year === undefined || year === null || p.years.includes(year))) {
      return {
        status: "listed_for_plan",
        basis_plan_hios: requestedHios,
        hios_plan_id_match: true,
        ...variantFields,
        network_tier: p.networkTier,
        years: p.years,
        note: "Source record lists this HIOS plan_id (and year, if requested). Bare-HIOS match only; exact member variant not verified.",
      };
    }
  }
  return {
    status: "not_listed_for_plan",
    basis_plan_hios: requestedHios,
    hios_plan_id_match: false,
    ...variantFields,
    note: "Source record was checked and its plans[] inspected, but this HIOS plan_id/year is absent. Verified negative within the checked files only.",
  };
}

interface DistanceInfo {
  basis: "coordinates" | "zip_prefix_fallback";
  reference_zip: string | null;
  best_zip_tier: ZipTier | null;
  distance_miles: number | null;
  within_radius?: boolean | null;
  note?: string;
}

function computeDistance(provider: NormalizedProvider, params: SearchParams): DistanceInfo | null {
  const nearZip = params.nearZip ?? null;
  const nearLat = params.nearLat ?? null;
  const nearLon = params.nearLon ?? null;
  if (!nearZip && nearLat === null) return null;
  const tiers = nearZip ? provider.addresses.map((a) => zipProximityTier(nearZip, a.zip)) : [];
  const best: ZipTier | null =
    (["exact_zip", "same_zip3", "different_zip3"] as const).find((t) => tiers.includes(t)) ?? null;
  const coords = provider.addresses.filter((a) => a.latitude !== null && a.longitude !== null);
  let distMiles: number | null = null;
  if (coords.length > 0 && nearLat !== null && nearLon !== null) {
    distMiles = Math.min(
      ...coords.map((a) => haversineMiles(nearLat, nearLon, a.latitude as number, a.longitude as number)),
    );
  }
  const info: DistanceInfo = {
    basis: distMiles !== null ? "coordinates" : "zip_prefix_fallback",
    reference_zip: nearZip,
    best_zip_tier: best,
    distance_miles: distMiles !== null ? Math.round(distMiles * 100) / 100 : null,
  };
  if (distMiles !== null) {
    info.within_radius =
      params.radiusMiles !== undefined && params.radiusMiles !== null
        ? distMiles <= params.radiusMiles
        : null;
  } else if (params.radiusMiles !== undefined && params.radiusMiles !== null) {
    // No reference coordinates (near_lat/near_lon absent): ZIP proximity is
    // the only available signal — use it even if this provider record
    // happens to carry coordinates. Mileage is never fabricated.
    info.within_radius = zipTierWithinRadius(best, params.radiusMiles);
    info.note =
      coords.length > 0
        ? "Reference coordinates were not supplied (near_lat/near_lon), so radius filtering uses ZIP proximity " +
          "(exact ZIP, or same ZIP3 for radius >= 25 mi) and distance_miles stays null."
        : "Source contains no latitude/longitude, so radius filtering uses ZIP proximity " +
          "(exact ZIP, or same ZIP3 for radius >= 25 mi) and distance_miles stays null.";
  } else if (coords.length > 0) {
    info.within_radius = null;
    info.note =
      "Provider coordinates present, but no reference coordinates were supplied (near_lat/near_lon); radius cannot be evaluated.";
  } else if (params.radiusMiles !== undefined && params.radiusMiles !== null) {
    info.within_radius = zipTierWithinRadius(best, params.radiusMiles);
    info.note =
      "Source contains no latitude/longitude, so radius filtering uses ZIP proximity " +
      "(exact ZIP, or same ZIP3 for radius >= 25 mi) and distance_miles stays null.";
  }
  return info;
}

export function recordMatches(provider: NormalizedProvider, params: SearchParams, requestedHios: string | null): boolean {
  if (params.npi && provider.npi !== params.npi.trim()) return false;
  if (params.name) {
    if (!(provider.displayName ?? "").toLowerCase().includes(params.name.trim().toLowerCase())) return false;
  }
  const specialtyTerm = (params.specialty || params.taxonomy || "").trim();
  if (specialtyTerm) {
    const needle = specialtyTerm.toLowerCase();
    if (!provider.specialties.some((s) => s.toLowerCase().includes(needle))) return false;
  }
  if (params.facilityType) {
    const needle = params.facilityType.trim().toLowerCase();
    if (!provider.facilityTypes.some((t) => t.toLowerCase().includes(needle))) return false;
  }
  if (params.zipCode || params.city || params.state) {
    const zipPrefix = params.zipCode ? params.zipCode.trim().slice(0, 5) : null;
    const cityNeedle = params.city ? params.city.trim().toLowerCase() : null;
    const stateEq = params.state ? params.state.trim().toUpperCase() : null;
    const ok = provider.addresses.some(
      (a) =>
        (!zipPrefix || (a.zip ?? "").startsWith(zipPrefix)) &&
        (!cityNeedle || (a.city ?? "").trim().toLowerCase() === cityNeedle) &&
        (!stateEq || a.state === stateEq),
    );
    if (!ok) return false;
  }
  if (requestedHios) {
    if (!participationFor(provider, requestedHios, params.year ?? null)) return false;
  }
  return true;
}

/** Return a provider view restricted to exact-city addresses (case-insensitive). */
export function filterExactCity(provider: NormalizedProvider, city: string | null | undefined): NormalizedProvider {
  const needle = city?.trim().toLowerCase();
  if (!needle) return provider;
  return {
    ...provider,
    addresses: provider.addresses.filter((a) => (a.city ?? "").trim().toLowerCase() === needle),
  };
}

export function planToJson(p: PlanParticipation): Record<string, unknown> {
  return { plan_id: p.planId, plan_id_type: p.planIdType, network_tier: p.networkTier, years: p.years };
}

export function providerToJson(p: NormalizedProvider, sourceUrl: string, downloadedAt: string): Record<string, unknown> {
  return {
    npi: p.npi,
    record_type: p.recordType,
    kind: p.kind,
    display_name: p.displayName,
    first_name: p.firstName,
    middle_name: p.middleName,
    last_name: p.lastName,
    facility_name: p.facilityName,
    group_name: p.groupName,
    credentials: p.credentials,
    credentials_status: p.credentials ? "present_in_source" : "missing_in_source",
    accepting: p.accepting,
    gender: p.gender,
    languages: p.languages,
    specialties: p.specialties,
    facility_types: p.facilityTypes,
    last_updated_on: p.lastUpdatedOn,
    source_url: sourceUrl,
    fetched_at: downloadedAt,
  };
}

export function addressesToJson(p: NormalizedProvider, sourceUrl: string): Record<string, unknown>[] {
  return p.addresses.map((a) => ({
    address: a.address,
    address_2: a.address2,
    city: a.city,
    state: a.state,
    zip: a.zip,
    phone: a.phone,
    latitude: a.latitude,
    longitude: a.longitude,
    source_url: sourceUrl,
  }));
}

interface ScannedRecord {
  provider: NormalizedProvider;
  sourceUrl: string;
  downloadedAt: string;
}

interface ScanState {
  filesChecked: FileAccess[];
  errors: FileError[];
  indexErrors: FileError[];
  recordsSeen: number;
  recordsSkippedNoNpi: number;
  shardsOk: number;
  downloadMs: number;
  parseMs: number;
  indexBuildMs: number;
  indexQueryMs: number;
  shardsFromIndex: number;
  shardsParsed: number;
}

/**
 * Scan the selected shards. For each shard the raw file is ensured in the
 * temporary cache, then either:
 * - reused from the SQLite index when its checksum matches the indexed
 *   checksum (queryShard runs SQL — no re-parsing), or
 * - streamed once to (re)build the index, then queried the same way, or
 * - streamed directly (legacy fallback) if the index is unavailable/fails.
 * `queryShard` returns candidate records for the shard (already filtered
 * by SQL on the index path; unfiltered on the fallback path — callers
 * re-apply their in-memory filters either way).
 */
async function scanSelection(
  ds: AmbetterDataSource,
  selection: ShardSelection,
  forceDownload: boolean,
  queryShard: (url: string) => NormalizedProvider[],
  onRecord: (rec: ScannedRecord) => void,
): Promise<ScanState> {
  const state: ScanState = {
    filesChecked: [],
    errors: [],
    indexErrors: [],
    recordsSeen: 0,
    recordsSkippedNoNpi: 0,
    shardsOk: 0,
    downloadMs: 0,
    parseMs: 0,
    indexBuildMs: 0,
    indexQueryMs: 0,
    shardsFromIndex: 0,
    shardsParsed: 0,
  };
  for (const url of selection.selected) {
    const tEnsure = Date.now();
    let res;
    try {
      res = await ds.ensureDataFile(url, { force: forceDownload });
    } catch (err) {
      state.downloadMs += Date.now() - tEnsure;
      state.errors.push({ url, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    state.downloadMs += Date.now() - tEnsure;
    const access: FileAccess = {
      url,
      cache: res.source,
      bytesDownloaded: res.bytesDownloaded,
      downloadedAt: res.entry.downloadedAt,
      sizeBytes: res.entry.sizeBytes,
    };
    const release = await ds.cache.acquireLease(res.entry.filePath);
    let shardOk = true;
    try {
      let candidates: NormalizedProvider[] | null = null;
      let indexState: "hit" | "built" | "failed" | undefined;
      if (ds.providerIndex.enabled) {
        try {
          if (ds.providerIndex.isIndexed(url, res.entry.checksumSha256)) {
            const row = ds.providerIndex.getShard(url) as NonNullable<ReturnType<typeof ds.providerIndex.getShard>>;
            state.recordsSeen += row.recordCount;
            state.recordsSkippedNoNpi += row.skippedNoNpi;
            const tq = Date.now();
            candidates = queryShard(url);
            state.indexQueryMs += Date.now() - tq;
            indexState = "hit";
            state.shardsFromIndex++;
          } else {
            let skipped = 0;
            const tBuild = Date.now();
            const tParse = Date.now();
            let parseMsShard = 0;
            const gen = (async function* (): AsyncGenerator<NormalizedProvider> {
              for await (const raw of streamJsonArray(res.entry.filePath)) {
                state.recordsSeen++;
                const prov = normalizeProvider(raw, selection.kind);
                if (!prov) {
                  skipped++;
                  state.recordsSkippedNoNpi++;
                  continue;
                }
                yield prov;
              }
              parseMsShard = Date.now() - tParse;
            })();
            await ds.providerIndex.buildShard(url, res.entry, gen, () => skipped);
            state.parseMs += parseMsShard;
            state.indexBuildMs += Date.now() - tBuild;
            state.shardsParsed++;
            const tq = Date.now();
            candidates = queryShard(url);
            state.indexQueryMs += Date.now() - tq;
            indexState = "built";
          }
        } catch (indexErr) {
          indexState = "failed";
          state.indexErrors.push({
            url,
            error: indexErr instanceof Error ? indexErr.message : String(indexErr),
          });
          candidates = null;
        }
      }
      if (candidates === null) {
        // Legacy streaming fallback (index disabled or failed for this shard).
        const collected: NormalizedProvider[] = [];
        const tParse = Date.now();
        for await (const raw of streamJsonArray(res.entry.filePath)) {
          state.recordsSeen++;
          const prov = normalizeProvider(raw, selection.kind);
          if (!prov) {
            state.recordsSkippedNoNpi++;
            continue;
          }
          collected.push(prov);
        }
        state.parseMs += Date.now() - tParse;
        state.shardsParsed++;
        candidates = collected;
        indexState = indexState ?? "failed";
      }
      access.index = indexState;
      state.filesChecked.push(access);
      for (const provider of candidates) {
        onRecord({ provider, sourceUrl: url, downloadedAt: res.entry.downloadedAt });
      }
    } catch (err) {
      shardOk = false;
      access.index = access.index ?? "failed";
      state.filesChecked.push(access);
      state.errors.push({ url, error: err instanceof Error ? err.message : String(err) });
      await ds.cache.setParseStatus(url, "error").catch(() => undefined);
    } finally {
      release();
    }
    if (shardOk) {
      state.shardsOk++;
      await ds.cache.setParseStatus(url, "ok").catch(() => undefined);
    }
  }
  return state;
}

function performanceOf(state: ScanState, totalMs: number): PerformanceStats {
  return {
    totalMs,
    downloadMs: state.downloadMs,
    parseMs: state.parseMs,
    indexBuildMs: state.indexBuildMs,
    indexQueryMs: state.indexQueryMs,
    shardsFromIndex: state.shardsFromIndex,
    shardsParsed: state.shardsParsed,
  };
}

function computeCompleteness(
  selection: ShardSelection,
  state: ScanState,
  kindLabel: string,
): Completeness {
  const base = {
    shardsChecked: state.shardsOk,
    shardsSelected: selection.selected.length,
    shardsTotal: selection.candidates.length,
  };
  if (selection.selected.length === 0) {
    return {
      ...base,
      status: "unavailable",
      reason: `The official index lists no ${kindLabel} shards to check.`,
    };
  }
  if (state.shardsOk === 0) {
    return {
      ...base,
      status: "unavailable",
      reason: `None of the ${selection.selected.length} selected ${kindLabel} shard(s) could be retrieved and parsed (see errors).`,
    };
  }
  if (selection.capped) {
    return {
      ...base,
      status: "partial",
      reason:
        `Checked ${state.shardsOk} of ${selection.candidates.length} candidate ${kindLabel} shards ` +
        `(max_shards_to_check=${selection.selected.length}); matches beyond the checked shards are not included.`,
    };
  }
  if (state.errors.length > 0) {
    return {
      ...base,
      status: "partial",
      reason: `${state.errors.length} of ${selection.selected.length} selected ${kindLabel} shard(s) failed to download or parse (see errors); results cover the remaining shards only.`,
    };
  }
  return { ...base, status: "complete" };
}

export interface PlanFilterInfo {
  requested_hios: string;
  year: number | null;
  requested_member_variant: string | null;
  requested_variant_suffix: string | null;
  exact_member_variant_verified: false;
}

function planFilterOf(requestedHios: string | null, year: number | null | undefined, planIdRaw?: string | null): PlanFilterInfo | null {
  if (!requestedHios) return null;
  const raw = planIdRaw?.trim() ? planIdRaw.trim() : null;
  const m = raw ? /-(\d+)$/.exec(raw) : null;
  return {
    requested_hios: requestedHios,
    year: year ?? null,
    requested_member_variant: raw,
    requested_variant_suffix: m ? (m[1] as string) : null,
    exact_member_variant_verified: false,
  };
}

export interface SearchResponse {
  status: string;
  completeness: Completeness;
  taxonomy_warning: Record<string, unknown> | null;
  plan_filter: PlanFilterInfo | null;
  disclaimer: string;
  count: number;
  total_count: number;
  limit: number;
  offset: number;
  matches: Record<string, unknown>[];
  files_checked: FileAccess[];
  errors: FileError[];
  index_errors?: FileError[];
  performance?: PerformanceStats;
  scan: { records_seen: number; records_skipped_no_npi: number };
  freshness: Freshness;
  message?: string;
  geographic_coverage?: import("./geo-coverage.js").CoverageResult;
}

function freshnessOf(ds: AmbetterDataSource, idx: Awaited<ReturnType<AmbetterDataSource["getManifest"]>>): Freshness {
  return {
    indexUrl: idx.indexUrlUsed,
    indexRetrievedAt: idx.retrievedAt,
    indexFromCache: idx.fromCache,
    cacheDir: ds.config.cacheDir,
  };
}

async function executeSearchInner(
  ds: AmbetterDataSource,
  kind: ProviderKind,
  params: SearchParams,
): Promise<SearchResponse> {
  const startedAt = Date.now();
  const { limit, offset } = validateSearchParams(params);
  const requestedHios = params.planId ? normalizeHios(params.planId) : null;
  const kindLabel = kind === "individual" ? "provider" : "facility";

  const idx = await ds.getManifest();
  const selection = selectShards(idx.manifest, kind, params.maxShardsToCheck ?? null);
  const freshness = freshnessOf(ds, idx);

  let taxonomyWarning: Record<string, unknown> | null = null;
  if (params.taxonomy?.trim()) {
    if (NUCC_CODE_RE.test(params.taxonomy.trim())) {
      return {
        status: "unsupported_taxonomy_code",
        completeness: {
          status: "unavailable",
          reason: "No search was performed: taxonomy codes are not present in the source data.",
          shardsChecked: 0,
          shardsSelected: 0,
          shardsTotal: selection.candidates.length,
        },
        taxonomy_warning: {
          status: "unsupported_taxonomy_code",
          note:
            "The Centene source carries specialty text only, no NUCC taxonomy codes. " +
            "Search by specialty text instead; a code match cannot be verified from this source.",
        },
        plan_filter: planFilterOf(requestedHios, params.year ?? null, params.planId),
        disclaimer: PARTICIPATION_DISCLAIMER,
        count: 0,
        total_count: 0,
        limit,
        offset,
        matches: [],
        files_checked: [],
        errors: [],
        performance: performanceOf(
          { downloadMs: 0, parseMs: 0, indexBuildMs: 0, indexQueryMs: 0, shardsFromIndex: 0, shardsParsed: 0 } as ScanState,
          Date.now() - startedAt,
        ),
        scan: { records_seen: 0, records_skipped_no_npi: 0 },
        freshness,
        message: "No search was performed: taxonomy codes are not present in the source data.",
      };
    }
    taxonomyWarning = {
      status: "taxonomy_as_specialty_text",
      note: "Source has no taxonomy codes; matching the term against specialty text only.",
    };
  }

  const radiusActive =
    params.radiusMiles !== undefined &&
    params.radiusMiles !== null &&
    Boolean(params.nearZip || (params.nearLat !== undefined && params.nearLat !== null));

  const matches: Record<string, unknown>[] = [];
  const specialtyTerm = (params.specialty || params.taxonomy || "").trim();
  const state = await scanSelection(
    ds,
    selection,
    params.forceDownload ?? false,
    (url) =>
      ds.providerIndex.queryMatches(url, kind, {
        name: params.name,
        npi: params.npi,
        zipCode: params.zipCode,
        city: params.city,
        state: params.state,
        specialtyTerm: specialtyTerm || null,
        facilityType: params.facilityType,
        requestedHios,
        year: params.year ?? null,
      }),
    (rec) => {
    const p = rec.provider;
    if (!recordMatches(p, params, requestedHios)) return;
    const outProvider = filterExactCity(p, params.city);
    const distance = computeDistance(outProvider, params);
    if (radiusActive && distance?.within_radius === false) return;
    const matchedEntries = p.plans.filter(
      (pl) => requestedHios && pl.planId === requestedHios && (params.year == null || pl.years.includes(params.year)),
    );
    const assessment = participationAssessment(p.plans, requestedHios, params.year ?? null, params.planId);
    matches.push({
      ...providerToJson(outProvider, rec.sourceUrl, rec.downloadedAt),
      addresses: addressesToJson(outProvider, rec.sourceUrl),
      // Trimmed payload: only the matched plan entry. Full plans[] is
      // available via get_provider for a specific NPI.
      plans: matchedEntries.map(planToJson),
      matched_plan: matchedEntries.length > 0 ? planToJson(matchedEntries[0] as PlanParticipation) : null,
      plan_entry_count: p.plans.length,
      plan_ids_count: new Set(p.plans.map((pl) => pl.planId)).size,
      plan_participation: assessment,
      distance,
      missing_fields: missingFields(outProvider),
    });
  });

  // Radius filtering already happened above, before pagination/slicing.
  matches.sort((a, b) => String(a.display_name ?? "").localeCompare(String(b.display_name ?? "")));
  const total = matches.length;
  const page = matches.slice(offset, offset + limit);
  const completeness = computeCompleteness(selection, state, kindLabel);

  return {
    status: completeness.status === "unavailable" ? "unavailable" : "ok",
    completeness,
    taxonomy_warning: taxonomyWarning,
    plan_filter: planFilterOf(requestedHios, params.year ?? null, params.planId),
    disclaimer: PARTICIPATION_DISCLAIMER,
    count: page.length,
    total_count: total,
    limit,
    offset,
    matches: page,
    files_checked: state.filesChecked,
    errors: state.errors,
    index_errors: state.indexErrors.length > 0 ? state.indexErrors : undefined,
    performance: performanceOf(state, Date.now() - startedAt),
    scan: { records_seen: state.recordsSeen, records_skipped_no_npi: state.recordsSkippedNoNpi },
    freshness,
  };
}

/** Ordinary provider/facility searches require a location. Nationwide
 * scanning is available only as an explicit opt-in (nationwideOptIn). */
function missingLocationResponse(
  ds: AmbetterDataSource,
  params: SearchParams,
  startedAt: number,
): SearchResponse {
  const { limit, offset } = validateSearchParams(params);
  const requestedHios = params.planId ? normalizeHios(params.planId) : null;
  return {
    status: "missing_location",
    completeness: {
      status: "unavailable",
      reason:
        "Location is required for provider/facility search. No source shards were scanned.",
      shardsChecked: 0,
      shardsSelected: 0,
      shardsTotal: 0,
    },
    taxonomy_warning: null,
    plan_filter: planFilterOf(requestedHios, params.year ?? null, params.planId),
    disclaimer: PARTICIPATION_DISCLAIMER,
    count: 0,
    total_count: 0,
    limit,
    offset,
    matches: [],
    files_checked: [],
    errors: [],
    performance: {
      totalMs: Date.now() - startedAt,
      downloadMs: 0,
      parseMs: 0,
      indexBuildMs: 0,
      indexQueryMs: 0,
      shardsFromIndex: 0,
      shardsParsed: 0,
    },
    scan: { records_seen: 0, records_skipped_no_npi: 0 },
    freshness: {
      indexUrl: ds.config.indexUrl,
      indexRetrievedAt: "",
      indexFromCache: false,
      cacheDir: ds.config.cacheDir,
    },
    message:
      'Provide location (e.g. "Allen, TX" or "75013") with optional radius_miles for a local-database search, ' +
      "or set nationwide_opt_in=true to explicitly scan the nationwide source shards.",
  };
}

/** Operation-tracked wrapper: cleanup (incl. index pruning) runs after the
 * operation ends, never underneath another active search. Location-bearing
 * searches go through the geographic local database (dynamic import to
 * avoid a module cycle with geo-search). */
export async function executeSearch(
  ds: AmbetterDataSource,
  kind: ProviderKind,
  params: SearchParams,
): Promise<SearchResponse> {
  const startedAt = Date.now();
  ds.beginOperation();
  try {
    if (params.location) {
      const { geoSearch } = await import("./geo-search.js");
      const res = await geoSearch(ds, kind, params);
      if (res.performance) res.performance.totalMs = Date.now() - startedAt;
      return res;
    }
    if (!params.nationwideOptIn) {
      return missingLocationResponse(ds, params, startedAt);
    }
    const res = await executeSearchInner(ds, kind, params);
    if (res.performance) res.performance.totalMs = Date.now() - startedAt;
    return res;
  } finally {
    ds.endOperation();
    await ds.cleanupCache().catch(() => undefined);
  }
}

export interface GetProviderParams {
  npi: string;
  planId?: string | null;
  year?: number | null;
  maxShardsToCheck?: number | null;
  forceDownload?: boolean;
  /** When set, ensure geographic coverage for this location first and answer from the local DB. */
  location?: import("./geo-zip.js").LocationInput | null;
  radiusMiles?: number | null;
}

async function getProviderInner(ds: AmbetterDataSource, params: GetProviderParams): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  const npi = (params.npi ?? "").trim();
  if (!npi) throw new Error("npi is required");
  if (params.maxShardsToCheck !== undefined && params.maxShardsToCheck !== null) {
    if (!Number.isInteger(params.maxShardsToCheck) || params.maxShardsToCheck < 1) {
      throw new Error(`max_shards_to_check must be a positive integer, got ${String(params.maxShardsToCheck)}`);
    }
  }
  const requestedHios = params.planId ? normalizeHios(params.planId) : null;
  const idx = await ds.getManifest();
  const freshness = freshnessOf(ds, idx);

  const found: ScannedRecord[] = [];
  const filesChecked: FileAccess[] = [];
  const errors: FileError[] = [];
  const indexErrors: FileError[] = [];
  let recordsSeen = 0;
  let recordsSkippedNoNpi = 0;
  let totalCandidates = 0;
  let totalCheckedOk = 0;
  const perfTotals = { downloadMs: 0, parseMs: 0, indexBuildMs: 0, indexQueryMs: 0, shardsFromIndex: 0, shardsParsed: 0 };

  // Geographic local-DB fast path: with a location, ensure coverage then
  // answer from SQLite; without one, a hit in an existing local DB wins and
  // a miss falls back to the legacy shard scan below.
  let geoCompleteness: Completeness | null = null;
  let geoCoverage: import("./geo-coverage.js").CoverageResult | null = null;
  let skipLegacy = false;
  try {
    const { geoLookupProvider } = await import("./geo-search.js");
    const geoLookup = await geoLookupProvider(ds, {
      npi,
      location: params.location ?? null,
      radiusMiles: params.radiusMiles ?? null,
      planId: params.planId ?? null,
      year: params.year ?? null,
    });
    if (geoLookup) {
      skipLegacy = true;
      geoCompleteness = geoLookup.completeness;
      geoCoverage = geoLookup.coverage;
      for (const f of geoLookup.found) found.push(f);
    }
  } catch {
    // Geo lookup is an optimization; legacy scan remains the fallback.
  }

  if (!skipLegacy) for (const kind of ["individual", "facility"] as const) {
    const selection = selectShards(idx.manifest, kind, params.maxShardsToCheck ?? null);
    totalCandidates += selection.candidates.length;
    const state = await scanSelection(
      ds,
      selection,
      params.forceDownload ?? false,
      (url) => ds.providerIndex.queryByNpi(url, npi),
      (rec) => {
        if (rec.provider.npi === npi) found.push(rec);
      },
    );
    filesChecked.push(...state.filesChecked);
    errors.push(...state.errors);
    indexErrors.push(...state.indexErrors);
    recordsSeen += state.recordsSeen;
    recordsSkippedNoNpi += state.recordsSkippedNoNpi;
    totalCheckedOk += state.shardsOk;
    perfTotals.downloadMs += state.downloadMs;
    perfTotals.parseMs += state.parseMs;
    perfTotals.indexBuildMs += state.indexBuildMs;
    perfTotals.indexQueryMs += state.indexQueryMs;
    perfTotals.shardsFromIndex += state.shardsFromIndex;
    perfTotals.shardsParsed += state.shardsParsed;
  }
  const performance: PerformanceStats = { ...perfTotals, totalMs: Date.now() - startedAt };

  // Verbatim raw records: index hits hold reconstructed records, so for the
  // (few) matched shards, re-stream once and swap in the exact source rows.
  if (ds.providerIndex.enabled && found.length > 0) {
    const byShard = new Map<string, ScannedRecord[]>();
    for (const rec of found) {
      const arr = byShard.get(rec.sourceUrl) ?? [];
      arr.push(rec);
      byShard.set(rec.sourceUrl, arr);
    }
    for (const [url, recs] of byShard) {
      const filePath = ds.cache.filePathForUrl(url);
      const release = await ds.cache.acquireLease(filePath);
      try {
        const wanted = new Set(recs.map((r) => `${r.provider.kind}\u0000${r.provider.recordType}`));
        for await (const raw of streamJsonArray(filePath)) {
          const prov = normalizeProvider(raw, recs[0]!.provider.kind);
          if (!prov || prov.npi !== npi) continue;
          if (!wanted.has(`${prov.kind}\u0000${prov.recordType}`)) continue;
          const idxFound = found.findIndex(
            (r) => r.sourceUrl === url && r.provider.kind === prov.kind && r.provider.recordType === prov.recordType,
          );
          if (idxFound >= 0) {
            found[idxFound] = { ...found[idxFound]!, provider: prov };
          }
        }
      } catch (err) {
        errors.push({ url, error: `raw extraction failed: ${err instanceof Error ? err.message : String(err)}` });
      } finally {
        release();
      }
    }
  }

  const cappedEither =
    (params.maxShardsToCheck !== undefined &&
      params.maxShardsToCheck !== null &&
      (idx.manifest.individualUrls.length > params.maxShardsToCheck ||
        idx.manifest.facilityShardUrls.length > params.maxShardsToCheck)) ||
    false;
  const completeness: Completeness = geoCompleteness ??
    (totalCheckedOk === 0
      ? {
          status: "unavailable",
          reason: "No provider/facility shard could be retrieved and parsed (see errors).",
          shardsChecked: 0,
          shardsSelected: filesChecked.length,
          shardsTotal: totalCandidates,
        }
      : cappedEither
        ? {
            status: "partial",
            reason: `Scan capped at max_shards_to_check=${params.maxShardsToCheck} shard(s) per category; unchecked shards may also contain this NPI.`,
            shardsChecked: totalCheckedOk,
            shardsSelected: filesChecked.length,
            shardsTotal: totalCandidates,
          }
        : errors.length > 0
          ? {
              status: "partial",
              reason: `${errors.length} shard(s) failed to download or parse (see errors); unchecked shards may also contain this NPI.`,
              shardsChecked: totalCheckedOk,
              shardsSelected: filesChecked.length,
              shardsTotal: totalCandidates,
            }
          : {
              status: "complete",
              shardsChecked: totalCheckedOk,
              shardsSelected: filesChecked.length,
              shardsTotal: totalCandidates,
            });

  if (found.length === 0) {
    const exhaustive = completeness.status === "complete";
    return {
      status: completeness.status === "unavailable" ? "unavailable" : "not_found",
      npi,
      completeness,
      disclaimer: PARTICIPATION_DISCLAIMER,
      message: skipLegacy && geoCoverage
        ? `No record for NPI ${npi} in the local geographic database covering ${geoCoverage.location?.label ?? "the requested area"}. ` +
          "The provider may exist outside that geographic coverage or under a different record; this does not prove absence from the full index."
        : exhaustive
        ? `No record for NPI ${npi} in any provider/facility shard listed in the official index. ` +
          "This establishes absence from the checked Ambetter files only; it does not by itself prove " +
          "anything beyond those files (confirm with the plan/provider)."
        : `No record for NPI ${npi} in the shards actually checked (${completeness.reason ?? "partial coverage"}). ` +
          "This is NOT proof the provider is absent from the full index or out of network.",
      files_checked: filesChecked,
      errors,
      index_errors: indexErrors.length > 0 ? indexErrors : undefined,
      performance,
      geographic_coverage: geoCoverage ?? undefined,
      search_scope: skipLegacy ? "local_geographic_database" : "nationwide_shard_scan",
      plan_filter: planFilterOf(requestedHios, params.year ?? null, params.planId),
      scan: { records_seen: recordsSeen, records_skipped_no_npi: recordsSkippedNoNpi },
      freshness,
    };
  }

  // Aggregate addresses/plans across matched records, de-duplicated by
  // provider identity + location/plan key (never by name alone).
  const allPlans: PlanParticipation[] = [];
  const planKey = (p: PlanParticipation) => `${p.planId}\u0000${p.networkTier ?? ""}`;
  const seenPlans = new Map<string, PlanParticipation>();
  for (const rec of found) {
    for (const pl of rec.provider.plans) {
      const prev = seenPlans.get(planKey(pl));
      if (prev) prev.years = [...new Set([...prev.years, ...pl.years])].sort((a, b) => a - b);
      else {
        const copy = { ...pl, years: [...pl.years] };
        seenPlans.set(planKey(pl), copy);
        allPlans.push(copy);
      }
    }
  }
  const addrSeen = new Set<string>();
  const allAddresses: Record<string, unknown>[] = [];
  for (const rec of found) {
    for (const a of addressesToJson(rec.provider, rec.sourceUrl)) {
      const key = `${rec.provider.kind}\u0000${rec.provider.recordType}\u0000${(a as { address: string | null }).address}|${(a as { address_2: string | null }).address_2}|${(a as { city: string | null }).city}|${(a as { zip: string | null }).zip}`;
      if (addrSeen.has(key)) continue;
      addrSeen.add(key);
      allAddresses.push(a);
    }
  }

  return {
    status: "ok",
    npi,
    completeness,
    providers: found.map((rec) => ({
      ...providerToJson(rec.provider, rec.sourceUrl, rec.downloadedAt),
      addresses: addressesToJson(rec.provider, rec.sourceUrl),
      plans: rec.provider.plans.map(planToJson),
      missing_fields: missingFields(rec.provider),
    })),
    addresses: allAddresses,
    plans: allPlans.map(planToJson),
    plan_participation: participationAssessment(allPlans, requestedHios, params.year ?? null, params.planId),
    plan_filter: planFilterOf(requestedHios, params.year ?? null, params.planId),
    disclaimer: PARTICIPATION_DISCLAIMER,
    source_records: found.map((rec) => ({
      source_url: rec.sourceUrl,
      fetched_at: rec.downloadedAt,
      last_updated_on: rec.provider.lastUpdatedOn,
      record: rec.provider.raw,
    })),
    files_checked: filesChecked,
    errors,
    index_errors: indexErrors.length > 0 ? indexErrors : undefined,
    performance,
    geographic_coverage: geoCoverage ?? undefined,
    search_scope: skipLegacy ? "local_geographic_database" : "nationwide_shard_scan",
    ...(skipLegacy
      ? {
          source_note:
            "Served from the local geographic database (built from the shard in source_records[].source_url; " +
            "the raw file was deleted after ingestion, so the record shown is the normalized local copy).",
        }
      : {}),
    scan: { records_seen: recordsSeen, records_skipped_no_npi: recordsSkippedNoNpi },
    freshness,
  };
}

/** Operation-tracked wrapper (see executeSearch). */
export async function getProvider(ds: AmbetterDataSource, params: GetProviderParams): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  ds.beginOperation();
  try {
    const res = await getProviderInner(ds, params);
    const perf = res.performance as PerformanceStats | undefined;
    if (perf) perf.totalMs = Date.now() - startedAt;
    return res;
  } finally {
    ds.endOperation();
    await ds.cleanupCache().catch(() => undefined);
  }
}
