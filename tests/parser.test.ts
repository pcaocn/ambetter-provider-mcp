import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { streamJsonArray } from "../src/ambetter/parser.js";

async function tempJson(text: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ambetter-parser-"));
  const file = path.join(dir, "data.json");
  await writeFile(file, text, "utf8");
  return file;
}

async function collect(file: string): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const item of streamJsonArray(file)) out.push(item);
  return out;
}

describe("streaming JSON array parser", () => {
  it("yields top-level elements without splitting on commas/brackets in strings", async () => {
    const file = await tempJson(
      JSON.stringify([
        { note: 'comma, here, and ] } "quotes" \\' },
        { nested: [1, 2, { deep: "]{" }] },
        42,
        "plain string",
        null,
      ]),
    );
    const items = await collect(file);
    expect(items).toHaveLength(5);
    expect(items[0]).toMatchObject({ note: expect.stringContaining("comma, here") });
    expect(items[2]).toBe(42);
    expect(items[4]).toBeNull();
  });

  it("handles pretty-printed arrays across many lines and chunks", async () => {
    const records = Array.from({ length: 500 }, (_, i) => ({ npi: String(1000000000 + i), v: i }));
    const file = await tempJson(JSON.stringify(records, null, 2));
    const items = await collect(file);
    expect(items).toHaveLength(500);
  });

  it("rejects non-array documents", async () => {
    const file = await tempJson('{"not": "an array"}');
    await expect(collect(file)).rejects.toThrow(/top-level JSON array/);
  });

  it("rejects truncated arrays", async () => {
    const file = await tempJson('[{"a": 1}, {"b": ');
    await expect(collect(file)).rejects.toThrow(/Truncated/);
  });

  it("rejects malformed elements with a schema error", async () => {
    const file = await tempJson("[{bad json}]");
    await expect(collect(file)).rejects.toThrow(/Malformed JSON element/);
  });
});
