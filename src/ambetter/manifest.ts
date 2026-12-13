/**
 * Parsing and classification of the official Centene CMS data index.
 *
 * The index at the configured URL is the *only* source of shard URLs.
 * Nothing here hardcodes individual provider/facility shard URLs, counts,
 * or assumes a shard's geographic coverage from its filename: the live
 * index carries no partition metadata, so shard selection (see
 * file-selector.ts) must treat every shard in a category as a candidate
 * unless the caller explicitly caps the scan (a partial search).
 */

export class SchemaError extends Error {
  readonly category = "schema";
  constructor(message: string) {
    super(message);
    this.name = "SchemaError";
  }
}

export type ShardKind = "individual" | "facility" | "formulary" | "plan" | "other";

export interface Manifest {
  sourceUrl: string;
  providerUrls: string[];
  facilityUrls: string[];
  formularyUrls: string[];
  planUrls: string[];
  otherUrls: string[];
  individualUrls: string[];
  facilityShardUrls: string[];
  /** provider_urls + facility_urls, de-duplicated, order preserved. */
  allProviderUrls: string[];
}

export function classifyUrl(url: string): ShardKind {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url;
  }
  const name = (pathname.split("/").pop() ?? "").toLowerCase();
  if (name.includes("individual")) return "individual";
  if (name.includes("facility")) return "facility";
  if (name.includes("drug") || name.includes("formular")) return "formulary";
  if (name.includes("plan")) return "plan";
  return "other";
}

function strList(data: Record<string, unknown>, key: string, required: boolean): string[] {
  const value = data[key];
  if (value === undefined || value === null) {
    if (required) {
      throw new SchemaError(
        `Ambetter index schema error: required key "${key}" is missing; ` +
          `the upstream index shape may have changed (keys present: ${Object.keys(data).join(", ")})`,
      );
    }
    return [];
  }
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new SchemaError(`Ambetter index schema error: key "${key}" must be a list of URL strings`);
  }
  return value as string[];
}

export function parseManifest(data: unknown, sourceUrl: string): Manifest {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new SchemaError("Ambetter index schema error: manifest root must be a JSON object");
  }
  const obj = data as Record<string, unknown>;
  const providerUrls = strList(obj, "provider_urls", true);
  if (providerUrls.length === 0) {
    throw new SchemaError('Ambetter index schema error: "provider_urls" is empty; cannot select any data files');
  }
  const facilityUrls = strList(obj, "facility_urls", false);
  const formularyUrls = strList(obj, "formulary_urls", false);
  const planUrls = strList(obj, "plan_urls", false);

  const seen = new Set<string>();
  const allProviderUrls: string[] = [];
  for (const u of [...providerUrls, ...facilityUrls]) {
    if (!seen.has(u)) {
      seen.add(u);
      allProviderUrls.push(u);
    }
  }
  const known = new Set(["provider_urls", "facility_urls", "formulary_urls", "plan_urls"]);
  const otherUrls: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (known.has(k) || !Array.isArray(v)) continue;
    for (const item of v) if (typeof item === "string") otherUrls.push(item);
  }
  return {
    sourceUrl,
    providerUrls,
    facilityUrls,
    formularyUrls,
    planUrls,
    otherUrls,
    individualUrls: allProviderUrls.filter((u) => classifyUrl(u) === "individual"),
    facilityShardUrls: allProviderUrls.filter((u) => classifyUrl(u) === "facility"),
    allProviderUrls,
  };
}

const HIOS_RE = /^(\d{5}[A-Z]{2}\d{7})(?:-\d+)?$/i;

/**
 * Normalize a member-facing plan code or HIOS ID to the bare HIOS ID.
 * Member codes look like '87226TX0060015-06'; provider records and
 * plans.json use the bare HIOS ID '87226TX0060015'. Returns null for empty
 * input; passes through (upper-cased) anything unrecognized so callers can
 * still match it literally and report it.
 */
export function normalizeHios(planId: string | null | undefined): string | null {
  if (!planId) return null;
  const value = planId.trim().toUpperCase();
  if (!value) return null;
  const m = HIOS_RE.exec(value);
  return m ? (m[1] as string) : value;
}

/**
 * Ordered index URLs to try. The published index host
 * (apitest.centene.com) did not resolve from the development machine while
 * the production host (api.centene.com), which serves every URL *inside*
 * the manifest, did. On failure we retry the same path on the production
 * host. Shard URLs themselves are never rewritten.
 */
export function fallbackIndexUrls(indexUrl: string): string[] {
  const urls = [indexUrl];
  try {
    const parsed = new URL(indexUrl);
    if (parsed.hostname === "apitest.centene.com") {
      parsed.hostname = "api.centene.com";
      urls.push(parsed.toString());
    }
  } catch {
    // loadConfig validates the URL; ignore here and let fetch report it.
  }
  return urls;
}
