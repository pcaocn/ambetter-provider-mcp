import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../src/config.js";
import { FileCache } from "../src/ambetter/cache.js";
import { Downloader } from "../src/ambetter/downloader.js";
import { ZipDataset } from "../src/ambetter/geo-zip.js";
import { partitionJobs, windowThroughputMBps } from "../src/ambetter/geo-coverage.js";
import {
  individual,
  facility,
  makeDataSource,
  makeMockFetch,
  shardUrl,
} from "./fixtures.js";

const ROWS = [
  { zip: "75013", city: "Allen", state: "TX", latitude: 33.1, longitude: -96.66 },
  { zip: "78503", city: "McAllen", state: "TX", latitude: 26.28, longitude: -98.22 },
];

function allenDoc() {
  return individual({
    addresses: [{ address: "1105 Central Expy N", city: "Allen", state: "TX", zip: "75013", phone: "9727471000" }],
  });
}
const cvsAllen = () =>
  facility({
    npi: "7777777777",
    facility_name: "CVS #08394",
    facility_type: ["PHARMACY"],
    addresses: [{ address: "1210 N Alma Dr", city: "Allen", state: "TX", zip: "75013", phone: "2143830174" }],
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("download concurrency default (spec section 1)", () => {
  it("defaults AMBETTER_MAX_CONCURRENT_DOWNLOADS to 4", () => {
    expect(loadConfig({}).maxConcurrentDownloads).toBe(4);
  });

  it("environment override still works and invalid values are rejected", () => {
    expect(loadConfig({ AMBETTER_MAX_CONCURRENT_DOWNLOADS: "7" }).maxConcurrentDownloads).toBe(7);
    expect(loadConfig({ AMBETTER_MAX_CONCURRENT_DOWNLOADS: "1" }).maxConcurrentDownloads).toBe(1);
    expect(() => loadConfig({ AMBETTER_MAX_CONCURRENT_DOWNLOADS: "0" })).toThrow(/AMBETTER_MAX_CONCURRENT_DOWNLOADS/);
    expect(() => loadConfig({ AMBETTER_MAX_CONCURRENT_DOWNLOADS: "abc" })).toThrow(/AMBETTER_MAX_CONCURRENT_DOWNLOADS/);
  });

  it("job partitioning is independent of download concurrency (5 shards/job)", () => {
    expect(partitionJobs([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])).toHaveLength(3);
    expect(loadConfig({}).shardsPerJob).toBe(5);
  });
});

describe("downloader instrumentation", () => {
  it("separates semaphore queue wait from network time and caps concurrency at 1", async () => {
    const mock = makeMockFetch({
      individualShards: [[allenDoc()]],
      facilityShards: [[cvsAllen()]],
      delayMs: 60,
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "ambetter-dl-test-"));
    const cache = new FileCache(path.join(root, "cache"));
    await cache.init();
    const dl = new Downloader(cache, {
      requestTimeoutMs: 5000,
      maxConcurrentDownloads: 1,
      logger: () => undefined,
      fetchFn: mock.fetchFn,
    });
    const [a, b] = await Promise.all([
      dl.ensure(shardUrl("individual", 0), { ttlSeconds: 3600 }),
      dl.ensure(shardUrl("facility", 0), { ttlSeconds: 3600 }),
    ]);
    const stats = dl.getStats();
    expect(stats.maxActiveDownloads).toBe(1);
    expect(stats.activeDownloads).toBe(0);
    expect(stats.totalQueueWaitMs).toBeGreaterThanOrEqual(25); // second download waited ~60ms for the slot
    expect(stats.totalNetworkMs).toBeGreaterThanOrEqual(100); // two ~60ms transfers
    expect(stats.totalBytesDownloaded).toBe(a.bytesDownloaded + b.bytesDownloaded);
    expect(stats.totalBytesDownloaded).toBeGreaterThan(0);
  });

  it("active download counters return to zero after a failed download", async () => {
    const mock = makeMockFetch({ individualShards: [[allenDoc()]], facilityShards: [] });
    const root = await mkdtemp(path.join(os.tmpdir(), "ambetter-dl-test-"));
    const cache = new FileCache(path.join(root, "cache"));
    await cache.init();
    const dl = new Downloader(cache, {
      requestTimeoutMs: 5000,
      maxConcurrentDownloads: 2,
      logger: () => undefined,
      fetchFn: mock.fetchFn,
    });
    const url = shardUrl("individual", 0);
    mock.failUrls.add(url);
    await expect(dl.ensure(url, { ttlSeconds: 3600 })).rejects.toThrow(/HTTP 500/);
    const stats = dl.getStats();
    expect(stats.activeDownloads).toBe(0);
    expect(stats.maxActiveDownloads).toBe(1);
  });
});

describe("window throughput calculation", () => {
  it("computes decimal MB/s between samples and guards degenerate inputs", () => {
    expect(windowThroughputMBps(0, 0, 10_000_000, 2000)).toBe(5);
    expect(windowThroughputMBps(5_000_000, 1000, 10_000_000, 3000)).toBe(2.5);
    expect(windowThroughputMBps(0, 1000, 0, 1000)).toBe(0); // zero elapsed
    expect(windowThroughputMBps(10_000_000, 0, 5_000_000, 1000)).toBe(0); // negative delta clamped
  });
});

describe("geo build instrumentation + monitor cleanup", () => {
  it("reports separated queue/network/parse/write/RSS/event-loop metrics", async () => {
    const mock = makeMockFetch({
      individualShards: [[allenDoc()], [allenDoc()]],
      facilityShards: [[cvsAllen()]],
    });
    const ds = await makeDataSource(mock.fetchFn, {
      zipDataset: new ZipDataset(ROWS),
      maxConcurrentDownloads: 4,
    });
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(res.status).toBe("ok");
    const p = res.progress;
    expect(p.maxActiveDownloads).toBeGreaterThanOrEqual(1);
    expect(p.maxActiveDownloads).toBeLessThanOrEqual(4);
    expect(p.downloadQueueWaitMs).toBeGreaterThanOrEqual(0);
    expect(p.downloadNetworkMs).toBeGreaterThanOrEqual(0);
    expect(p.sqliteQueueWaitMs).toBeGreaterThanOrEqual(0);
    expect(p.sqliteTransactionMs).toBeGreaterThan(0);
    expect(p.maxWriterQueueDepth).toBeGreaterThanOrEqual(1);
    expect(p.peakRssBytes).toBeGreaterThan(0);
    expect(Number.isFinite(p.eventLoopDelayP95Ms)).toBe(true);
    expect(p.eventLoopDelayP95Ms).toBeGreaterThanOrEqual(0);
    expect(res.timings?.networkMs).toBe(p.downloadNetworkMs);
    expect(res.timings?.queueWaitMs).toBe(p.downloadQueueWaitMs);
    expect(res.timings?.sqliteTransactionMs).toBe(p.sqliteTransactionMs);
    expect(res.timings?.peakRssBytes).toBe(p.peakRssBytes);
  });

  it("monitor interval is created and cleared on success", async () => {
    const mock = makeMockFetch({ individualShards: [[allenDoc()]], facilityShards: [[cvsAllen()]] });
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const setSpy = vi.spyOn(globalThis, "setInterval");
    const clearSpy = vi.spyOn(globalThis, "clearInterval");
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(res.status).toBe("ok");
    const monitorCalls = setSpy.mock.calls.filter((c) => c[1] === 30_000);
    expect(monitorCalls.length).toBeGreaterThanOrEqual(1);
    const handles = setSpy.mock.results.filter((_, i) => setSpy.mock.calls[i]?.[1] === 30_000).map((r) => r.value);
    for (const h of handles) {
      expect(clearSpy.mock.calls.some((c) => c[0] === h)).toBe(true);
    }
  });

  it("monitor interval is also cleared when a shard fails", async () => {
    const mock = makeMockFetch({
      individualShards: [[allenDoc()]],
      facilityShards: [[cvsAllen()]],
    });
    mock.bodies.set(shardUrl("individual", 0), "{broken");
    const ds = await makeDataSource(mock.fetchFn, { zipDataset: new ZipDataset(ROWS) });
    const setSpy = vi.spyOn(globalThis, "setInterval");
    const clearSpy = vi.spyOn(globalThis, "clearInterval");
    const res = await ds.geo.ensure({ location: "Allen, TX", radiusMiles: 30 });
    expect(res.status).toBe("partial");
    const monitorHandles = setSpy.mock.results
      .filter((_, i) => setSpy.mock.calls[i]?.[1] === 30_000)
      .map((r) => r.value);
    expect(monitorHandles.length).toBeGreaterThanOrEqual(1);
    for (const h of monitorHandles) {
      expect(clearSpy.mock.calls.some((c) => c[0] === h)).toBe(true);
    }
  });
});
