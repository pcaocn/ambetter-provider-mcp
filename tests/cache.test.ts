import { readdir } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { expireEntry, individual, makeDataSource, makeMockFetch, shardUrl } from "./fixtures.js";

describe("temporary download cache (spec tests 6-10)", () => {
  it("reuses an unexpired cached file without re-downloading (test 6)", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    const url = shardUrl("individual", 0);
    const first = await ds.ensureDataFile(url);
    expect(first.source).toBe("miss");
    expect(first.bytesDownloaded).toBeGreaterThan(0);
    const second = await ds.ensureDataFile(url);
    expect(second.source).toBe("hit");
    expect(second.bytesDownloaded).toBe(0);
    expect(mock.getCount(url)).toBe(1);
  });

  it("revalidates an expired entry conditionally and re-downloads when changed (test 7)", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    const url = shardUrl("individual", 0);
    await ds.ensureDataFile(url);
    await expireEntry(ds, url);
    // Same ETag upstream -> 304 revalidation, no body bytes downloaded.
    const revalidated = await ds.ensureDataFile(url);
    expect(revalidated.source).toBe("revalidated");
    expect(revalidated.bytesDownloaded).toBe(0);
    expect(mock.getCount(url)).toBe(2); // initial GET + one conditional GET answered 304
    // Expired again + upstream body changed (new etag via different body length won't change our mock etag;
    // force the mismatch by pointing the entry etag elsewhere).
    await expireEntry(ds, url);
    const entry = await ds.cache.readEntry(url);
    if (!entry) throw new Error("entry missing");
    entry.etag = '"stale-etag"';
    await ds.cache.writeEntry(entry);
    const refreshed = await ds.ensureDataFile(url);
    expect(refreshed.source).toBe("miss");
    expect(refreshed.bytesDownloaded).toBeGreaterThan(0);
  });

  it("force bypasses TTL and re-downloads (test 7, force half)", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    const url = shardUrl("individual", 0);
    await ds.ensureDataFile(url);
    const forced = await ds.ensureDataFile(url, { force: true });
    expect(forced.source).toBe("miss");
    expect(mock.getCount(url)).toBe(2);
  });

  it("failed downloads leave no valid-looking cache file or entry (test 8)", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    const url = shardUrl("individual", 0);
    mock.failUrls.add(url);
    await expect(ds.ensureDataFile(url)).rejects.toThrow(/HTTP 500/);
    expect(await ds.cache.readEntry(url)).toBeNull();
    const downloads = await readdir(ds.cache.downloadsDir);
    expect(downloads.some((n) => n.includes(".part"))).toBe(false);
    expect(downloads).toHaveLength(0);
  });

  it("concurrent requests for one URL share a single download (test 9)", async () => {
    const mock = makeMockFetch({ delayMs: 60 });
    const ds = await makeDataSource(mock.fetchFn);
    const url = shardUrl("individual", 0);
    const [a, b, c] = await Promise.all([
      ds.ensureDataFile(url),
      ds.ensureDataFile(url),
      ds.ensureDataFile(url),
    ]);
    expect(mock.getCount(url)).toBe(1);
    expect(a.entry.filePath).toBe(b.entry.filePath);
    expect(b.entry.filePath).toBe(c.entry.filePath);
  });

  it("cleanup removes expired entries but never files in use (test 10)", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    const url = shardUrl("individual", 0);
    const res = await ds.ensureDataFile(url);
    await expireEntry(ds, url);
    await ds.cache.withLease(res.entry.filePath, async () => {
      await ds.cache.cleanup({
        busyPaths: ds.downloader.inflightPaths(),
      });
      // Still leased -> cleanup must have preserved it.
      expect(await ds.cache.readEntry(url)).not.toBeNull();
    });
    await ds.cache.cleanup({});
    expect(await ds.cache.readEntry(url)).toBeNull();
  });

  it("records checksum/size/etag metadata and stores under temp cache", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    const res = await ds.ensureDataFile(shardUrl("individual", 0));
    expect(res.entry.checksumSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(res.entry.sizeBytes).toBeGreaterThan(0);
    expect(res.entry.etag).toContain("provider_individual");
    expect(res.entry.filePath).toContain(ds.config.cacheDir);
    void individual; // (fixture import sanity)
  });
});
