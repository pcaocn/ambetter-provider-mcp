/**
 * ZIP-code geographic dataset (GeoNames US ZIP codes) used to:
 * - resolve a requested city/state or ZIP to center coordinates,
 * - generate the candidate ZIP set intersecting a search radius,
 * - compute approximate ZIP-centroid distances for retained records.
 *
 * ZIP/ZCTA geometry is approximated by ZIP centroids — a ZIP code area is
 * not identical to a Census ZCTA, and centroid distance is not address
 * distance. Candidate generation therefore uses a buffer beyond the
 * requested radius (max(10 mi, 15%)), and results label centroid-based
 * distances as such. ZIP3-prefix matching is never used as a substitute
 * for geographic filtering.
 */
import { inflateRawSync } from "node:zlib";
import { promises as fs } from "node:fs";
import path from "node:path";

import type { AmbetterDataSource } from "./data-source.js";
import { haversineMiles } from "./geo.js";

export const GEONAMES_ZIP_URL = "https://download.geonames.org/export/zip/US.zip";

export interface ZipRow {
  zip: string;
  city: string;
  state: string;
  latitude: number;
  longitude: number;
}

export type LocationInput =
  | string
  | { city?: string | null; state?: string | null; zip?: string | null };

export interface ResolvedCenter {
  label: string;
  zip: string;
  city: string;
  state: string;
  latitude: number;
  longitude: number;
}

export function parseLocationInput(input: LocationInput): { city?: string; state?: string; zip?: string } {
  if (typeof input !== "string") {
    const out: { city?: string; state?: string; zip?: string } = {};
    if (input.zip?.trim()) out.zip = input.zip.trim();
    if (input.city?.trim()) out.city = input.city.trim();
    if (input.state?.trim()) out.state = input.state.trim().toUpperCase();
    return out;
  }
  const text = input.trim();
  if (/^\d{5}$/.test(text)) return { zip: text };
  const comma = text.lastIndexOf(",");
  if (comma > 0) {
    const city = text.slice(0, comma).trim();
    const state = text.slice(comma + 1).trim().toUpperCase();
    if (city && /^[A-Z]{2}$/.test(state)) return { city, state };
  }
  const words = text.split(/\s+/).filter(Boolean);
  const last = words[words.length - 1]?.toUpperCase();
  if (words.length >= 2 && last && /^[A-Z]{2}$/.test(last)) {
    return { city: words.slice(0, -1).join(" "), state: last };
  }
  return { city: text };
}

export class ZipDataset {
  readonly rowsByZip = new Map<string, ZipRow>();
  readonly rows: ZipRow[] = [];

  constructor(rows: ZipRow[]) {
    for (const r of rows) {
      this.rows.push(r);
      if (!this.rowsByZip.has(r.zip)) this.rowsByZip.set(r.zip, r);
    }
  }

  static fromText(text: string): ZipDataset {
    const rows: ZipRow[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const fields = line.split("\t");
      if (fields.length < 6) continue;
      const zip = (fields[1] ?? "").trim();
      if (!/^\d{5}$/.test(zip)) continue;
      const city = (fields[2] ?? "").trim();
      // State code: first 2-letter uppercase token among fields 3..5.
      let state = "";
      for (const idx of [4, 3, 5]) {
        const v = (fields[idx] ?? "").trim().toUpperCase();
        if (/^[A-Z]{2}$/.test(v)) {
          state = v;
          break;
        }
      }
      if (!state) state = (fields[3] ?? "").trim().toUpperCase();
      // Latitude/longitude: first two decimal-number fields after the city.
      const nums: number[] = [];
      for (let i = 3; i < fields.length && nums.length < 2; i++) {
        const raw = (fields[i] ?? "").trim();
        if (/^-?\d+\.\d+$/.test(raw)) nums.push(Number(raw));
      }
      if (nums.length < 2 || !city) continue;
      rows.push({ zip, city, state, latitude: nums[0] as number, longitude: nums[1] as number });
    }
    return new ZipDataset(rows);
  }

