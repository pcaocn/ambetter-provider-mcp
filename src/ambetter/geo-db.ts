/**
 * Persistent geographic SQLite database (the local search index).
 *
 * This is a locally maintained search index built from Ambetter's official
 * files — not an authoritative replacement for the source data. Only
 * geographically relevant normalized records are retained; raw shard files
 * are deleted after ingestion (see geo-coverage.ts).
 *
 * Two generations exist: active.db (serving queries) and building.db
 * (work-in-progress). The coverage manager publishes building -> active
 * atomically only after verification; a failed build never touches active.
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

export const GEO_SCHEMA_VERSION = "1";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS build_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS geographic_areas (
  id INTEGER PRIMARY KEY,
  location_label TEXT NOT NULL,
  center_lat REAL NOT NULL,
  center_lon REAL NOT NULL,
  center_zip TEXT NOT NULL,
  radius_miles REAL NOT NULL,
  buffer_miles REAL NOT NULL DEFAULT 0,
  candidate_zip_count INTEGER NOT NULL DEFAULT 0,
  complete INTEGER NOT NULL DEFAULT 0,
  built_at TEXT,
  source_index_url TEXT,
  plan_id TEXT,
  coverage_year INTEGER
);
CREATE TABLE IF NOT EXISTS candidate_zip_codes (
  area_id INTEGER NOT NULL REFERENCES geographic_areas(id),
  zip TEXT NOT NULL,
  PRIMARY KEY (area_id, zip)
);
CREATE TABLE IF NOT EXISTS providers (
  npi TEXT NOT NULL,
  record_type TEXT NOT NULL,
  display_name TEXT,
  first_name TEXT, middle_name TEXT, last_name TEXT,
  credentials TEXT, accepting TEXT, gender TEXT,
  languages_json TEXT NOT NULL DEFAULT '[]',
  specialties_json TEXT NOT NULL DEFAULT '[]',
  last_updated_on TEXT,
  shard_url TEXT NOT NULL,
  source_downloaded_at TEXT,
  processed_at TEXT,
  PRIMARY KEY (npi, record_type)
);
CREATE TABLE IF NOT EXISTS facilities (
  npi TEXT NOT NULL,
  record_type TEXT NOT NULL,
  display_name TEXT,
  facility_name TEXT, group_name TEXT,
  facility_types_json TEXT NOT NULL DEFAULT '[]',
  last_updated_on TEXT,
  shard_url TEXT NOT NULL,
  source_downloaded_at TEXT,
  processed_at TEXT,
  PRIMARY KEY (npi, record_type)
);
CREATE TABLE IF NOT EXISTS addresses (
  owner_kind TEXT NOT NULL,
  npi TEXT NOT NULL,
  record_type TEXT NOT NULL,
  shard_url TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  address TEXT, address_2 TEXT, city TEXT, state TEXT, zip_code TEXT, phone TEXT,
  latitude REAL, longitude REAL,
  PRIMARY KEY (owner_kind, npi, record_type, dedupe_key)
);
CREATE TABLE IF NOT EXISTS provider_plans (
  npi TEXT NOT NULL, record_type TEXT NOT NULL, shard_url TEXT NOT NULL,
  plan_id TEXT NOT NULL, plan_id_type TEXT, network_tier TEXT, years_json TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS facility_plans (
  npi TEXT NOT NULL, record_type TEXT NOT NULL, shard_url TEXT NOT NULL,
  plan_id TEXT NOT NULL, plan_id_type TEXT, network_tier TEXT, years_json TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS processed_shards (
  url TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  checksum TEXT,
  etag TEXT,
  last_modified TEXT,
  source_downloaded_at TEXT,
  processed_at TEXT NOT NULL,
  retained_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  error TEXT
);
CREATE TABLE IF NOT EXISTS geocoding_cache (
  address_key TEXT PRIMARY KEY,
  latitude REAL, longitude REAL,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_geo_providers_name ON providers(display_name);
CREATE INDEX IF NOT EXISTS idx_geo_providers_npi ON providers(npi);
CREATE INDEX IF NOT EXISTS idx_geo_facilities_name ON facilities(display_name);
CREATE INDEX IF NOT EXISTS idx_geo_addresses_zip ON addresses(zip_code);
CREATE INDEX IF NOT EXISTS idx_geo_addresses_state ON addresses(state);
CREATE INDEX IF NOT EXISTS idx_geo_addresses_city ON addresses(city);
CREATE INDEX IF NOT EXISTS idx_geo_addresses_shard ON addresses(shard_url);
CREATE INDEX IF NOT EXISTS idx_geo_pplans_hios ON provider_plans(plan_id);
CREATE INDEX IF NOT EXISTS idx_geo_fplans_hios ON facility_plans(plan_id);
CREATE INDEX IF NOT EXISTS idx_geo_pplans_npi ON provider_plans(npi, record_type, plan_id);
CREATE INDEX IF NOT EXISTS idx_geo_fplans_npi ON facility_plans(npi, record_type, plan_id);
CREATE INDEX IF NOT EXISTS idx_geo_addresses_owner ON addresses(owner_kind, npi, record_type);
CREATE INDEX IF NOT EXISTS idx_geo_providers_shard ON providers(shard_url);
CREATE INDEX IF NOT EXISTS idx_geo_facilities_shard ON facilities(shard_url);
CREATE INDEX IF NOT EXISTS idx_geo_candidates_zip ON candidate_zip_codes(zip);
`;

export interface GeoArea {
  id: number;
  locationLabel: string;
  centerLat: number;
  centerLon: number;
  centerZip: string;
  radiusMiles: number;
  bufferMiles: number;
  candidateZipCount: number;
  complete: boolean;
  builtAt: string | null;
  sourceIndexUrl: string | null;
  planId: string | null;
  coverageYear: number | null;
}

export interface ProcessedShard {
  url: string;
  kind: string;
  checksum: string | null;
  etag: string | null;
  lastModified: string | null;
  sourceDownloadedAt: string | null;
  processedAt: string;
  retainedCount: number;
  status: string;
  error: string | null;
}

export interface GeoMatchQuery {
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

function escapeLike(term: string): string {
  return term.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

export class GeoDatabase {
  readonly dbPath: string;
  private db: Db | null = null;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
  }

  get isOpen(): boolean {
    return this.db !== null;
  }

  async open(): Promise<void> {
    if (this.db) return;
    const mod = (await import("node:sqlite")) as { DatabaseSync: new (p: string) => Db };
    mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new mod.DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode=WAL");
    this.db.exec("PRAGMA busy_timeout=30000");
    this.db.exec("PRAGMA synchronous=NORMAL");
    this.db.exec(SCHEMA);
    const schemaVersion = this.getMeta("schema_version");
    if (!schemaVersion) this.setMeta("schema_version", GEO_SCHEMA_VERSION);
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  private requireDb(): Db {
    if (!this.db) throw new Error(`Geographic database is not open: ${this.dbPath}`);
    return this.db;
  }

  getMeta(key: string): string | null {
    const r = this.requireDb().prepare("SELECT value FROM build_metadata WHERE key=?").get(key);
    return r ? String(r.value) : null;
  }

  setMeta(key: string, value: string): void {
    this.requireDb()
      .prepare("INSERT INTO build_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(key, value);
  }

  checkpoint(): void {
    try {
      this.requireDb().exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // Best effort before copying the database file.
    }
  }

  /** Latest incomplete area matching label/center/radius (build resume). */
  findOpenArea(locationLabel: string, centerZip: string, radiusMiles: number): GeoArea | null {
    const rows = this.requireDb()
      .prepare("SELECT * FROM geographic_areas WHERE location_label=? AND center_zip=? AND radius_miles=? AND complete=0 ORDER BY id DESC")
      .all(locationLabel, centerZip, radiusMiles);
    if (rows.length === 0) return null;
    const r = rows[0] as Record<string, unknown>;
    return {
      id: Number(r.id),
      locationLabel: String(r.location_label),
      centerLat: Number(r.center_lat),
      centerLon: Number(r.center_lon),
      centerZip: String(r.center_zip),
      radiusMiles: Number(r.radius_miles),
      bufferMiles: Number(r.buffer_miles ?? 0),
      candidateZipCount: Number(r.candidate_zip_count),
      complete: false,
      builtAt: (r.built_at as string | null) ?? null,
      sourceIndexUrl: (r.source_index_url as string | null) ?? null,
      planId: (r.plan_id as string | null) ?? null,
      coverageYear: r.coverage_year === null || r.coverage_year === undefined ? null : Number(r.coverage_year),
    };
  }

  integrityOk(): boolean {
    try {
      const r = this.requireDb().prepare("PRAGMA integrity_check").get();
      return String(r?.integrity_check ?? "") === "ok";
    } catch {
      return false;
    }
  }

  // ---- geographic areas ----------------------------------------------------

  insertArea(area: Omit<GeoArea, "id">, candidateZips: Iterable<string>): number {
    const db = this.requireDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      const res = db
        .prepare(
          `INSERT INTO geographic_areas(location_label,center_lat,center_lon,center_zip,radius_miles,
             buffer_miles,candidate_zip_count,complete,built_at,source_index_url,plan_id,coverage_year)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          area.locationLabel, area.centerLat, area.centerLon, area.centerZip, area.radiusMiles,
          area.bufferMiles, area.candidateZipCount, area.complete ? 1 : 0, area.builtAt,
          area.sourceIndexUrl, area.planId, area.coverageYear,
        ) as { lastInsertRowid?: number | bigint };
      const id = Number(res.lastInsertRowid ?? 0);
      const ins = db.prepare("INSERT OR IGNORE INTO candidate_zip_codes(area_id,zip) VALUES(?,?)");
      for (const zip of candidateZips) ins.run(id, zip);
      db.exec("COMMIT");
      return id;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    }
  }

  setAreaComplete(areaId: number, complete: boolean, builtAt: string): void {
    this.requireDb()
      .prepare("UPDATE geographic_areas SET complete=?, built_at=? WHERE id=?")
      .run(complete ? 1 : 0, builtAt, areaId);
  }

  areas(): GeoArea[] {
    const rows = this.requireDb().prepare("SELECT * FROM geographic_areas ORDER BY id").all();
    return rows.map((r) => ({
      id: Number(r.id),
      locationLabel: String(r.location_label),
      centerLat: Number(r.center_lat),
      centerLon: Number(r.center_lon),
      centerZip: String(r.center_zip),
      radiusMiles: Number(r.radius_miles),
      bufferMiles: Number(r.buffer_miles ?? 0),
      candidateZipCount: Number(r.candidate_zip_count),
      complete: Number(r.complete) === 1,
      builtAt: (r.built_at as string | null) ?? null,
      sourceIndexUrl: (r.source_index_url as string | null) ?? null,
      planId: (r.plan_id as string | null) ?? null,
      coverageYear: r.coverage_year === null || r.coverage_year === undefined ? null : Number(r.coverage_year),
    }));
  }

  /** Union of candidate ZIPs from all complete areas (coverage determination). */
  coveredZipSet(): Set<string> {
    const rows = this.requireDb()
      .prepare("SELECT DISTINCT zip FROM candidate_zip_codes WHERE area_id IN (SELECT id FROM geographic_areas WHERE complete=1)")
      .all();
    return new Set(rows.map((r) => String(r.zip)));
  }

  // ---- ingestion ------------------------------------------------------------

  /**
   * Synchronously ingest one shard's retained records in a single
   * transaction. Synchronous by design: the coverage manager's serialized
   * writer is the only caller, so transactions never overlap on the shared
   * connection. Rolls back the whole shard on any failure.
   */
  ingestShardRecords(
    shardUrl: string,
    kind: ProviderKind,
    entry: Pick<CacheEntry, "checksumSha256" | "etag" | "lastModified" | "downloadedAt">,
    records: readonly NormalizedProvider[],
  ): number {
    const db = this.requireDb();
    const processedAt = new Date().toISOString();
    const insProvider = db.prepare(
      `INSERT OR REPLACE INTO providers(npi,record_type,display_name,first_name,middle_name,last_name,
         credentials,accepting,gender,languages_json,specialties_json,last_updated_on,shard_url,
         source_downloaded_at,processed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const insFacility = db.prepare(
      `INSERT OR REPLACE INTO facilities(npi,record_type,display_name,facility_name,group_name,
         facility_types_json,last_updated_on,shard_url,source_downloaded_at,processed_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
    );
    const insAddr = db.prepare(
      `INSERT OR REPLACE INTO addresses(owner_kind,npi,record_type,shard_url,dedupe_key,address,address_2,
         city,state,zip_code,phone,latitude,longitude) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const insPlan = db.prepare(
      `INSERT INTO provider_plans(npi,record_type,shard_url,plan_id,plan_id_type,network_tier,years_json)
       VALUES(?,?,?,?,?,?,?)`,
    );
    const insFPlan = db.prepare(
      `INSERT INTO facility_plans(npi,record_type,shard_url,plan_id,plan_id_type,network_tier,years_json)
       VALUES(?,?,?,?,?,?,?)`,
    );
    const insProcessed = db.prepare(
      `INSERT OR REPLACE INTO processed_shards(url,kind,checksum,etag,last_modified,source_downloaded_at,
         processed_at,retained_count,status,error) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    );

    let retained = 0;
    db.exec("BEGIN IMMEDIATE");
    try {
      this.deleteShardRowsLocked(shardUrl);
      for (const p of records) {
        const ownerKind = kind === "individual" ? "provider" : "facility";
        if (kind === "individual") {
          insProvider.run(p.npi, p.recordType, p.displayName, p.firstName, p.middleName, p.lastName,
            p.credentials, p.accepting, p.gender, JSON.stringify(p.languages),
            JSON.stringify(p.specialties), p.lastUpdatedOn, shardUrl, entry.downloadedAt, processedAt);
        } else {
          insFacility.run(p.npi, p.recordType, p.displayName, p.facilityName, p.groupName,
            JSON.stringify(p.facilityTypes), p.lastUpdatedOn, shardUrl, entry.downloadedAt, processedAt);
        }
        for (const a of p.addresses) {
          insAddr.run(ownerKind, p.npi, p.recordType, shardUrl, a.dedupeKey, a.address, a.address2,
            a.city, a.state, a.zip, a.phone, a.latitude, a.longitude);
          if (a.latitude !== null && a.longitude !== null) {
            db.prepare(
              `INSERT OR REPLACE INTO geocoding_cache(address_key,latitude,longitude,status,updated_at)
               VALUES(?,?,?,?,?)`,
            ).run(`${ownerKind}|${p.npi}|${a.dedupeKey}`, a.latitude, a.longitude, "source_coordinates", processedAt);
          }
        }
        for (const pl of p.plans) {
          const stmt = kind === "individual" ? insPlan : insFPlan;
          stmt.run(p.npi, p.recordType, shardUrl, pl.planId, pl.planIdType, pl.networkTier, JSON.stringify(pl.years));
        }
        retained++;
      }
      insProcessed.run(shardUrl, kind, entry.checksumSha256, entry.etag, entry.lastModified,
        entry.downloadedAt, processedAt, retained, "ok", null);
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    }
    return retained;
  }

  private deleteShardRowsLocked(shardUrl: string): void {
    const db = this.requireDb();
    db.prepare("DELETE FROM providers WHERE shard_url=?").run(shardUrl);
    db.prepare("DELETE FROM facilities WHERE shard_url=?").run(shardUrl);
    db.prepare("DELETE FROM addresses WHERE shard_url=?").run(shardUrl);
    db.prepare("DELETE FROM provider_plans WHERE shard_url=?").run(shardUrl);
    db.prepare("DELETE FROM facility_plans WHERE shard_url=?").run(shardUrl);
  }

  markShardError(url: string, kind: ProviderKind, error: string): void {
    const db = this.requireDb();
    db.prepare(
      `INSERT INTO processed_shards(url,kind,checksum,etag,last_modified,source_downloaded_at,processed_at,retained_count,status,error)
       VALUES(?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(url) DO UPDATE SET status='error', error=excluded.error, processed_at=excluded.processed_at`,
    ).run(url, kind, null, null, null, null, new Date().toISOString(), 0, "error", error);
  }

  /** Remove records originating from shards no longer in the upstream index. */
  removeShards(urls: string[]): number {
    if (urls.length === 0) return 0;
    const db = this.requireDb();
    const delProcessed = db.prepare("DELETE FROM processed_shards WHERE url=?");
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const u of urls) {
        this.deleteShardRowsLocked(u);
        delProcessed.run(u);
      }
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    }
    return urls.length;
  }

  processedShards(): Map<string, ProcessedShard> {
    const rows = this.requireDb().prepare("SELECT * FROM processed_shards").all();
    const map = new Map<string, ProcessedShard>();
    for (const r of rows) {
      map.set(String(r.url), {
        url: String(r.url),
        kind: String(r.kind),
        checksum: r.checksum === null || r.checksum === undefined ? null : String(r.checksum),
        etag: r.etag === null || r.etag === undefined ? null : String(r.etag),
        lastModified: r.last_modified === null || r.last_modified === undefined ? null : String(r.last_modified),
        sourceDownloadedAt: (r.source_downloaded_at as string | null) ?? null,
        processedAt: String(r.processed_at),
        retainedCount: Number(r.retained_count),
        status: String(r.status),
        error: (r.error as string | null) ?? null,
      });
    }
    return map;
  }

  counts(): { providers: number; facilities: number; unresolvedAddresses: number; areas: number } {
    const db = this.requireDb();
    const one = (sql: string) => Number(db.prepare(sql).get()?.n ?? 0);
    return {
      providers: one("SELECT COUNT(*) AS n FROM providers"),
      facilities: one("SELECT COUNT(*) AS n FROM facilities"),
      unresolvedAddresses: one("SELECT COUNT(*) AS n FROM addresses WHERE latitude IS NULL OR longitude IS NULL"),
      areas: one("SELECT COUNT(*) AS n FROM geographic_areas"),
    };
  }

  // ---- queries ---------------------------------------------------------------

  private reconstruct(kind: ProviderKind, r: Record<string, unknown>): NormalizedProvider {
    const db = this.requireDb();
    const npi = String(r.npi);
    const recordType = String(r.record_type);
    const ownerKind = kind === "individual" ? "provider" : "facility";
    const addrRows = db
      .prepare("SELECT * FROM addresses WHERE owner_kind=? AND npi=? AND record_type=? ORDER BY state, city, zip_code, address")
      .all(ownerKind, npi, recordType);
    const planTable = kind === "individual" ? "provider_plans" : "facility_plans";
    const planRows = db
      .prepare(`SELECT plan_id, plan_id_type, network_tier, years_json FROM ${planTable} WHERE npi=? AND record_type=? ORDER BY plan_id`)
      .all(npi, recordType);
    const addresses: LocatedAddress[] = addrRows.map((a) => ({
      address: (a.address as string | null) ?? null,
      address2: (a.address_2 as string | null) ?? null,
      city: (a.city as string | null) ?? null,
      state: (a.state as string | null) ?? null,
      zip: (a.zip_code as string | null) ?? null,
      phone: (a.phone as string | null) ?? null,
      latitude: a.latitude === null || a.latitude === undefined ? null : Number(a.latitude),
      longitude: a.longitude === null || a.longitude === undefined ? null : Number(a.longitude),
      dedupeKey: String(a.dedupe_key ?? ""),
    }));
    const plans: PlanParticipation[] = planRows.map((pl) => ({
      planId: String(pl.plan_id),
      planIdType: (pl.plan_id_type as string | null) ?? null,
      networkTier: (pl.network_tier as string | null) ?? null,
      years: JSON.parse(String(pl.years_json ?? "[]")) as number[],
    }));
    const specialties = kind === "individual" ? (JSON.parse(String(r.specialties_json ?? "[]")) as string[]) : [];
    const facilityTypes = kind === "facility" ? (JSON.parse(String(r.facility_types_json ?? "[]")) as string[]) : [];
    const languages = kind === "individual" ? (JSON.parse(String(r.languages_json ?? "[]")) as string[]) : [];
    const shardUrl = String(r.shard_url ?? "");
    const raw: Record<string, unknown> = {
      type: recordType,
      npi,
      name: {
        first: (r.first_name as string | null) ?? null,
        middle: (r.middle_name as string | null) ?? null,
        last: (r.last_name as string | null) ?? null,
      },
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
      firstName: (r.first_name as string | null) ?? null,
      middleName: (r.middle_name as string | null) ?? null,
      lastName: (r.last_name as string | null) ?? null,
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
      // Provenance joins: shard_url is carried on the row; expose via raw marker.
      ...(shardUrl ? {} : {}),
    };
  }

  private queryKind(kind: ProviderKind, q: GeoMatchQuery): NormalizedProvider[] {
    const db = this.requireDb();
    const table = kind === "individual" ? "providers" : "facilities";
    const planTable = kind === "individual" ? "provider_plans" : "facility_plans";
    const ownerKind = kind === "individual" ? "provider" : "facility";
    const conds: string[] = [];
    const params: unknown[] = [];
    if (q.npi) {
      conds.push("p.npi = ?");
      params.push(q.npi.trim());
    }
    if (q.name?.trim()) {
      conds.push("LOWER(COALESCE(p.display_name,'')) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(q.name.trim().toLowerCase())}%`);
    }
    if (q.specialtyTerm?.trim() && kind === "individual") {
      conds.push("LOWER(p.specialties_json) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(q.specialtyTerm.trim().toLowerCase())}%`);
    }
    if (q.specialtyTerm?.trim() && kind === "facility") {
      // Facilities carry no specialty text in the source: honestly no match.
      conds.push("1 = 0");
    }
    if (q.facilityType?.trim() && kind === "facility") {
      conds.push("LOWER(p.facility_types_json) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(q.facilityType.trim().toLowerCase())}%`);
    }
    if (q.facilityType?.trim() && kind === "individual") {
      conds.push("1 = 0");
    }
    if (q.zipCode || q.city || q.state) {
      conds.push(
        `EXISTS (SELECT 1 FROM addresses a
           WHERE a.owner_kind = '${ownerKind}' AND a.npi = p.npi AND a.record_type = p.record_type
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
          `EXISTS (SELECT 1 FROM ${planTable} pp, json_each(pp.years_json) y
             WHERE pp.npi = p.npi AND pp.record_type = p.record_type AND pp.plan_id = ? AND y.value = ?)`,
        );
        params.push(q.requestedHios, q.year);
      } else {
        conds.push(
          `EXISTS (SELECT 1 FROM ${planTable} pp
             WHERE pp.npi = p.npi AND pp.record_type = p.record_type AND pp.plan_id = ?)`,
        );
        params.push(q.requestedHios);
      }
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = db.prepare(`SELECT p.* FROM ${table} p ${where} ORDER BY p.display_name`).all(...params);
    return rows.map((r) => this.reconstruct(kind, r));
  }

  queryProviders(q: GeoMatchQuery): NormalizedProvider[] {
    return this.queryKind("individual", q);
  }

  queryFacilities(q: GeoMatchQuery): NormalizedProvider[] {
    return this.queryKind("facility", q);
  }

  queryByNpi(npi: string): NormalizedProvider[] {
    return [...this.queryProviders({ npi }), ...this.queryFacilities({ npi })];
  }

  /** Source shard URL for a reconstructed record row (provenance). */
  shardUrlOf(kind: ProviderKind, npi: string, recordType: string): string | null {
    return this.provenanceOf(kind, npi, recordType)?.shardUrl ?? null;
  }

  provenanceOf(
    kind: ProviderKind,
    npi: string,
    recordType: string,
  ): { shardUrl: string; sourceDownloadedAt: string | null; processedAt: string | null } | null {
    const table = kind === "individual" ? "providers" : "facilities";
    const r = this.requireDb()
      .prepare(`SELECT shard_url, source_downloaded_at, processed_at FROM ${table} WHERE npi=? AND record_type=?`)
      .get(npi, recordType);
    if (!r) return null;
    return {
      shardUrl: String(r.shard_url),
      sourceDownloadedAt: (r.source_downloaded_at as string | null) ?? null,
      processedAt: (r.processed_at as string | null) ?? null,
    };
  }

  queryByNpiDetailed(
    npi: string,
  ): Array<{ provider: NormalizedProvider; shardUrl: string; sourceDownloadedAt: string | null; processedAt: string | null }> {
    const db = this.requireDb();
    const out: Array<{ provider: NormalizedProvider; shardUrl: string; sourceDownloadedAt: string | null; processedAt: string | null }> = [];
    for (const kind of ["individual", "facility"] as const) {
      const table = kind === "individual" ? "providers" : "facilities";
      const rows = db.prepare(`SELECT * FROM ${table} WHERE npi=? ORDER BY record_type`).all(npi.trim());
      for (const r of rows) {
        out.push({
          provider: this.reconstruct(kind, r),
          shardUrl: String(r.shard_url ?? ""),
          sourceDownloadedAt: (r.source_downloaded_at as string | null) ?? null,
          processedAt: (r.processed_at as string | null) ?? null,
        });
      }
    }
    return out;
  }
}
