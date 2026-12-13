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
  type PlanParticipation,
  type ProviderKind,
} from "../types/ambetter.js";

export interface SearchParams {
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
  network_tier?: string | null;
  years?: number[];
  note: string;
}

export function participationAssessment(
  plans: PlanParticipation[],
  requestedHios: string | null,
  year: number | null | undefined,
): Participation {
  if (!requestedHios) {
    return {
      status: "not_evaluated",
      basis_plan_hios: null,
      note: "No plan was requested; provider_plans in the record are listed verbatim.",
    };
  }
  if (plans.length === 0) {
    return {
      status: "unknown",
      basis_plan_hios: requestedHios,
      note: "No plan participation rows are stored for this record.",
    };
  }
  for (const p of plans) {
    if (p.planId === requestedHios && (year === undefined || year === null || p.years.includes(year))) {
      return {
        status: "listed_for_plan",
        basis_plan_hios: requestedHios,
        network_tier: p.networkTier,
        years: p.years,
        note: "Source record lists this HIOS plan_id (and year, if requested).",
      };
    }
  }
  return {
    status: "not_listed_for_plan",
    basis_plan_hios: requestedHios,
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

function recordMatches(provider: NormalizedProvider, params: SearchParams, requestedHios: string | null): boolean {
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
        (!cityNeedle || (a.city ?? "").toLowerCase().includes(cityNeedle)) &&
        (!stateEq || a.state === stateEq),
    );
    if (!ok) return false;
  }
  if (requestedHios) {
    if (!participationFor(provider, requestedHios, params.year ?? null)) return false;
  }
  return true;
}

function planToJson(p: PlanParticipation): Record<string, unknown> {
  return { plan_id: p.planId, plan_id_type: p.planIdType, network_tier: p.networkTier, years: p.years };
}