  get size(): number {
    return this.rowsByZip.size;
  }

  centroid(zip: string): ZipRow | null {
    return this.rowsByZip.get(zip.slice(0, 5)) ?? null;
  }

  resolve(input: LocationInput): ResolvedCenter {
    const loc = parseLocationInput(input);
    if (loc.zip) {
      const row = this.centroid(loc.zip);
      if (!row) throw new Error(`Unknown ZIP code ${loc.zip}: not present in the ZIP dataset`);
      return {
        label: `${row.city}, ${row.state} ${row.zip}`,
        zip: row.zip,
        city: row.city,
        state: row.state,
        latitude: row.latitude,
        longitude: row.longitude,
      };
    }
    if (!loc.city) throw new Error("Location must include a ZIP code or a city (with state)");
    const cityNeedle = loc.city.toLowerCase();
    let matches = this.rows.filter((r) => r.city.toLowerCase() === cityNeedle);
    if (loc.state) matches = matches.filter((r) => r.state === loc.state);
    if (matches.length === 0) {
      throw new Error(
        `Location not found in ZIP dataset: ${loc.city}${loc.state ? `, ${loc.state}` : ""}`,
      );
    }
    if (!loc.state) {
      const states = [...new Set(matches.map((r) => r.state))];
      if (states.length > 1) {
        throw new Error(
          `City "${loc.city}" exists in multiple states (${states.join(", ")}); please qualify with a state or ZIP`,
        );
      }
    }
    const lat = matches.reduce((s, r) => s + r.latitude, 0) / matches.length;
    const lon = matches.reduce((s, r) => s + r.longitude, 0) / matches.length;
    let nearest = matches[0] as ZipRow;
    let best = Infinity;
    for (const r of matches) {
      const d = haversineMiles(lat, lon, r.latitude, r.longitude);
      if (d < best) {
        best = d;
        nearest = r;
      }
    }
    const state = loc.state ?? nearest.state;
    return {
      label: `${loc.city}, ${state} ${nearest.zip}`,
      zip: nearest.zip,
      city: loc.city,
      state,
      latitude: lat,
      longitude: lon,
    };
  }

  /**
   * Candidate ZIPs intersecting a radius around a center. A ZIP qualifies
   * when BOTH:
   * - its centroid lies within radius + buffer (buffer = max(10 mi, 15% of
   *   radius), approximating that ZIP areas extend beyond their centroids), and
   * - its city's center (mean of that city's ZIP centroids in the dataset)
   *   lies within the radius itself.
   * The city-center gate prevents a large neighboring city whose center is
   * outside the radius (e.g. Dallas at ~24mi from Allen for a 20mi search)
   * from being pulled in wholesale just because its edge ZIPs overlap the
   * buffered area, while cities centered inside the radius (Allen, Plano,
   * Frisco, McKinney) are fully included.
   */
  candidates(centerLat: number, centerLon: number, radiusMiles: number): { zips: Set<string>; bufferMiles: number } {
    const bufferMiles = Math.max(10, radiusMiles * 0.15);
    const limit = radiusMiles + bufferMiles;
    // City centers: average centroid per (city, state) over distinct ZIPs.
    const cityAcc = new Map<string, { lat: number; lon: number; n: number }>();
    for (const row of this.rowsByZip.values()) {
      const key = `${row.city.trim().toLowerCase()}|${row.state}`;
      const acc = cityAcc.get(key) ?? { lat: 0, lon: 0, n: 0 };
      acc.lat += row.latitude;
      acc.lon += row.longitude;
      acc.n++;
      cityAcc.set(key, acc);
    }
    const cityCenterWithin = (row: ZipRow): boolean => {
      const acc = cityAcc.get(`${row.city.trim().toLowerCase()}|${row.state}`);
      if (!acc) return true;
      return haversineMiles(centerLat, centerLon, acc.lat / acc.n, acc.lon / acc.n) <= radiusMiles;
    };
    const zips = new Set<string>();
    for (const row of this.rowsByZip.values()) {
      if (
        haversineMiles(centerLat, centerLon, row.latitude, row.longitude) <= limit &&
        cityCenterWithin(row)
      ) {
        zips.add(row.zip);
      }
    }
    return { zips, bufferMiles };
  }

