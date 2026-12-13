/**
 * SQLite normalized provider index — the second-level parsed-data cache.
 *
 * Raw shards remain the source of truth in the temporary file cache. This
 * index stores *normalized* records only (no raw JSON blobs), keyed by the
 * shard URL + SHA-256 checksum of the raw file they were built from:
 *
 * - A shard is (re)built only when its checksum differs from the index row
 *   (new download, upstream change, or first use). Unchanged shards are
 *   queried directly in SQL — no re-parsing.
 * - Search semantics are preserved: the SQL in queryMatches() mirrors the
 *   record-level filters (name/specialty substring, same-address location
 *   conditions, exact HIOS+year via json_each). Completeness (complete /
 *   partial / unavailable) is computed by the caller from shard counts,
 *   unchanged by whether answers came from SQL or a fresh parse.
 * - Storage is configurable (AMBETTER_INDEX_DB_PATH, default
 *   <cacheDir>/index/providers.sqlite) and TTL-managed with the raw cache:
 *   ds.cleanupCache() prunes index rows whose shard URL is no longer in
 *   the raw cache (and never while a search operation is active).
 * - Uses Node's built-in node:sqlite (requires Node >= 22.13; see
 *   package.json engines). If it is unavailable the index stays disabled
 *   and searches fall back to streaming parses — correctness unaffected.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";

import type { CacheEntry } from "./cache.js";
import type {
  LocatedAddress,
  NormalizedProvider,
  PlanParticipation,
  ProviderKind,
} from "../types/ambetter.js";

interface Stmt {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}
interface Db {
  exec(sql: string): void;
  prepare(sql: string): Stmt;
  close(): void;
}

export interface ShardIndexRow {
  url: string;
  checksum: string | null;
  downloadedAt: string;
  indexedAt: string;
  recordCount: number;
  skippedNoNpi: number;
}

export interface MatchQuery {
  name?: string | null;
  npi?: string | null;
  zipCode?: string | null;
  city?: string | null;
  state?: string | null;
  specialtyTerm?: string | null;
  facilityType?: string | null;
  requestedHios?: string | null;
  year?: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS index_shards (
  url TEXT PRIMARY KEY,
  checksum TEXT,
  downloaded_at TEXT NOT NULL,
  indexed_at TEXT NOT NULL,
  record_count INTEGER NOT NULL,
  skipped_no_npi INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS providers (
  npi TEXT NOT NULL,
  kind TEXT NOT NULL,
  record_type TEXT NOT NULL,
  shard_url TEXT NOT NULL,
  display_name TEXT,
  first_name TEXT, middle_name TEXT, last_name TEXT,
  facility_name TEXT, group_name TEXT,
  credentials TEXT, accepting TEXT, gender TEXT,
  languages_json TEXT NOT NULL DEFAULT '[]',
  specialties_json TEXT NOT NULL DEFAULT '[]',
  facility_types_json TEXT NOT NULL DEFAULT '[]',
  last_updated_on TEXT,
  PRIMARY KEY (npi, kind, record_type, shard_url)
);
CREATE TABLE IF NOT EXISTS addresses (
  npi TEXT NOT NULL, kind TEXT NOT NULL, record_type TEXT NOT NULL, shard_url TEXT NOT NULL,
  address TEXT, address_2 TEXT, city TEXT, state TEXT, zip_code TEXT, phone TEXT,
  latitude REAL, longitude REAL
);
CREATE TABLE IF NOT EXISTS plans (
  npi TEXT NOT NULL, kind TEXT NOT NULL, record_type TEXT NOT NULL, shard_url TEXT NOT NULL,
  plan_id TEXT NOT NULL, plan_id_type TEXT, network_tier TEXT, years_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_providers_display ON providers(display_name);
CREATE INDEX IF NOT EXISTS idx_providers_npi ON providers(npi);
CREATE INDEX IF NOT EXISTS idx_providers_shard ON providers(shard_url);
CREATE INDEX IF NOT EXISTS idx_addresses_shard ON addresses(shard_url);
CREATE INDEX IF NOT EXISTS idx_addresses_npi ON addresses(npi, kind, record_type);
CREATE INDEX IF NOT EXISTS idx_addresses_state ON addresses(state);
CREATE INDEX IF NOT EXISTS idx_addresses_zip ON addresses(zip_code);
CREATE INDEX IF NOT EXISTS idx_addresses_city ON addresses(city);
CREATE INDEX IF NOT EXISTS idx_plans_shard ON plans(shard_url);
CREATE INDEX IF NOT EXISTS idx_plans_hios ON plans(plan_id);
CREATE INDEX IF NOT EXISTS idx_plans_npi ON plans(npi, kind, record_type);
`;

function escapeLike(term: string): string {
  return term.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

export class ProviderIndex {
  readonly dbPath: string;
  private db: Db | null = null;
  private logger?: (m: string) => void;

  constructor(dbPath: string, logger?: (m: string) => void) {
    this.dbPath = dbPath;
    this.logger = logger;
  }

  get enabled(): boolean {
    return this.db !== null;
  }

  async open(): Promise<void> {
    try {
      const mod = (await import("node:sqlite")) as {
        DatabaseSync: new (p: string) => Db;
      };
      mkdirSync(path.dirname(this.dbPath), { recursive: true });
      this.db = new mod.DatabaseSync(this.dbPath);
      this.db.exec("PRAGMA journal_mode=WAL");
      this.db.exec("PRAGMA busy_timeout=30000");
      this.db.exec("PRAGMA synchronous=NORMAL");
      this.db.exec(SCHEMA);
    } catch (err) {
      this.db = null;
      this.logger?.(
        `SQLite index unavailable (${err instanceof Error ? err.message : String(err)}); falling back to streaming parses`,
      );
    }
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  private requireDb(): Db {
    if (!this.db) throw new Error("SQLite provider index is not open");
    return this.db;
  }

  getShard(url: string): ShardIndexRow | null {
    const db = this.requireDb();
    const r = db
      .prepare("SELECT url, checksum, downloaded_at, indexed_at, record_count, skipped_no_npi FROM index_shards WHERE url=?")
      .get(url);
    if (!r) return null;
    return {
      url: String(r.url),
      checksum: r.checksum === null || r.checksum === undefined ? null : String(r.checksum),
      downloadedAt: String(r.downloaded_at),
      indexedAt: String(r.indexed_at),
      recordCount: Number(r.record_count),
      skippedNoNpi: Number(r.skipped_no_npi),
    };
  }

  isIndexed(url: string, checksum: string | null): boolean {
    if (!checksum || !this.db) return false;
    const row = this.getShard(url);
    return row !== null && row.checksum === checksum;
  }

  /**
   * (Re)build one shard's index rows from a stream of normalized records,
   * in a single transaction. On any failure the previous shard rows (if
   * any) are kept and the error propagates to the caller's fallback.
   */
  async buildShard(
    url: string,
    entry: Pick<CacheEntry, "checksumSha256" | "downloadedAt">,
    records: AsyncIterable<NormalizedProvider>,
    skippedNoNpi: () => number,
  ): Promise<{ recordCount: number }> {
    const db = this.requireDb();
    const insProvider = db.prepare(
      `INSERT OR REPLACE INTO providers(npi,kind,record_type,shard_url,display_name,first_name,
         middle_name,last_name,facility_name,group_name,credentials,accepting,gender,
         languages_json,specialties_json,facility_types_json,last_updated_on)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const insAddr = db.prepare(
      `INSERT INTO addresses(npi,kind,record_type,shard_url,address,address_2,city,state,
         zip_code,phone,latitude,longitude) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const insPlan = db.prepare(
      `INSERT INTO plans(npi,kind,record_type,shard_url,plan_id,plan_id_type,network_tier,years_json)
       VALUES(?,?,?,?,?,?,?,?)`,
    );
    const delProvider = db.prepare("DELETE FROM providers WHERE shard_url=?");
    const delAddr = db.prepare("DELETE FROM addresses WHERE shard_url=?");
    const delPlan = db.prepare("DELETE FROM plans WHERE shard_url=?");
    const insShard = db.prepare(
      `INSERT OR REPLACE INTO index_shards(url,checksum,downloaded_at,indexed_at,record_count,skipped_no_npi)
       VALUES(?,?,?,?,?,?)`,
    );

    let recordCount = 0;
    db.exec("BEGIN IMMEDIATE");
    try {
      delProvider.run(url);
      delAddr.run(url);
      delPlan.run(url);
      for await (const p of records) {
        insProvider.run(
          p.npi, p.kind, p.recordType, url, p.displayName, p.firstName, p.middleName, p.lastName,
          p.facilityName, p.groupName, p.credentials, p.accepting, p.gender,
          JSON.stringify(p.languages), JSON.stringify(p.specialties),
          JSON.stringify(p.facilityTypes), p.lastUpdatedOn,
        );
        for (const a of p.addresses) {
          insAddr.run(p.npi, p.kind, p.recordType, url, a.address, a.address2, a.city, a.state,
            a.zip, a.phone, a.latitude, a.longitude);
        }
        for (const pl of p.plans) {
          insPlan.run(p.npi, p.kind, p.recordType, url, pl.planId, pl.planIdType, pl.networkTier,
            JSON.stringify(pl.years));
        }
        recordCount++;
      }
      insShard.run(url, entry.checksumSha256, entry.downloadedAt, new Date().toISOString(), recordCount, skippedNoNpi());
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // No transaction active (e.g. BEGIN failed); nothing to roll back.
      }
      throw err;
    }
    return { recordCount };
  }

  private reconstruct(kind: ProviderKind, shardUrl: string, r: Record<string, unknown>): NormalizedProvider {
    const db = this.requireDb();
    const npi = String(r.npi);
    const recordType = String(r.record_type);
    const addrRows = db
      .prepare("SELECT * FROM addresses WHERE npi=? AND kind=? AND record_type=? AND shard_url=? ORDER BY state, city, zip_code, address")
      .all(npi, kind, recordType, shardUrl);
    const planRows = db
      .prepare("SELECT plan_id, plan_id_type, network_tier, years_json FROM plans WHERE npi=? AND kind=? AND record_type=? AND shard_url=? ORDER BY plan_id")
      .all(npi, kind, recordType, shardUrl);
    const addresses: LocatedAddress[] = addrRows.map((a) => ({
      address: (a.address as string | null) ?? null,
      address2: (a.address_2 as string | null) ?? null,
      city: (a.city as string | null) ?? null,
      state: (a.state as string | null) ?? null,
      zip: (a.zip_code as string | null) ?? null,
      phone: (a.phone as string | null) ?? null,
      latitude: a.latitude === null || a.latitude === undefined ? null : Number(a.latitude),
      longitude: a.longitude === null || a.longitude === undefined ? null : Number(a.longitude),
      dedupeKey: "",
    }));
    const plans: PlanParticipation[] = planRows.map((pl) => ({
      planId: String(pl.plan_id),
      planIdType: (pl.plan_id_type as string | null) ?? null,
      networkTier: (pl.network_tier as string | null) ?? null,
      years: JSON.parse(String(pl.years_json ?? "[]")) as number[],
    }));
    const nameParts = {
      first: (r.first_name as string | null) ?? null,
      middle: (r.middle_name as string | null) ?? null,
      last: (r.last_name as string | null) ?? null,
    };
    const specialties = JSON.parse(String(r.specialties_json ?? "[]")) as string[];
    const facilityTypes = JSON.parse(String(r.facility_types_json ?? "[]")) as string[];
    const languages = JSON.parse(String(r.languages_json ?? "[]")) as string[];
    const raw: Record<string, unknown> = {
      type: recordType,
      npi,
      name: nameParts,
      facility_name: (r.facility_name as string | null) ?? null,
      group_name: (r.group_name as string | null) ?? null,
      specialty: specialties,
      facility_type: facilityTypes,
      accepting: (r.accepting as string | null) ?? null,
      gender: (r.gender as string | null) ?? null,
      languages,
      addresses: addresses.map((a) => ({
        address: a.address, address_2: a.address2, city: a.city, state: a.state,
        zip: a.zip, phone: a.phone,
        ...(a.latitude !== null ? { latitude: a.latitude } : {}),
        ...(a.longitude !== null ? { longitude: a.longitude } : {}),
      })),
      plans: plans.map((pl) => ({
        plan_id_type: pl.planIdType, plan_id: pl.planId, network_tier: pl.networkTier, years: pl.years,
      })),
      last_updated_on: (r.last_updated_on as string | null) ?? null,
    };
    return {
      npi,
      recordType,
      kind,
      displayName: (r.display_name as string | null) ?? null,
      firstName: nameParts.first,
      middleName: nameParts.middle,
      lastName: nameParts.last,
      facilityName: (r.facility_name as string | null) ?? null,
      groupName: (r.group_name as string | null) ?? null,
      credentials: (r.credentials as string | null) ?? null,
      accepting: (r.accepting as string | null) ?? null,
      gender: (r.gender as string | null) ?? null,
      languages,
      specialties,
      facilityTypes,
      lastUpdatedOn: (r.last_updated_on as string | null) ?? null,
      addresses,
      plans,
      raw,
    };
  }

  /** Providers in one shard matching the search filters (SQL-side). */
  queryMatches(url: string, kind: ProviderKind, q: MatchQuery): NormalizedProvider[] {
    const db = this.requireDb();
    const conds: string[] = ["p.shard_url = ?", "p.kind = ?"];
    const params: unknown[] = [url, kind];
    if (q.npi) {
      conds.push("p.npi = ?");
      params.push(q.npi.trim());
    }
    if (q.name?.trim()) {
      conds.push("LOWER(COALESCE(p.display_name,'')) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(q.name.trim().toLowerCase())}%`);
    }
    if (q.specialtyTerm?.trim()) {
      conds.push("LOWER(p.specialties_json) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(q.specialtyTerm.trim().toLowerCase())}%`);
    }
    if (q.facilityType?.trim()) {
      conds.push("LOWER(p.facility_types_json) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(q.facilityType.trim().toLowerCase())}%`);
    }
    if (q.zipCode || q.city || q.state) {
      conds.push(
        `EXISTS (SELECT 1 FROM addresses a
           WHERE a.shard_url = p.shard_url AND a.npi = p.npi AND a.kind = p.kind AND a.record_type = p.record_type
             AND (? IS NULL OR a.zip_code LIKE ? ESCAPE '\\')
             AND (? IS NULL OR LOWER(COALESCE(a.city,'')) LIKE ? ESCAPE '\\')
             AND (? IS NULL OR a.state = ?))`,
      );
      params.push(
        q.zipCode ? q.zipCode.trim().slice(0, 5) : null,
        q.zipCode ? `${escapeLike(q.zipCode.trim().slice(0, 5))}%` : null,
        q.city ? q.city.trim().toLowerCase() : null,
        q.city ? `%${escapeLike(q.city.trim().toLowerCase())}%` : null,
        q.state ? q.state.trim().toUpperCase() : null,
        q.state ? q.state.trim().toUpperCase() : null,
      );
    }
    if (q.requestedHios) {
      if (q.year !== undefined && q.year !== null) {
        conds.push(
          `EXISTS (SELECT 1 FROM plans pp, json_each(pp.years_json) y
             WHERE pp.shard_url = p.shard_url AND pp.npi = p.npi AND pp.kind = p.kind AND pp.record_type = p.record_type
               AND pp.plan_id = ? AND y.value = ?)`,
        );
        params.push(q.requestedHios, q.year);
      } else {
        conds.push(
          `EXISTS (SELECT 1 FROM plans pp
             WHERE pp.shard_url = p.shard_url AND pp.npi = p.npi AND pp.kind = p.kind AND pp.record_type = p.record_type
               AND pp.plan_id = ?)`,
        );
        params.push(q.requestedHios);
      }
    }
    const rows = db
      .prepare(`SELECT p.* FROM providers p WHERE ${conds.join(" AND ")} ORDER BY p.display_name`)
      .all(...params);
    return rows.map((r) => this.reconstruct(kind, url, r));
  }

  queryByNpi(url: string, npi: string): NormalizedProvider[] {
    const db = this.requireDb();
    const rows = db
      .prepare("SELECT * FROM providers WHERE shard_url=? AND npi=? ORDER BY kind, record_type")
      .all(url, npi.trim());
    return rows.map((r) => this.reconstruct(String(r.kind) as ProviderKind, url, r));
  }

  /** Delete index rows for shards no longer present in the raw cache. */
  prune(validShardUrls: ReadonlySet<string>): number {
    const db = this.requireDb();
    const rows = db.prepare("SELECT url FROM index_shards").all();
    const stale = rows.map((r) => String(r.url)).filter((u) => !validShardUrls.has(u));
    if (stale.length === 0) return 0;
    const delP = db.prepare("DELETE FROM providers WHERE shard_url=?");
    const delA = db.prepare("DELETE FROM addresses WHERE shard_url=?");
    const delPl = db.prepare("DELETE FROM plans WHERE shard_url=?");
    const delS = db.prepare("DELETE FROM index_shards WHERE url=?");
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const u of stale) {
        delP.run(u);
        delA.run(u);
        delPl.run(u);
        delS.run(u);
      }
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* no-op */
      }
      throw err;
    }
    return stale.length;
  }

  stats(): { shards: number; providers: number } {
    const db = this.requireDb();
    const shards = db.prepare("SELECT COUNT(*) AS n FROM index_shards").get();
    const providers = db.prepare("SELECT COUNT(*) AS n FROM providers").get();
    return { shards: Number(shards?.n ?? 0), providers: Number(providers?.n ?? 0) };
  }
}
