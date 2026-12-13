import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "__pycache__", "data"]);

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else out.push(full);
  }
  return out;
}

describe("TypeScript-only project (spec test 14)", () => {
  it("contains no Python files anywhere in the repo", async () => {
    const files = await walk(repoRoot);
    const pyFiles = files.filter((f) => f.endsWith(".py"));
    expect(pyFiles).toEqual([]);
    const srcFiles = files.filter(
      (f) => f.includes(`${path.sep}src${path.sep}`) && path.basename(f) !== ".DS_Store",
    );
    expect(srcFiles.length).toBeGreaterThan(0);
    expect(srcFiles.every((f) => f.endsWith(".ts"))).toBe(true);
  });

  it("package.json declares no Python runtime/dependency and builds with tsc", async () => {
    const pkg = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const allText = JSON.stringify(pkg).toLowerCase();
    expect(allText).not.toContain("python");
    expect(pkg.scripts?.build).toContain("tsc");
    expect(Object.keys(pkg.dependencies ?? {})).toContain("@modelcontextprotocol/sdk");
  });

  it("no source file shells out to python (documentation strings excluded)", async () => {
    const files = (await walk(path.join(repoRoot, "src"))).filter((f) => f.endsWith(".ts"));
    for (const file of files) {
      const text = await readFile(file, "utf8");
      expect(text).not.toMatch(/child_process|execSync|spawnSync/);
      expect(text).not.toMatch(/["'`]python3?["'`]/);
    }
  });
});