  distanceMiles(fromLat: number, fromLon: number, zip: string): number | null {
    const row = this.centroid(zip);
    return row ? haversineMiles(fromLat, fromLon, row.latitude, row.longitude) : null;
  }
}

/** Minimal ZIP archive reader (stored/deflated entries) — no extra deps. */
export function unzipEntry(data: Buffer, wantedName?: string): string {
  const findU16 = (off: number) => data.readUInt16LE(off);
  const findU32 = (off: number) => data.readUInt32LE(off);
  // End of central directory (scan last 64 KiB).
  let eocd = -1;
  const scanStart = Math.max(0, data.length - 65557);
  for (let i = data.length - 22; i >= scanStart; i--) {
    if (data.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("ZIP dataset: end-of-central-directory record not found (corrupt download?)");
  const count = findU16(eocd + 10);
  let off = findU32(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (data.readUInt32LE(off) !== 0x02014b50) throw new Error("ZIP dataset: corrupt central directory");
    const method = findU16(off + 10);
    const compSize = findU32(off + 20);
    const nameLen = findU16(off + 28);
    const extraLen = findU16(off + 30);
    const commentLen = findU16(off + 32);
    const localOff = findU32(off + 42);
    const name = data.subarray(off + 46, off + 46 + nameLen).toString("utf8");
    if (!wantedName || name.toLowerCase().endsWith(wantedName.toLowerCase())) {
      if (data.readUInt32LE(localOff) !== 0x04034b50) throw new Error("ZIP dataset: corrupt local header");
      const lNameLen = findU16(localOff + 26);
      const lExtraLen = findU16(localOff + 28);
      const start = localOff + 30 + lNameLen + lExtraLen;
      const comp = data.subarray(start, start + compSize);
      const out = method === 8 ? inflateRawSync(comp) : method === 0 ? Buffer.from(comp) : null;
      if (!out) throw new Error(`ZIP dataset: unsupported compression method ${method} for ${name}`);
      return out.toString("utf8");
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`ZIP dataset: entry ${wantedName ?? ""} not found in archive`);
}

/**
 * Load the ZIP dataset through the temporary download cache (data/cache).
 * The archive is downloaded once per TTL window and the extracted text is
 * kept beside it; subsequent calls reuse both.
 */
export async function loadZipDataset(ds: AmbetterDataSource): Promise<ZipDataset> {
  const res = await ds.ensureDataFile(GEONAMES_ZIP_URL);
  const extractDir = path.join(ds.config.cacheDir, "geozip");
  const extractPath = path.join(extractDir, "US.txt");
  await fs.mkdir(extractDir, { recursive: true });
  let needExtract = true;
  try {
    const stat = await fs.stat(extractPath);
    if (stat.mtimeMs >= Date.parse(res.entry.downloadedAt)) needExtract = false;
  } catch {
    needExtract = true;
  }
  if (needExtract) {
    const buf = await fs.readFile(res.entry.filePath);
    let text: string;
    try {
      text = unzipEntry(buf, "US.txt");
    } catch {
      // Some mirrors serve the plain text directly.
      text = buf.toString("utf8");
      if (!text.includes("\t")) throw new Error("ZIP dataset download is neither a ZIP archive nor GeoNames text");
    }
    const tmp = `${extractPath}.tmp-${process.pid}`;
    await fs.writeFile(tmp, text, "utf8");
    await fs.rename(tmp, extractPath);
  }
  const text = await fs.readFile(extractPath, "utf8");
  const dataset = ZipDataset.fromText(text);
  if (dataset.size === 0) throw new Error("ZIP dataset parsed to zero rows (unexpected file format)");
  return dataset;
}
