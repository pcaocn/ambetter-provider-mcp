/**
 * Minimal streaming parser for top-level JSON arrays.
 *
 * Ambetter provider/facility shards are ~110 MB top-level arrays of record
 * objects; loading one whole into memory just to search it is wasteful.
 * This generator reads the file in chunks and yields each top-level element
 * as it completes, tracking string/escape state and container depth so
 * commas/brackets inside strings or nested values never split a record.
 * Memory stays proportional to the largest single record.
 */
import { createReadStream } from "node:fs";

import { SchemaError } from "./manifest.js";

export async function* streamJsonArray(filePath: string): AsyncGenerator<unknown> {
  let started = false;
  let ended = false;
  let inString = false;
  let escaped = false;
  let depth = 0;
  let current = "";

  const flush = (text: string): unknown => {
    const trimmed = text.trim();
    if (!trimmed) return undefined;
    try {
      return JSON.parse(trimmed) as unknown;
    } catch (err) {
      const snippet = trimmed.slice(0, 120).replace(/\s+/g, " ");
      throw new SchemaError(
        `Malformed JSON element in ${filePath}: ${err instanceof Error ? err.message : String(err)} (near: ${snippet}...)`,
      );
    }
  };

  for await (const chunk of createReadStream(filePath, { encoding: "utf8", highWaterMark: 1024 * 1024 })) {
    const text = chunk as string;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i] as string;
      if (!started) {
        if (ch === " " || ch === "\n" || ch === "\r" || ch === "\t") continue;
        if (ch === "[") {
          started = true;
          continue;
        }
        throw new SchemaError(`Expected a top-level JSON array in ${filePath}`);
      }
      if (ended) break;
      if (inString) {
        current += ch;
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        current += ch;
      } else if (ch === "{" || ch === "[") {
        depth++;
        current += ch;
      } else if (ch === "}" || ch === "]") {
        if (depth === 0 && ch === "]") {
          const value = flush(current);
          current = "";
          ended = true;
          if (value !== undefined) yield value;
          break;
        }
        depth--;
        current += ch;
      } else if (ch === "," && depth === 0) {
        const value = flush(current);
        current = "";
        if (value !== undefined) yield value;
      } else {
        current += ch;
      }
    }
    if (ended) break;
  }
  if (!started) {
    throw new SchemaError(`Expected a top-level JSON array in ${filePath} (empty or unreadable file)`);
  }
  if (!ended) {
    throw new SchemaError(`Truncated JSON array in ${filePath}: missing closing "]"`);
  }
}

/** Collect a (small) JSON array file fully -- used for the plan catalog. */
export async function parseJsonArrayFile(filePath: string): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const item of streamJsonArray(filePath)) out.push(item);
  return out;
}
