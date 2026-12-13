/**
 * Normalization of raw Centene provider/facility records.
 *
 * Absent from the source everywhere sampled: taxonomy codes, credentials /
 * degrees / board certification, latitude/longitude. Normalizers record
 * those as *missing* (null), never invented.
 */
import { normalizeHios } from "./manifest.js";
import type {
  LocatedAddress,
  NormalizedProvider,
  PlanParticipation,
  ProviderKind,
} from "../types/ambetter.js";

const WS_RE = /\s+/g;
const NONALNUM_RE = /[^a-z0-9]+/g;

function clean(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(WS_RE, " ").trim();
  return text ? text : null;
}

function strList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const v of value) {
    const t = clean(v);
    if (t) out.push(t);
  }
  return out;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function floatOrNull(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return value !== null && value !== undefined && value !== "" && Number.isFinite(n) ? n : null;
}

export function dedupeKey(address: string | null, address2: string | null, city: string | null, state: string | null, zip: string | null): string {
  const norm = (s: string | null): string => (s ?? "").toLowerCase().replace(NONALNUM_RE, " ").trim();
  return `${norm(address)}|${norm(address2)}|${norm(city)}|${(state ?? "").toUpperCase()}|${(zip ?? "").slice(0, 5)}`;
}

function normalizeAddresses(record: Record<string, unknown>): LocatedAddress[] {
  const out: LocatedAddress[] = [];
  const seen = new Set<string>();
  const list = Array.isArray(record.addresses) ? record.addresses : [];
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const address = clean(e.address);
    const address2 = clean(e.address_2);
    const city = clean(e.city);
    const stateRaw = clean(e.state);
    const state = stateRaw ? stateRaw.toUpperCase() : null;
    const zip = clean(e.zip);
    // Current schema has no coordinates; accept common future keys if present.
    const latitude = floatOrNull(e.latitude ?? e.lat);
    const longitude = floatOrNull(e.longitude ?? e.lng ?? e.lon);
    const key = dedupeKey(address, address2, city, state, zip);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      address,
      address2,
      city,
      state,
      zip,
      phone: clean(e.phone),
      latitude,
      longitude,
      dedupeKey: key,
    });
  }
  return out;
}

/** One entry per (HIOS plan, tier), years merged across duplicate entries. */
export function normalizePlans(record: Record<string, unknown>): PlanParticipation[] {
  const merged = new Map<string, PlanParticipation>();
  const order: string[] = [];
  const list = Array.isArray(record.plans) ? record.plans : [];
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const hios = normalizeHios(typeof e.plan_id === "string" ? e.plan_id : null);
    if (!hios) continue;
    const tier = clean(e.network_tier);
    const yearsRaw = Array.isArray(e.years) ? e.years : [];
    const years = yearsRaw
      .filter((y) => /^\d+$/.test(String(y)))
      .map((y) => Number(y));
    const key = `${hios}\u0000${tier ?? ""}`;
    const prev = merged.get(key);
    if (prev) {
      prev.years = [...new Set([...prev.years, ...years])].sort((a, b) => a - b);
      prev.planIdType ??= clean(e.plan_id_type);
      continue;
    }
    merged.set(key, {
      planId: hios,
      planIdType: clean(e.plan_id_type),
      networkTier: tier,
      years: [...new Set(years)],
    });
    order.push(key);
  }
  return order.map((k) => merged.get(k) as PlanParticipation);
}

function credentialsFrom(record: Record<string, unknown>): string | null {
  for (const key of ["credentials", "credential", "degree", "suffix"]) {
    const v = clean(record[key]);
    if (v) return v;
  }
  const name = asRecord(record.name);
  for (const key of ["credentials", "credential", "degree", "suffix", "prefix", "title"]) {
    const v = clean(name[key]);
    if (v) return v;
  }
  return null;
}

/**
 * Normalize one raw record. Returns null when the record has no NPI (such
 * rows are counted by callers, never silently dropped into results).
 * `shardKind` comes from URL classification; the record's own `type` wins
 * when present and recognizable.
 */
export function normalizeProvider(record: unknown, shardKind: ProviderKind): NormalizedProvider | null {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return null;
  const rec = record as Record<string, unknown>;
  const npi = clean(rec.npi);
  if (!npi) return null;

  const typeClean = clean(rec.type);
  let recordType = typeClean ? typeClean.toUpperCase() : "";
  if (shardKind === "individual" && !recordType) recordType = "INDIVIDUAL";
  if (shardKind === "facility" && recordType !== "FACILITY" && recordType !== "GROUP") {
    recordType = recordType || "FACILITY";
  }

  const name = asRecord(rec.name);
  const first = clean(name.first);
  const middle = clean(name.middle);
  const last = clean(name.last);
  let displayName: string | null;
  if (first || last) {
    const parts = [first, middle ? `${middle.charAt(0)}.` : null, last].filter(
      (p): p is string => Boolean(p),
    );
    displayName = parts.join(" ") || null;
  } else {
    displayName = clean(rec.facility_name) ?? clean(rec.group_name);
  }

  return {
    npi,
    recordType,
    kind: shardKind,
    displayName,
    firstName: first,
    middleName: middle,
    lastName: last,
    facilityName: clean(rec.facility_name),
    groupName: clean(rec.group_name),
    credentials: credentialsFrom(rec),
    accepting: clean(rec.accepting),
    gender: clean(rec.gender),
    languages: strList(rec.languages),
    specialties: strList(rec.specialty),
    facilityTypes: strList(rec.facility_type),
    lastUpdatedOn: clean(rec.last_updated_on),
    addresses: normalizeAddresses(rec),
    plans: normalizePlans(rec),
    raw: rec,
  };
}

export function participationFor(
  provider: NormalizedProvider,
  hiosPlanId: string,
  year?: number | null,
): PlanParticipation | null {
  for (const p of provider.plans) {
    if (p.planId === hiosPlanId && (year === undefined || year === null || p.years.includes(year))) {
      return p;
    }
  }
  return null;
}

/**
 * Fields absent from the source record -- surfaced explicitly so a blank
 * never masquerades as a verified negative.
 */
export function missingFields(provider: NormalizedProvider): string[] {
  const missing: string[] = [];
  if (provider.credentials === null) missing.push("credentials");
  missing.push("taxonomy_code"); // source carries specialty text only
  const anyCoords = provider.addresses.some((a) => a.latitude !== null && a.longitude !== null);
  if (!anyCoords) missing.push("latitude_longitude");
  if (provider.kind === "facility") missing.push("specialty", "accepting_status");
  if (provider.addresses.length === 0) missing.push("practice_address");
  return missing;
}
