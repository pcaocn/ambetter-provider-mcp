/**
 * Shared types for Ambetter/Centene source data and MCP search results.
 *
 * Live schema (verified against the official index and sampled shards):
 * each provider/facility shard is a top-level JSON array of records.
 * INDIVIDUAL: {type, npi, name{first,middle,last}, specialty[], accepting,
 *   gender, languages[], addresses[{address,address_2?,city,state,zip,phone}],
 *   plans[{plan_id_type:"HIOS-PLAN-ID", plan_id, network_tier, years[]}],
 *   last_updated_on}
 * FACILITY/GROUP: {type, npi, facility_name XOR group_name,
 *   facility_type[], addresses[], plans[], last_updated_on}
 * Absent from the source: NUCC taxonomy codes, credentials/degrees/board
 * certification, latitude/longitude. Nothing here invents those fields.
 */

export type ProviderKind = "individual" | "facility";

export interface LocatedAddress {
  address: string | null;
  address2: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  phone: string | null;
  latitude: number | null;
  longitude: number | null;
  dedupeKey: string;
}

export interface PlanParticipation {
  planId: string; // bare HIOS ID
  planIdType: string | null;
  networkTier: string | null;
  years: number[];
}

export interface NormalizedProvider {
  npi: string;
  recordType: string; // INDIVIDUAL | FACILITY | GROUP (source `type`, upper-cased)
  kind: ProviderKind;
  displayName: string | null;
  firstName: string | null;
  middleName: string | null;
  lastName: string | null;
  facilityName: string | null;
  groupName: string | null;
  /** null means absent from the source (never invented). */
  credentials: string | null;
  accepting: string | null;
  gender: string | null;
  languages: string[];
  specialties: string[];
  facilityTypes: string[];
  lastUpdatedOn: string | null;
  addresses: LocatedAddress[];
  plans: PlanParticipation[];
  /** Verbatim source record, preserved as downloaded. */
  raw: Record<string, unknown>;
}

export type CompletenessStatus = "complete" | "partial" | "unavailable";

export interface Completeness {
  status: CompletenessStatus;
  reason?: string;
  /** Shards actually checked. */
  shardsChecked: number;
  /** Shards selected for this search scope. */
  shardsSelected: number;
  /** All candidate shards in the category (index total). */
  shardsTotal: number;
}

export type CacheSource = "hit" | "miss" | "revalidated";

export interface FileAccess {
  url: string;
  cache: CacheSource;
  bytesDownloaded: number;
  downloadedAt: string;
  sizeBytes: number;
  /** SQLite index state for this shard: reused, freshly built, or failed (streamed fallback). */
  index?: "hit" | "built" | "failed";
}

export interface PerformanceStats {
  totalMs: number;
  downloadMs: number;
  parseMs: number;
  indexBuildMs: number;
  indexQueryMs: number;
  shardsFromIndex: number;
  shardsParsed: number;
}

export interface FileError {
  url: string;
  error: string;
}

export interface Freshness {
  indexUrl: string;
  indexRetrievedAt: string | null;
  indexFromCache: boolean;
  cacheDir: string;
}

export const PARTICIPATION_DISCLAIMER =
  "Directory presence and any plans[] entry come from the official Centene " +
  "machine-readable file. Confirm participation for the member's exact " +
  "plan variant with the plan before relying on it.";
