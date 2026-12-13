/**
 * Small sanitized fixtures + a mock `fetch` serving a fake Centene index.
 * No real upstream files are used in tests.
 */
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { dataDirsForProjectRoot, type AmbetterConfig } from "../src/config.js";
import { AmbetterDataSource } from "../src/ambetter/data-source.js";
import type { ZipDataset } from "../src/ambetter/geo-zip.js";

export const TARGET = "87226TX0060015";
export const OTHER_PLAN = "87226TX0060009";
export const INDEX_URL = "https://test.local/index.json";
export const PLANS_URL = "https://test.local/plans.json";

export function shardUrl(kind: "individual" | "facility", i: number): string {
  return `https://test.local/provider_${kind}_${i}_0_0_array.json`;
}

export function individual(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "INDIVIDUAL",
    npi: "1417164153",
    name: { first: "Wendy", middle: "A", last: "Chao" },
    specialty: ["Psychiatry & Neurology: Neurology"],
    accepting: "accepting",
    gender: "Female",
    languages: ["English"],
    addresses: [
      {
        address: "23610 Ih 10 W",
        address_2: "Ste 107",
        city: "San Antonio",
        state: "TX",
        zip: "78257",
        phone: "2109206599",
      },
    ],
    plans: [
      { plan_id_type: "HIOS-PLAN-ID", plan_id: TARGET, network_tier: "PREFERRED", years: [2027] },
      { plan_id_type: "HIOS-PLAN-ID", plan_id: OTHER_PLAN, network_tier: "PREFERRED", years: [2026, 2027] },
    ],
    last_updated_on: "2026-12-11",
    ...over,
  };
}

export function facility(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "FACILITY",
    npi: "1548118060",
    facility_name: "SCD FLORESVILLE",
    facility_type: ["DENTAL"],
    addresses: [
      {
        address: "1605 US Highway 181 N",
        city: "Floresville",
        state: "TX",
        zip: "78114",
        phone: "8303918200",
      },
    ],
    plans: [
      { plan_id_type: "HIOS-PLAN-ID", plan_id: TARGET, network_tier: "PREFERRED", years: [2027] },
    ],
    last_updated_on: "2026-12-11",
    ...over,
  };
}

export function plan(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    plan_id_type: "HIOS-PLAN-ID",
    plan_id: TARGET,
    marketing_name: "Streamlined VALUE Silver",
    years: [2027],
    network: [{ network_tier: "PREFERRED" }],
    last_updated_on: "2026-09-02",
    ...over,
  };
}

export interface MockUpstream {
  fetchFn: typeof fetch;
  calls: string[];
  getCount: (url: string) => number;
  failUrls: Set<string>;
  bodies: Map<string, string>;
  etagOverrides: Map<string, string>;
}

export interface MockOptions {
  individualShards?: Record<string, unknown>[][];
  facilityShards?: Record<string, unknown>[][];
  plans?: Record<string, unknown>[];
  delayMs?: number;
}

export function makeMockFetch(opts: MockOptions = {}): MockUpstream {
  const individualShards = opts.individualShards ?? [[individual()]];
  const facilityShards = opts.facilityShards ?? [[facility()]];
  const plans = opts.plans ?? [plan()];
  const bodies = new Map<string, string>();
  const providerUrls: string[] = [];
  individualShards.forEach((recs, i) => {
    const url = shardUrl("individual", i);
    providerUrls.push(url);
    bodies.set(url, JSON.stringify(recs));
  });
  facilityShards.forEach((recs, i) => {
    const url = shardUrl("facility", i);
    providerUrls.push(url);
    bodies.set(url, JSON.stringify(recs));
  });
  bodies.set(PLANS_URL, JSON.stringify(plans));
  const indexBody = JSON.stringify({
    provider_urls: providerUrls,
    formulary_urls: ["https://test.local/drugs-AMB-TX.json"],
    plan_urls: [PLANS_URL],
  });
  bodies.set(INDEX_URL, indexBody);

  const calls: string[] = [];
  const failUrls = new Set<string>();

  const etagOverrides = new Map<string, string>();
  const etagFor = (url: string) => etagOverrides.get(url) ?? `"${url.split("/").pop()}-v1"`;

  const fetchFn = (async (input: unknown, init?: RequestInit) => {
    const req = new Request(input as string | URL | Request, init);
    const url = req.url;
    calls.push(`${req.method} ${url}`);
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (failUrls.has(url)) {
      return new Response("server error", { status: 500 });
    }
    const body = bodies.get(url);
    if (body === undefined) return new Response("not found", { status: 404 });
    const etag = etagFor(url);
    if (req.headers.get("if-none-match") === etag) {
      return new Response(null, { status: 304, headers: { etag } });
    }
    const headers = {
      "content-type": "application/json",
      etag,
      "last-modified": "Mon, 01 Dec 2026 00:00:00 GMT",
      "content-length": String(new TextEncoder().encode(body).length),
    };
    if (req.method === "HEAD") return new Response(null, { status: 200, headers });
    return new Response(body, { status: 200, headers });
  }) as typeof fetch;

  return {
    fetchFn,
    calls,
    getCount: (url: string) => calls.filter((c) => c === `GET ${url}`).length,
    failUrls,
    bodies,
    etagOverrides,
  };
}

export async function makeDataSource(
  fetchFn: typeof fetch,
  opts: { zipDataset?: ZipDataset; nowFn?: () => number; maxCacheBytes?: number; maxConcurrentDownloads?: number } = {},
): Promise<AmbetterDataSource> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ambetter-test-"));
  const config: AmbetterConfig = {
    ...dataDirsForProjectRoot(root),
    indexUrl: INDEX_URL,
    indexTtlSeconds: 3600,
    dataTtlSeconds: 3600,
    maxConcurrentDownloads: opts.maxConcurrentDownloads ?? 2,
    requestTimeoutMs: 5000,
    freshnessDays: 7,
    shardsPerJob: 5,
    ...(opts.maxCacheBytes !== undefined ? { maxCacheBytes: opts.maxCacheBytes } : {}),
  };
  const ds = new AmbetterDataSource(config, {
    fetchFn,
    logger: () => undefined,
    geoZipDataset: opts.zipDataset,
    geoNowFn: opts.nowFn,
  });
  await ds.init();
  return ds;
}

/** Expire a cache entry in place (metadata rewrite) to force revalidation. */
export async function expireEntry(ds: AmbetterDataSource, url: string): Promise<void> {
  const entry = await ds.cache.readEntry(url);
  if (!entry) throw new Error(`no cache entry for ${url}`);
  entry.expiresAt = new Date(0).toISOString();
  await ds.cache.writeEntry(entry);
}