function providerToJson(p: NormalizedProvider, sourceUrl: string, downloadedAt: string): Record<string, unknown> {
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

function addressesToJson(p: NormalizedProvider, sourceUrl: string): Record<string, unknown>[] {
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
  recordsSeen: number;
  recordsSkippedNoNpi: number;
  shardsOk: number;
}

async function scanSelection(
  ds: AmbetterDataSource,
  selection: ShardSelection,
  forceDownload: boolean,
  onRecord: (rec: ScannedRecord) => void,
): Promise<ScanState> {
  const state: ScanState = {
    filesChecked: [],
    errors: [],
    recordsSeen: 0,
    recordsSkippedNoNpi: 0,
    shardsOk: 0,
  };
  for (const url of selection.selected) {
    let res;
    try {
      res = await ds.ensureDataFile(url, { force: forceDownload });
    } catch (err) {
      state.errors.push({ url, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    state.filesChecked.push({
      url,
      cache: res.source,
      bytesDownloaded: res.bytesDownloaded,
      downloadedAt: res.entry.downloadedAt,
      sizeBytes: res.entry.sizeBytes,
    });
    const release = await ds.cache.acquireLease(res.entry.filePath);
    let shardOk = true;
    try {
      for await (const raw of streamJsonArray(res.entry.filePath)) {
        state.recordsSeen++;
        const provider = normalizeProvider(raw, selection.kind);
        if (!provider) {
          state.recordsSkippedNoNpi++;
          continue;
        }
        onRecord({ provider, sourceUrl: url, downloadedAt: res.entry.downloadedAt });
      }
    } catch (err) {
      shardOk = false;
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

export interface SearchResponse {
  status: string;
  completeness: Completeness;
  taxonomy_warning: Record<string, unknown> | null;
  plan_filter: { requested_hios: string; year: number | null } | null;
  disclaimer: string;
  count: number;
  total_count: number;
  limit: number;
  offset: number;
  matches: Record<string, unknown>[];
  files_checked: FileAccess[];
  errors: FileError[];
  scan: { records_seen: number; records_skipped_no_npi: number };
  freshness: Freshness;
  message?: string;
}

function freshnessOf(ds: AmbetterDataSource, idx: Awaited<ReturnType<AmbetterDataSource["getManifest"]>>): Freshness {
  return {
    indexUrl: idx.indexUrlUsed,
    indexRetrievedAt: idx.retrievedAt,
    indexFromCache: idx.fromCache,
    cacheDir: ds.config.cacheDir,
  };
}

export async function executeSearch(
  ds: AmbetterDataSource,
  kind: ProviderKind,
  params: SearchParams,
): Promise<SearchResponse> {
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
        plan_filter: requestedHios ? { requested_hios: requestedHios, year: params.year ?? null } : null,
        disclaimer: PARTICIPATION_DISCLAIMER,
        count: 0,
        total_count: 0,
        limit,
        offset,
        matches: [],
        files_checked: [],
        errors: [],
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
  const state = await scanSelection(ds, selection, params.forceDownload ?? false, (rec) => {
    const p = rec.provider;
    if (!recordMatches(p, params, requestedHios)) return;
    const distance = computeDistance(p, params);
    if (radiusActive && distance?.within_radius === false) return;
    const matchedEntries = p.plans.filter(
      (pl) => requestedHios && pl.planId === requestedHios && (params.year == null || pl.years.includes(params.year)),
    );
    const assessment = participationAssessment(p.plans, requestedHios, params.year ?? null);
    matches.push({
      ...providerToJson(p, rec.sourceUrl, rec.downloadedAt),
      addresses: addressesToJson(p, rec.sourceUrl),
      // Trimmed payload: only the matched plan entry. Full plans[] is
      // available via get_provider for a specific NPI.
      plans: matchedEntries.map(planToJson),
      matched_plan: matchedEntries.length > 0 ? planToJson(matchedEntries[0] as PlanParticipation) : null,
      plan_entry_count: p.plans.length,
      plan_ids_count: new Set(p.plans.map((pl) => pl.planId)).size,
      plan_participation: assessment,
      distance,
      missing_fields: missingFields(p),
    });
  });

  // Radius filtering already happened above, before pagination/slicing.
  matches.sort((a, b) => String(a.display_name ?? "").localeCompare(String(b.display_name ?? "")));
  const total = matches.length;
  const page = matches.slice(offset, offset + limit);
  const completeness = computeCompleteness(selection, state, kindLabel);

  await ds.cleanupCache().catch(() => undefined);

  return {
    status: completeness.status === "unavailable" ? "unavailable" : "ok",
    completeness,
    taxonomy_warning: taxonomyWarning,
    plan_filter: requestedHios ? { requested_hios: requestedHios, year: params.year ?? null } : null,
    disclaimer: PARTICIPATION_DISCLAIMER,
    count: page.length,
    total_count: total,
    limit,
    offset,
    matches: page,
    files_checked: state.filesChecked,
    errors: state.errors,
    scan: { records_seen: state.recordsSeen, records_skipped_no_npi: state.recordsSkippedNoNpi },
    freshness,
  };
}

export interface GetProviderParams {
  npi: string;
  planId?: string | null;
  year?: number | null;
  maxShardsToCheck?: number | null;
  forceDownload?: boolean;
}

export async function getProvider(ds: AmbetterDataSource, params: GetProviderParams): Promise<Record<string, unknown>> {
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
  let recordsSeen = 0;
  let recordsSkippedNoNpi = 0;
  let totalCandidates = 0;
  let totalCheckedOk = 0;

  for (const kind of ["individual", "facility"] as const) {
    const selection = selectShards(idx.manifest, kind, params.maxShardsToCheck ?? null);
    totalCandidates += selection.candidates.length;
    const state = await scanSelection(ds, selection, params.forceDownload ?? false, (rec) => {
      if (rec.provider.npi === npi) found.push(rec);
    });
    filesChecked.push(...state.filesChecked);
    errors.push(...state.errors);
    recordsSeen += state.recordsSeen;
    recordsSkippedNoNpi += state.recordsSkippedNoNpi;
    totalCheckedOk += state.shardsOk;
  }

  const cappedEither =
    (params.maxShardsToCheck !== undefined &&
      params.maxShardsToCheck !== null &&
      (idx.manifest.individualUrls.length > params.maxShardsToCheck ||
        idx.manifest.facilityShardUrls.length > params.maxShardsToCheck)) ||
    false;
  const completeness: Completeness =
    totalCheckedOk === 0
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
            };

  await ds.cleanupCache().catch(() => undefined);

  if (found.length === 0) {
    const exhaustive = completeness.status === "complete";
    return {
      status: completeness.status === "unavailable" ? "unavailable" : "not_found",
      npi,
      completeness,
      disclaimer: PARTICIPATION_DISCLAIMER,
      message: exhaustive
        ? `No record for NPI ${npi} in any provider/facility shard listed in the official index. ` +
          "This establishes absence from the checked Ambetter files only; it does not by itself prove " +
          "anything beyond those files (confirm with the plan/provider)."
        : `No record for NPI ${npi} in the shards actually checked (${completeness.reason ?? "partial coverage"}). ` +
          "This is NOT proof the provider is absent from the full index or out of network.",
      files_checked: filesChecked,
      errors,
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
    plan_participation: participationAssessment(allPlans, requestedHios, params.year ?? null),
    disclaimer: PARTICIPATION_DISCLAIMER,
    source_records: found.map((rec) => ({
      source_url: rec.sourceUrl,
      fetched_at: rec.downloadedAt,
      last_updated_on: rec.provider.lastUpdatedOn,
      record: rec.provider.raw,
    })),
    files_checked: filesChecked,
    errors,
    scan: { records_seen: recordsSeen, records_skipped_no_npi: recordsSkippedNoNpi },
    freshness,
  };
}
