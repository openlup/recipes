import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RECIPE_AST_GREP_RULES } from "@openlup/platform/recipe-guardrails";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rulesDir = path.join(repoRoot, ".ast-grep", "rules");

mkdirSync(rulesDir, { recursive: true });

const expectedFiles = new Set(Object.keys(RECIPE_AST_GREP_RULES));
for (const existing of readdirSync(rulesDir)) {
  if (!expectedFiles.has(existing)) {
    rmSync(path.join(rulesDir, existing), { recursive: true, force: true });
  }
}

for (const [filename, content] of Object.entries(RECIPE_AST_GREP_RULES)) {
  if (filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
    throw new Error(`Unsafe ast-grep rule filename: ${filename}`);
  }
  writeFileSync(path.join(rulesDir, filename), content, "utf8");
}
