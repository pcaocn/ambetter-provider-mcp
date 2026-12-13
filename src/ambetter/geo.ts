/**
 * Distance helpers.
 *
 * The Centene source records contain NO latitude/longitude (verified on
 * live shards), so true mileage usually cannot be computed from the source
 * data. This module provides:
 * - haversineMiles() -- used when provider coordinates exist in a record
 *   and the caller supplies reference coordinates;
 * - zipProximityTier() -- an honest fallback based only on ZIP codes,
 *   always reported as basis "zip_prefix_fallback" with distanceMiles null.
 * Miles are never fabricated from ZIP prefixes.
 */

const ZIP5_RE = /^(\d{5})/;

export function zip5(value: string | null | undefined): string | null {
  if (!value) return null;
  const m = ZIP5_RE.exec(value.trim());
  return m ? (m[1] as string) : null;
}

export function haversineMiles(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = 3958.7613; // Earth radius, miles
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dphi = ((lat2 - lat1) * Math.PI) / 180;
  const dlmb = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dphi / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dlmb / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

export type ZipTier = "exact_zip" | "same_zip3" | "different_zip3";

/** 'exact_zip' | 'same_zip3' | 'different_zip3' | null (unknown). */
export function zipProximityTier(
  referenceZip: string | null | undefined,
  candidateZip: string | null | undefined,
): ZipTier | null {
  const ref = zip5(referenceZip);
  const cand = zip5(candidateZip);
  if (!ref || !cand) return null;
  if (ref === cand) return "exact_zip";
  if (ref.slice(0, 3) === cand.slice(0, 3)) return "same_zip3";
  return "different_zip3";
}

/**
 * Tier ordering when a caller asks for a radius but only ZIP data exists:
 * exact ZIP always passes; same ZIP3 passes only for generous radii
 * (>=25 mi is still a guess about geography, so it is reported, never hidden).
 */
export const ZIP3_FALLBACK_MIN_RADIUS_MILES = 25.0;

export function zipTierWithinRadius(tier: ZipTier | null, radiusMiles: number | null): boolean | null {
  if (tier === null) return null;
  if (tier === "exact_zip") return true;
  if (tier === "same_zip3") return (radiusMiles ?? 0) >= ZIP3_FALLBACK_MIN_RADIUS_MILES;
  return false;
}
