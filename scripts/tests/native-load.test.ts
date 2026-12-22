import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { discoverRecipeDirectories } from "../generate-index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Vitest maps `.js` imports to `.ts`, so only plain Node shows what an application host can load.
it("loads every recipe server entry in Node without a bundler", () => {
  const entries = discoverRecipeDirectories(ROOT).map((dir) => pathToFileURL(path.join(dir, "server/index.ts")).href);
  expect(entries.length).toBeGreaterThan(0);
  const script = `const failed = [];
for (const entry of ${JSON.stringify(entries)}) await import(entry).catch((error) => failed.push(entry + ": " + error.message));
console.log(JSON.stringify(failed));`;
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script], {
    cwd: ROOT,
    encoding: "utf8",
  });
  expect(run.status, run.stderr).toBe(0);
  expect(JSON.parse(run.stdout)).toEqual([]);
}, 30_000);
