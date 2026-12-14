/**
 * Geographic coverage manager: decides whether the persistent local
 * geographic database already covers a requested area, and if not, builds
 * or expands it from Ambetter's official shards with parallel jobs.
 *
 * Workflow per build/expand/refresh:
 *   index -> select candidate ZIPs (ZIP-centroid dataset + buffer)
 *   -> partition shards (individual+facility together) into jobs of <=5
 *   -> run all jobs concurrently; downloads capped by a global semaphore,
 *      parsing overlaps across jobs, SQLite writes serialized by one writer
 *   -> per shard: stream-parse, keep candidate-ZIP records, commit one
 *      transaction, delete the raw shard immediately (kept on failure)
 *   -> verify integrity + all required shards processed
 *   -> publish atomically building.db -> active.db (previous.db retained)
 *
 * The active database is never touched by a failed build. An incomplete
 * building database is kept and resumed on the next ensure() call.
 *
 * Freshness: the active database is trusted for `freshnessDays` (default
 * 7). After that, refresh checks each shard's ETag/Last-Modified against
 * processing metadata and reprocesses only new/changed shards (unless the
 * new request also needs wider geographic coverage, which forces a rescan
 * because raw files were deleted after the previous build).
 */
import { copyFile, rename, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";

import type { AmbetterDataSource } from "./data-source.js";
import { GeoDatabase } from "./geo-db.js";
import {
  ZipDataset,
  loadZipDataset,
  parseLocationInput,
  type LocationInput,
  type ResolvedCenter,
} from "./geo-zip.js";
import { normalizeHios } from "./manifest.js";
import { normalizeProvider } from "./normalize.js";
import { streamJsonArray } from "./parser.js";
import type {
  Completeness,
  FileAccess,
  FileError,
  NormalizedProvider,
  ProviderKind,
} from "../types/ambetter.js";

/** Fixed number of shards per parallel ingestion job (default). */
export const SHARDS_PER_JOB = 5;

/** Partition items into jobs of at most `size` shards (manifest order). */
export function partitionJobs<T>(items: readonly T[], size: number = SHARDS_PER_JOB): T[][] {
  const jobs: T[][] = [];
  for (let i = 0; i < items.length; i += size) jobs.push(items.slice(i, i + size));
  return jobs;
}

/** Decimal-MB/s throughput between two cumulative byte/time samples. */
export function windowThroughputMBps(
  prevBytes: number,
  prevTimeMs: number,
  totalBytes: number,
  nowMs: number,
): number {
  const dtSec = (nowMs - prevTimeMs) / 1000;
  if (dtSec <= 0) return 0;
  return Math.max(0, totalBytes - prevBytes) / 1_000_000 / dtSec;
}

export interface GeoEnsureParams {
  location: LocationInput;
  radiusMiles?: number | null;
  planId?: string | null;
  year?: number | null;
  /** Force reprocessing (refresh) even when coverage is fresh. */
  force?: boolean;
}

export interface CoverageProgress {
  status: "reused" | "building" | "complete" | "partial" | "unavailable";
  individualShardsProcessed: number;
  individualShardsTotal: number;
  facilityShardsProcessed: number;
  facilityShardsTotal: number;
  providersRetained: number;
  facilitiesRetained: number;
  unresolvedAddresses: number;
  rawShardsCached: number;
  /** Parallel job model (batches/maxBatchSize kept as aliases). */
  jobsTotal: number;
  jobsCompleted: number;
  activeJobs: number;
  shardsPerJob: number;
  shardsSelected: number;
  shardsDownloaded: number;
  shardsParsing: number;
  shardsWaitingWrite: number;
  shardsCommitted: number;
  shardsFailed: number;
  rawCacheBytes: number;
  peakRawCacheBytes: number;
  downloadMs: number;
  parseMs: number;
  ingestMs: number;
  batches: number;
  maxBatchSize: number;
  bytesDownloaded: number;
  // Instrumentation detail (queue wait separated from actual work).
  maxActiveDownloads: number;
  downloadQueueWaitMs: number;
  downloadNetworkMs: number;
  sqliteQueueWaitMs: number;
  sqliteTransactionMs: number;
  maxWriterQueueDepth: number;
  peakRssBytes: number;
  eventLoopDelayP95Ms: number;
  downloadsSucceeded: number;
  downloadsFailed: number;
  /** Process-lifetime downloader totals (for contrast with per-build deltas). */
  processLifetime?: {
    queueWaitMs: number;
    networkMs: number;
    bytesDownloaded: number;
    maxActiveDownloads: number;
  };
}

export interface CoverageResult {
  status: "ok" | "partial" | "unavailable";
  completeness: Completeness;
  location: {
    label: string;
    centerZip: string;
    centerLat: number;
    centerLon: number;
    city: string;
    state: string;
    radiusMiles: number;
    bufferMiles: number;
    candidateZipCount: number;
    missingZipCount: number;
  } | null;
  areaId: number | null;
  mode: "build" | "expand" | "refresh" | "reuse" | "unavailable";
  fresh: boolean;
  stale: boolean;
  databaseAgeDays: number | null;
  builtAt: string | null;
  lastRefreshAt: string | null;
  sourceIndexUrl: string | null;
  progress: CoverageProgress;
  errors: FileError[];
  files_downloaded?: FileAccess[];
  timings?: {
    downloadMs: number;
    ingestMs: number;
    totalMs: number;
    queueWaitMs?: number;
    networkMs?: number;
    parseMs?: number;
    sqliteQueueWaitMs?: number;
    sqliteTransactionMs?: number;
    peakRssBytes?: number;
    eventLoopDelayP95Ms?: number;
    maxActiveDownloads?: number;
  };
  message?: string;
}

const DEFAULT_RADIUS_MILES = 20;

export class GeoCoverageManager {
  private readonly ds: AmbetterDataSource;
  private readonly injectedDataset?: ZipDataset;
  private readonly nowFn: () => number;
  private datasetCache: ZipDataset | null = null;
  private activeDb: GeoDatabase | null = null;
  private buildingDb: GeoDatabase | null = null;

  constructor(
    ds: AmbetterDataSource,
    opts: { zipDataset?: ZipDataset; nowFn?: () => number } = {},
  ) {
    this.ds = ds;
    this.injectedDataset = opts.zipDataset;
    this.nowFn = opts.nowFn ?? Date.now;
  }

  close(): void {
    this.activeDb?.close();
    this.activeDb = null;
    this.buildingDb?.close();
    this.buildingDb = null;
  }

  hasActiveDb(): boolean {
    return existsSync(this.ds.config.geoActiveDbPath);
  }

  async dataset(): Promise<ZipDataset> {
    if (this.injectedDataset) return this.injectedDataset;
    if (!this.datasetCache) this.datasetCache = await loadZipDataset(this.ds);
    return this.datasetCache;
  }

  /** Opened active geographic DB, or null when no generation was published yet. */
  async active(): Promise<GeoDatabase | null> {
    if (this.activeDb) return this.activeDb;
    if (!this.hasActiveDb()) return null;
    const db = new GeoDatabase(this.ds.config.geoActiveDbPath);
    await db.open();
    this.activeDb = db;
    return db;
  }

  private logProgress(result: CoverageResult): void {
    const p = result.progress;
    const lines = [
      "Ambetter local database build",
      result.location ? `Location: ${result.location.label}` : "Location: (unresolved)",
      result.location ? `Center ZIP: ${result.location.centerZip}` : "",
      result.location ? `Radius: ${result.location.radiusMiles} miles` : "",
      `Individual provider shards: ${p.individualShardsProcessed} / ${p.individualShardsTotal}`,
      `Facility shards: ${p.facilityShardsProcessed} / ${p.facilityShardsTotal}`,
      `Local providers retained: ${p.providersRetained}`,
      `Local facilities retained: ${p.facilitiesRetained}`,
      `Raw shards currently cached: ${p.rawShardsCached}`,
      `Database status: ${p.status}`,
    ].filter(Boolean);
    this.ds.log(lines.join("\n"));
  }

  async ensure(params: GeoEnsureParams): Promise<CoverageResult> {
    const ensureStartedAt = Date.now();
    const nowMs = this.nowFn();
    const radius = params.radiusMiles ?? DEFAULT_RADIUS_MILES;
    if (!(radius > 0) || radius > 500) {
      throw new Error(`radius_miles must be between 0 (exclusive) and 500, got ${String(params.radiusMiles)}`);
    }
    const shardsPerJob = Math.max(1, this.ds.config.shardsPerJob || SHARDS_PER_JOB);

    // --- ZIP dataset + location resolution ---------------------------------
    let dataset: ZipDataset;
    try {
      dataset = await this.dataset();
    } catch (err) {
      return this.unavailableResult(params, radius, `ZIP dataset unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
    let center: ResolvedCenter;
    try {
      center = dataset.resolve(params.location);
    } catch (err) {
      // Invalid user location is a hard error, not a silent-empty result.
      throw err;
    }
    const { zips: candidateZips, bufferMiles } = dataset.candidates(center.latitude, center.longitude, radius);
    const locInfo = {
      label: center.label,
      centerZip: center.zip,
      centerLat: center.latitude,
      centerLon: center.longitude,
      city: center.city,
      state: center.state,
      radiusMiles: radius,
      bufferMiles,
      candidateZipCount: candidateZips.size,
      missingZipCount: 0,
    };

    // --- existing active DB: freshness + coverage ---------------------------
    const active = await this.active();
    let builtAt: string | null = null;
    let lastRefreshAt: string | null = null;
    let databaseAgeDays: number | null = null;
    let fresh = false;
    let missingZips = new Set(candidateZips);
    if (active) {
      builtAt = active.getMeta("built_at");
      lastRefreshAt = active.getMeta("last_refresh_at") ?? builtAt;
      const ref = lastRefreshAt ? Date.parse(lastRefreshAt) : NaN;
      databaseAgeDays = Number.isFinite(ref) ? (nowMs - ref) / 86_400_000 : null;
      fresh = databaseAgeDays !== null && databaseAgeDays < this.ds.config.freshnessDays;
      const covered = active.coveredZipSet();
      missingZips = new Set([...candidateZips].filter((z) => !covered.has(z)));
    }

    if (active && fresh && !params.force && missingZips.size === 0) {
      const processed = active.processedShards();
      const counts = active.counts();
      const result: CoverageResult = {
        status: "ok",
        completeness: {
          status: "complete",
          shardsChecked: processed.size,
          shardsSelected: processed.size,
          shardsTotal: processed.size,
        },
        location: { ...locInfo, missingZipCount: 0 },
        areaId: null,
        mode: "reuse",
        fresh: true,
        stale: false,
        databaseAgeDays,
        builtAt,
        lastRefreshAt,
        sourceIndexUrl: active.getMeta("source_index_url"),
        progress: {
          status: "reused",
          individualShardsProcessed: [...processed.values()].filter((s) => s.kind === "individual" && s.status === "ok").length,
          individualShardsTotal: [...processed.values()].filter((s) => s.kind === "individual").length,
          facilityShardsProcessed: [...processed.values()].filter((s) => s.kind === "facility" && s.status === "ok").length,
          facilityShardsTotal: [...processed.values()].filter((s) => s.kind === "facility").length,
          providersRetained: counts.providers,
          facilitiesRetained: counts.facilities,
          unresolvedAddresses: counts.unresolvedAddresses,
          rawShardsCached: await this.countRawCached(requiredUrlsFromProcessed(processed)),
          batches: 0,
          maxBatchSize: 0,
          jobsTotal: 0,
          jobsCompleted: 0,
          activeJobs: 0,
          shardsPerJob: this.ds.config.shardsPerJob,
          shardsSelected: processed.size,
          shardsDownloaded: 0,
          shardsParsing: 0,
          shardsWaitingWrite: 0,
          shardsCommitted: 0,
          shardsFailed: 0,
          rawCacheBytes: 0,
          peakRawCacheBytes: 0,
          downloadMs: 0,
          parseMs: 0,
          ingestMs: 0,
          bytesDownloaded: 0,
          maxActiveDownloads: 0,
          downloadQueueWaitMs: 0,
          downloadNetworkMs: 0,
          sqliteQueueWaitMs: 0,
          sqliteTransactionMs: 0,
          maxWriterQueueDepth: 0,
          peakRssBytes: 0,
          eventLoopDelayP95Ms: 0,
          downloadsSucceeded: 0,
          downloadsFailed: 0,
        },
        errors: [],
        files_downloaded: [],
        timings: { downloadMs: 0, ingestMs: 0, totalMs: Date.now() - ensureStartedAt },
        message: `Existing local database covers ${center.label} within ${radius} miles and is ${databaseAgeDays?.toFixed(1)} day(s) old (< ${this.ds.config.freshnessDays}-day freshness window).`,
      };
      return result;
    }

    const mode: CoverageResult["mode"] = !active ? "build" : params.force || !fresh ? "refresh" : "expand";
    const processAll = mode === "build" || mode === "expand" || (mode === "refresh" && missingZips.size > 0) || !!params.force;
    // Retention set starts as the current request's candidates and is widened
    // below (once the building DB is open) with ALL previously completed
    // coverage. This union is load-bearing: ingestShard() deletes a shard's
    // old rows before inserting the newly filtered ones, so retaining only
    // the new candidate set during expansion/forced refresh would silently
    // drop records for previously covered areas that remain marked complete.
    const retainZips = new Set<string>(candidateZips);

    // --- manifest ------------------------------------------------------------
    let manifestResult;
    try {
      manifestResult = await this.ds.getManifest({ force: !!params.force });
    } catch (err) {
      return this.unavailableResult(params, radius, `Official index unavailable: ${err instanceof Error ? err.message : String(err)}`, locInfo, active);
    }
    const manifest = manifestResult.manifest;
    const requiredIndiv = manifest.individualUrls;
    const requiredFac = manifest.facilityShardUrls;
    const requiredAll = [...requiredIndiv, ...requiredFac];

    // --- building DB (resume or seed from active) ----------------------------
    const buildingPath = this.ds.config.geoBuildingDbPath;
    if (!this.buildingDb) {
      if (existsSync(buildingPath)) {
        this.buildingDb = new GeoDatabase(buildingPath);
        await this.buildingDb.open();
      } else {
        if (active) {
          active.checkpoint();
          await copyFile(this.ds.config.geoActiveDbPath, buildingPath).catch(() => undefined);
        }
        this.buildingDb = new GeoDatabase(buildingPath);
        await this.buildingDb.open();
        if (!active) {
          this.buildingDb.setMeta("created_at", new Date(nowMs).toISOString());
        }
      }
    }
    const building = this.buildingDb;

    // Always retain the union of the current candidate set with every ZIP
    // from previously completed coverage (active DB and any completed areas
    // already in the building generation). See retainZips note above.
    if (active) for (const z of active.coveredZipSet()) retainZips.add(z);
    for (const z of building.coveredZipSet()) retainZips.add(z);

    // Area row (resume reuses an incomplete match for the same request).
    const hios = params.planId ? normalizeHios(params.planId) : null;
    let areaId = building.findOpenArea(center.label, center.zip, radius)?.id ?? null;
    if (areaId === null) {
      areaId = building.insertArea(
        {
          locationLabel: center.label,
          centerLat: center.latitude,
          centerLon: center.longitude,
          centerZip: center.zip,
          radiusMiles: radius,
          bufferMiles,
          candidateZipCount: candidateZips.size,
          complete: false,
          builtAt: null,
          sourceIndexUrl: manifestResult.indexUrlUsed,
          planId: hios,
          coverageYear: params.year ?? null,
        },
        candidateZips,
      );
    }

    // --- decide shards to process -------------------------------------------
    const processedBefore = building.processedShards();
    const toProcess: Array<{ url: string; kind: ProviderKind }> = [];
    let unchangedSkipped = 0;
    // Shards verified unchanged this build (HEAD ETag/Last-Modified match):
    // their previously ingested records legitimately count as current-build
    // success, unlike historical rows inherited from a copied database.
    const currentBuildVerifiedUnchanged = new Set<string>();
    const groups: Array<{ kind: ProviderKind; urls: string[] }> = [
      { kind: "individual", urls: requiredIndiv },
      { kind: "facility", urls: requiredFac },
    ];
    for (const g of groups) {
      for (const url of g.urls) {
        if (processAll) {
          toProcess.push({ url, kind: g.kind });
          continue;
        }
        const row = processedBefore.get(url);
        if (!row || row.status !== "ok") {
          toProcess.push({ url, kind: g.kind });
          continue;
        }
        const head = await this.ds.downloader.head(url);
        const changed =
          (head.etag !== null && row.etag !== null && head.etag !== row.etag) ||
          (head.lastModified !== null && row.lastModified !== null && head.lastModified !== row.lastModified) ||
          (head.etag === null && head.lastModified === null);
        if (changed) toProcess.push({ url, kind: g.kind });
        else {
          unchangedSkipped++;
          currentBuildVerifiedUnchanged.add(url);
        }
      }
    }
    // Shards removed upstream (reconciliation happens at publish time).
    const requiredSet = new Set(requiredAll);
    const removedUrls = [...processedBefore.keys()].filter((u) => !requiredSet.has(u) && processedBefore.get(u)?.status === "ok");

    // --- parallel ingestion jobs ------------------------------------------------
    // Fixed-size jobs (default 5 shards, config.shardsPerJob) partition the
    // combined individual+facility shard list; ALL jobs run concurrently.
    // Within a job, shards are handled one at a time: download -> stream-
    // parse -> serialized SQLite write -> delete raw -> next shard. Global
    // download concurrency is capped by the downloader semaphore
    // (maxConcurrentDownloads); SQLite writes are serialized through a
    // single-writer chain so shard transactions never overlap. Every job
    // leases its five shard paths BEFORE downloading anything, so LRU
    // cleanup can never evict a file another job still needs (the raw
    // cache may temporarily exceed its configured limit while leased).
    const errors: FileError[] = [];
    const filesDownloaded: FileAccess[] = [];
    // Per-build metrics isolation: snapshot lifetime downloader counters at
    // build start and report only deltas plus build-scoped peaks. Lifetime
    // totals remain available (progress.processLifetime / getStats()).
    const dlStatsStart = this.ds.downloader.getStats();
    this.ds.downloader.resetBuildPeaks();
    // Current-build shard outcomes. Publication requires every required
    // shard to be in committed|verifiedUnchanged and none in failed —
    // historical processed_shards rows inherited from the copied active DB
    // never count as current-build success on their own.
    const currentBuildCommitted = new Set<string>();
    const currentBuildFailed = new Set<string>();
    let downloadsFailed = 0;
    const jobs = partitionJobs(toProcess, shardsPerJob);
    let jobsCompleted = 0;
    let activeJobs = 0;
    let shardsDownloaded = 0;
    let bytesDownloaded = 0;
    let shardsCommitted = 0;
    let shardsFailed = 0;
    let shardsParsing = 0;
    let shardsWaitingWrite = 0;
    let downloadMs = 0;
    let parseMsTotal = 0;
    let ingestMs = 0;
    let rawBytesCurrent = 0;
    let peakRawCacheBytes = 0;

    const noteRawBytes = async (): Promise<void> => {
      try {
        const entries = await this.ds.cache.listEntries();
        const required = new Set(requiredAll);
        rawBytesCurrent = entries
          .filter((e) => required.has(e.url))
          .reduce((sum, e) => sum + e.sizeBytes, 0);
        peakRawCacheBytes = Math.max(peakRawCacheBytes, rawBytesCurrent);
      } catch {
        // Progress accounting only; never fail ingestion for it.
      }
    };

    // Serialized SQLite writer (single chain): one shard transaction at a
    // time on the shared building connection. A job awaits its write before
    // parsing the next shard, bounding buffered records to one shard/job.
    // Queue wait (enqueue -> writer start) is measured separately from the
    // transaction execution itself (ingestMs).
    let writeChain: Promise<void> = Promise.resolve();
    let writerPending = 0;
    let maxWriterQueueDepth = 0;
    let totalWriteWaitMs = 0;
    const enqueueWrite = (fn: () => void): Promise<void> => {
      const enqueuedAt = Date.now();
      shardsWaitingWrite++;
      writerPending++;
      maxWriterQueueDepth = Math.max(maxWriterQueueDepth, writerPending);
      const run = writeChain.then(() => {
        totalWriteWaitMs += Date.now() - enqueuedAt;
        writerPending--;
        const t = performance.now();
        fn();
        ingestMs += performance.now() - t;
      });
      writeChain = run.then(
        () => undefined,
        () => undefined,
      );
      return run.finally(() => {
        shardsWaitingWrite--;
      });
    };

    const processOneShard = async (item: { url: string; kind: ProviderKind }): Promise<void> => {
      let stage: "download" | "parse" | "write" = "download";
      try {
        const tDl = Date.now();
        const res = await this.ds.ensureDataFile(item.url, {
          // Previously-failed shards may sit in the raw cache within TTL
          // (e.g. malformed bytes); force a fresh download so retry works.
          force: !!params.force || processedBefore.get(item.url)?.status === "error",
        });
        downloadMs += Date.now() - tDl;
        shardsDownloaded++;
        bytesDownloaded += res.bytesDownloaded;
        filesDownloaded.push({
          url: item.url,
          cache: res.source,
          bytesDownloaded: res.bytesDownloaded,
          downloadedAt: res.entry.downloadedAt,
          sizeBytes: res.entry.sizeBytes,
        });
        await noteRawBytes();
        stage = "parse";
        shardsParsing++;
        const retained: NormalizedProvider[] = [];
        const tParse = Date.now();
        try {
          for await (const raw of streamJsonArray(res.entry.filePath)) {
            const prov = normalizeProvider(raw, item.kind);
            if (!prov) continue;
            // Retain only geographically relevant addresses (candidate/covered
            // ZIPs). The provider survives if it has at least one relevant
            // address; unrelated secondary addresses (e.g. out-of-area or
            // ZIP variants outside coverage) are not stored.
            const localAddresses = prov.addresses.filter(
              (a) => a.zip && retainZips.has(a.zip.slice(0, 5)),
            );
            if (localAddresses.length > 0) retained.push({ ...prov, addresses: localAddresses });
          }
        } finally {
          parseMsTotal += Date.now() - tParse;
          shardsParsing--;
        }
        stage = "write";
        await enqueueWrite(() => {
          building.ingestShardRecords(item.url, item.kind, res.entry, retained);
        });
        currentBuildCommitted.add(item.url);
        shardsCommitted++;
        // Success: delete the raw shard immediately (lease released by job).
        await this.ds.cache.deleteEntry(res.entry).catch(() => undefined);
        await noteRawBytes();
      } catch (err) {
        // Failure (download, parse, or DB write): roll back is handled by
        // ingestShardRecords' transaction; the raw file is retained for
        // retry and the shard is NOT marked successful.
        if (stage === "download") downloadsFailed++;
        currentBuildFailed.add(item.url);
        shardsFailed++;
        const msg = err instanceof Error ? err.message : String(err);
        errors.push({ url: item.url, error: msg });
        try {
          building.markShardError(item.url, item.kind, msg);
        } catch {
          // Error recording must never break other jobs.
        }
      }
    };

    const runJob = async (job: Array<{ url: string; kind: ProviderKind }>): Promise<void> => {
      activeJobs++;
      const releases = new Map<string, () => void>();
      try {
        // Lease all of this job's shard paths BEFORE any download starts.
        for (const item of job) {
          if (this.jobFaults.failLeaseForUrls?.has(item.url)) {
            throw new Error(`injected lease failure for ${item.url}`);
          }
          releases.set(item.url, await this.ds.cache.acquireLease(this.ds.cache.filePathForUrl(item.url)));
        }
        for (const item of job) {
          try {
            await processOneShard(item);
          } finally {
            const release = releases.get(item.url);
            if (release) {
              release();
              releases.delete(item.url);
            }
          }
        }
      } finally {
        for (const release of releases.values()) release();
        releases.clear();
        activeJobs--;
        jobsCompleted++;
      }
    };

    // Periodic build monitoring (30s): throughput window, active downloads,
    // parsing/writer queues, raw cache size, RSS (+peak), event-loop p95.
    // Timer and event-loop monitor are always cleaned up in the finally.
    const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
    eventLoopDelay.enable();
    let peakRssBytes = process.memoryUsage().rss;
    const sampleRss = (): number => {
      const rss = process.memoryUsage().rss;
      peakRssBytes = Math.max(peakRssBytes, rss);
      return rss;
    };
    let lastWindowBytes = bytesDownloaded;
    let lastWindowAt = Date.now();
    const monitorTimer = setInterval(() => {
      const now = Date.now();
      const rss = sampleRss();
      const dlStats = this.ds.downloader.getStats();
      const windowMBps = windowThroughputMBps(lastWindowBytes, lastWindowAt, bytesDownloaded, now);
      const cumulativeMBps = windowThroughputMBps(0, ensureStartedAt, bytesDownloaded, now);
      lastWindowBytes = bytesDownloaded;
      lastWindowAt = now;
      this.ds.log(
        `[build monitor] elapsed=${((now - ensureStartedAt) / 1000).toFixed(0)}s ` +
          `downloaded=${(bytesDownloaded / 1_000_000).toFixed(1)}MB window=${windowMBps.toFixed(2)}MB/s cumulative=${cumulativeMBps.toFixed(2)}MB/s ` +
          `activeDownloads=${dlStats.activeDownloads} maxActiveDownloads=${dlStats.buildMaxActiveDownloads} ` +
          `parsing=${shardsParsing} waitingWrite=${shardsWaitingWrite} writerQueue=${writerPending} ` +
          `rawCache=${(rawBytesCurrent / 1048576).toFixed(1)}MB peakRawCache=${(peakRawCacheBytes / 1048576).toFixed(1)}MB ` +
          `rss=${(rss / 1048576).toFixed(0)}MB peakRss=${(peakRssBytes / 1048576).toFixed(0)}MB ` +
          `eventLoopP95=${(eventLoopDelay.percentile(95) / 1e6).toFixed(1)}ms ` +
          `committed=${shardsCommitted} failed=${shardsFailed} jobsActive=${activeJobs}/${jobs.length}`,
      );
    }, 30_000);
    try {
      const settled = await Promise.allSettled(jobs.map((job) => runJob(job)));
      // Inspect every settled result: a job that failed before/during
      // processing (e.g. lease acquisition) must record each of its
      // unprocessed shards as failed in THIS build — historical ok rows
      // inherited from the copied active DB must never mask it.
      settled.forEach((outcome, jobIdx) => {
        if (outcome.status !== "rejected") return;
        const job = jobs[jobIdx] ?? [];
        const msg = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        for (const item of job) {
          if (currentBuildCommitted.has(item.url) || currentBuildFailed.has(item.url)) continue;
          currentBuildFailed.add(item.url);
          shardsFailed++;
          errors.push({ url: item.url, error: `job failed before processing: ${msg}` });
          try {
            building.markShardError(item.url, item.kind, msg);
          } catch {
            // Building DB unavailable; the error is still reported above.
          }
        }
      });
    } finally {
      clearInterval(monitorTimer);
      sampleRss();
      eventLoopDelay.disable();
    }
    const eventLoopDelayP95Ms = eventLoopDelay.percentile(95) / 1e6;
    const dlStats = this.ds.downloader.getStats();
    await noteRawBytes();
    this.ds.log(
      `Ambetter local database ${mode}: ${center.label} ${radius}mi — ` +
        `${jobs.length} parallel jobs (${this.ds.config.shardsPerJob} shards/job), ` +
        `${shardsCommitted} committed, ${shardsFailed} failed, ${unchangedSkipped} unchanged skipped, ` +
        `peak raw cache ${(peakRawCacheBytes / 1048576).toFixed(1)} MB`,
    );

    // Reconcile removed shards inside the building generation.
    if (removedUrls.length > 0) building.removeShards(removedUrls);

    const buildingCounts = building.counts();
    const processedAfter = building.processedShards();
    const indivOk = requiredIndiv.filter((u) => processedAfter.get(u)?.status === "ok").length;
    const facOk = requiredFac.filter((u) => processedAfter.get(u)?.status === "ok").length;
    // Publication gate: every required shard must have succeeded in THIS
    // build (committed now, or verified unchanged via HEAD). Historical
    // processed_shards rows copied from the active DB do not count.
    const currentBuildOkCount = requiredAll.filter(
      (u) => currentBuildCommitted.has(u) || currentBuildVerifiedUnchanged.has(u),
    ).length;
    const allOk =
      currentBuildOkCount === requiredAll.length &&
      !requiredAll.some((u) => currentBuildFailed.has(u)) &&
      errors.length === 0;
    const integrity = building.integrityOk();

    const progress: CoverageProgress = {
      status: "partial",
      individualShardsProcessed: indivOk,
      individualShardsTotal: requiredIndiv.length,
      facilityShardsProcessed: facOk,
      facilityShardsTotal: requiredFac.length,
      providersRetained: buildingCounts.providers,
      facilitiesRetained: buildingCounts.facilities,
      unresolvedAddresses: buildingCounts.unresolvedAddresses,
      rawShardsCached: await this.countRawCached(requiredAll),
      batches: jobs.length,
      maxBatchSize: jobs.reduce((m, j) => Math.max(m, j.length), 0),
      jobsTotal: jobs.length,
      jobsCompleted,
      activeJobs: 0,
      shardsPerJob: this.ds.config.shardsPerJob,
      shardsSelected: toProcess.length + unchangedSkipped,
      shardsDownloaded,
      shardsParsing: 0,
      shardsWaitingWrite: 0,
      shardsCommitted,
      shardsFailed,
      rawCacheBytes: rawBytesCurrent,
      peakRawCacheBytes,
      downloadMs,
      parseMs: parseMsTotal,
      ingestMs,
      bytesDownloaded,
      maxActiveDownloads: dlStats.buildMaxActiveDownloads,
      downloadQueueWaitMs: dlStats.totalQueueWaitMs - dlStatsStart.totalQueueWaitMs,
      downloadNetworkMs: dlStats.totalNetworkMs - dlStatsStart.totalNetworkMs,
      downloadsSucceeded: shardsDownloaded,
      downloadsFailed,
      processLifetime: {
        queueWaitMs: dlStats.totalQueueWaitMs,
        networkMs: dlStats.totalNetworkMs,
        bytesDownloaded: dlStats.totalBytesDownloaded,
        maxActiveDownloads: dlStats.maxActiveDownloads,
      },
      sqliteQueueWaitMs: totalWriteWaitMs,
      sqliteTransactionMs: ingestMs,
      maxWriterQueueDepth,
      peakRssBytes,
      eventLoopDelayP95Ms,
    };

    const baseResult = {
      location: { ...locInfo, missingZipCount: missingZips.size },
      areaId,
      mode,
      fresh: false,
      stale: active ? !fresh : false,
      databaseAgeDays,
      builtAt,
      lastRefreshAt,
      sourceIndexUrl: manifestResult.indexUrlUsed,
      progress,
      errors,
      files_downloaded: filesDownloaded,
      timings: {
        downloadMs: dlStats.totalNetworkMs - dlStatsStart.totalNetworkMs,
        ingestMs,
        totalMs: Date.now() - ensureStartedAt,
        queueWaitMs: dlStats.totalQueueWaitMs - dlStatsStart.totalQueueWaitMs,
        networkMs: dlStats.totalNetworkMs - dlStatsStart.totalNetworkMs,
        parseMs: parseMsTotal,
        sqliteQueueWaitMs: totalWriteWaitMs,
        sqliteTransactionMs: ingestMs,
        peakRssBytes,
        eventLoopDelayP95Ms,
        maxActiveDownloads: dlStats.buildMaxActiveDownloads,
      },
    };

    if (allOk && integrity) {
      const nowIso = new Date(nowMs).toISOString();
      building.setMeta("last_refresh_at", nowIso);
      if (!building.getMeta("built_at")) building.setMeta("built_at", nowIso);
      building.setMeta("source_index_url", manifestResult.indexUrlUsed);
      building.setAreaComplete(areaId, true, nowIso);
      const publishedBuiltAt = building.getMeta("built_at") ?? nowIso;
      let publishError: string | null = null;
      try {
        await this.publishBuilding();
      } catch (err) {
        publishError = err instanceof Error ? err.message : String(err);
        errors.push({
          url: manifestResult.indexUrlUsed,
          error: `publish failed: ${publishError}; previous active database preserved (building retained for resume)`,
        });
      }
      if (publishError === null) {
        progress.status = "complete";
      const result: CoverageResult = {
        ...baseResult,
        status: "ok",
        completeness: {
          status: "complete",
          shardsChecked: indivOk + facOk,
          shardsSelected: requiredAll.length,
          shardsTotal: requiredAll.length,
        },
        fresh: true,
        stale: false,
        builtAt: publishedBuiltAt,
        lastRefreshAt: nowIso,
        databaseAgeDays: 0,
        message:
          `Local database ${mode === "build" ? "built" : mode === "expand" ? "expanded" : "refreshed"} for ${center.label} ` +
          `(${radius} miles, ${candidateZips.size} candidate ZIPs, ${indivOk + facOk} shards processed, ${unchangedSkipped} unchanged skipped).`,
      };
        this.logProgress(result);
        return result;
      }
    }

    // Verification or publication failed: active DB untouched, building retained for resume.
    progress.status = active || indivOk + facOk > 0 ? "partial" : "unavailable";
    const result: CoverageResult = {
      ...baseResult,
      status: progress.status === "unavailable" ? "unavailable" : "partial",
      completeness: {
        status: progress.status === "unavailable" ? "unavailable" : "partial",
        reason:
          `Build incomplete: ${errors.length} shard failure(s), integrity check, or publication failed (see errors); ` +
          "the previous active database (if any) is preserved unchanged.",
        shardsChecked: indivOk + facOk,
        shardsSelected: requiredAll.length,
        shardsTotal: requiredAll.length,
      },
      message: `Geographic build for ${center.label} is incomplete (${indivOk}/${requiredIndiv.length} provider and ${facOk}/${requiredFac.length} facility shards). Retry to resume from the building database.`,
    };
    this.logProgress(result);
    return result;
  }

  private async countRawCached(urls: string[]): Promise<number> {
    const entries = await this.ds.cache.listEntries();
    const have = new Set(entries.map((e) => e.url));
    return urls.filter((u) => have.has(u)).length;
  }

  /** Test-only fault injection for publication-step failure tests. */
  private publishFaults: { failMoveToPrevious?: boolean; failPromote?: boolean } = {};
  setPublishFaultInjectionForTest(faults: { failMoveToPrevious?: boolean; failPromote?: boolean }): void {
    this.publishFaults = faults;
  }

  /** Test-only fault injection: lease acquisition fails for these shard URLs. */
  private jobFaults: { failLeaseForUrls?: Set<string> } = {};
  setJobFaultInjectionForTest(faults: { failLeaseForUrls?: Set<string> }): void {
    this.jobFaults = faults;
  }

  /**
   * Atomically promote building.db to active.db.
   * Failure policy: no step's error is suppressed. The old active DB is
   * moved to previous.db and verified (exists + integrity) BEFORE the
   * building DB is promoted; if promotion fails, the previous generation
   * is rolled back to active.db and the error propagates to the caller.
   */
  private async publishBuilding(): Promise<void> {
    const cfg = this.ds.config;
    this.buildingDb?.close();
    this.buildingDb = null;
    this.activeDb?.close();
    this.activeDb = null;
    const hadActive = existsSync(cfg.geoActiveDbPath);
    let movedToPrevious = false;
    try {
      if (hadActive) {
        if (this.publishFaults.failMoveToPrevious) {
          throw new Error("injected publish failure: move active to previous");
        }
        await rm(cfg.geoPreviousDbPath, { force: true });
        await rm(`${cfg.geoPreviousDbPath}-wal`, { force: true });
        await rm(`${cfg.geoPreviousDbPath}-shm`, { force: true });
        await rename(cfg.geoActiveDbPath, cfg.geoPreviousDbPath);
        movedToPrevious = true;
        // Verify preservation of the old generation before promoting.
        if (!existsSync(cfg.geoPreviousDbPath)) {
          throw new Error("publish verification failed: previous.db missing after move");
        }
        const check = new GeoDatabase(cfg.geoPreviousDbPath);
        await check.open();
        const ok = check.integrityOk();
        check.close();
        if (!ok) throw new Error("publish verification failed: integrity_check failed on preserved previous.db");
        // WAL sidecars of the retired generation must not leak into the new one.
        await rm(`${cfg.geoActiveDbPath}-wal`, { force: true });
        await rm(`${cfg.geoActiveDbPath}-shm`, { force: true });
      }
      if (this.publishFaults.failPromote) {
        throw new Error("injected publish failure: promote building to active");
      }
      await rename(cfg.geoBuildingDbPath, cfg.geoActiveDbPath);
      await rm(`${cfg.geoBuildingDbPath}-wal`, { force: true });
      await rm(`${cfg.geoBuildingDbPath}-shm`, { force: true });
    } catch (err) {
      // Roll back: restore the previous generation as active when promotion
      // did not complete. The building file stays put for resume.
      try {
        if (movedToPrevious && !existsSync(cfg.geoActiveDbPath) && existsSync(cfg.geoPreviousDbPath)) {
          await rename(cfg.geoPreviousDbPath, cfg.geoActiveDbPath);
        }
      } catch {
        // Rollback failure is secondary; the original error propagates.
      }
      throw err;
    }
    this.activeDb = new GeoDatabase(cfg.geoActiveDbPath);
    await this.activeDb.open();
  }

  private unavailableResult(
    params: GeoEnsureParams,
    radius: number,
    message: string,
    locInfo?: CoverageResult["location"],
    active?: GeoDatabase | null,
  ): CoverageResult {
    const parsed = parseLocationInput(params.location);
    return {
      status: "unavailable",
      completeness: {
        status: "unavailable",
        reason: message,
        shardsChecked: 0,
        shardsSelected: 0,
        shardsTotal: 0,
      },
      location:
        locInfo ??
        (parsed.zip || parsed.city
          ? {
              label: params.location.toString(),
              centerZip: parsed.zip ?? "",
              centerLat: 0,
              centerLon: 0,
              city: parsed.city ?? "",
              state: parsed.state ?? "",
              radiusMiles: radius,
              bufferMiles: 0,
              candidateZipCount: 0,
              missingZipCount: 0,
            }
          : null),
      areaId: null,
      mode: "unavailable",
      fresh: false,
      stale: Boolean(active),
      databaseAgeDays: null,
      builtAt: active?.getMeta("built_at") ?? null,
      lastRefreshAt: active?.getMeta("last_refresh_at") ?? null,
      sourceIndexUrl: active?.getMeta("source_index_url") ?? null,
      progress: {
        status: "unavailable",
        individualShardsProcessed: 0,
        individualShardsTotal: 0,
        facilityShardsProcessed: 0,
        facilityShardsTotal: 0,
        providersRetained: 0,
        facilitiesRetained: 0,
        unresolvedAddresses: 0,
        rawShardsCached: 0,
        batches: 0,
        maxBatchSize: 0,
        jobsTotal: 0,
        jobsCompleted: 0,
        activeJobs: 0,
        shardsPerJob: this.ds.config.shardsPerJob,
        shardsSelected: 0,
        shardsDownloaded: 0,
        shardsParsing: 0,
        shardsWaitingWrite: 0,
        shardsCommitted: 0,
        shardsFailed: 0,
        rawCacheBytes: 0,
        peakRawCacheBytes: 0,
        downloadMs: 0,
        parseMs: 0,
        ingestMs: 0,
        bytesDownloaded: 0,
        maxActiveDownloads: 0,
        downloadQueueWaitMs: 0,
        downloadNetworkMs: 0,
        sqliteQueueWaitMs: 0,
        sqliteTransactionMs: 0,
        maxWriterQueueDepth: 0,
        peakRssBytes: 0,
        eventLoopDelayP95Ms: 0,
        downloadsSucceeded: 0,
        downloadsFailed: 0,
      },
      errors: [{ url: this.ds.config.indexUrl, error: message }],
      files_downloaded: [],
      timings: { downloadMs: 0, ingestMs: 0, totalMs: 0 },
      message,
    };
  }
}

function requiredUrlsFromProcessed(processed: Map<string, { url: string }>): string[] {
  return [...processed.keys()];
}
