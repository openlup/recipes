import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditUpstreamDrift,
  formatUpstreamDriftMarkdown,
  type UpstreamDriftReport,
} from "../check-upstream-drift.ts";
import { syncRecipeIndex } from "../generate-index.ts";

const RECIPES_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT_PATH = path.resolve(RECIPES_ROOT, "scripts", "check-upstream-drift.ts");
const tempDirs: string[] = [];

function createTempCatalogCopy(): string {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "openlup-recipes-drift-"));
  tempDirs.push(tmpDir);
  cpSync(path.join(RECIPES_ROOT, "schema"), path.join(tmpDir, "schema"), { recursive: true });
  cpSync(path.join(RECIPES_ROOT, "payments", "adyen"), path.join(tmpDir, "payments", "adyen"), {
    recursive: true,
  });
  cpSync(path.join(RECIPES_ROOT, "payments", "mollie"), path.join(tmpDir, "payments", "mollie"), {
    recursive: true,
  });
  cpSync(
    path.join(RECIPES_ROOT, "fulfillment", "shipbob"),
    path.join(tmpDir, "fulfillment", "shipbob"),
    { recursive: true },
  );
  const synced = syncRecipeIndex({ recipesRoot: tmpDir });
  if (!synced.ok) {
    throw new Error(`Failed to sync temp catalog index: ${JSON.stringify(synced.issues)}`);
  }
  return tmpDir;
}

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, ["--experimental-strip-types", SCRIPT_PATH, ...args], {
    encoding: "utf8",
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("recipes/scripts/check-upstream-drift", () => {
  it("audits the committed catalog and emits valid JSON and Markdown reports", () => {
    const jsonRun = runCli([
      "--json",
      "--recipes-root",
      RECIPES_ROOT,
      "--now",
      "2026-04-15T00:00:00.000Z",
    ]);
    expect(jsonRun.status).toBe(0);
    const report = JSON.parse(jsonRun.stdout) as UpstreamDriftReport;
    expect(report.formatVersion).toBe(1);
    expect(report.totalRecipes).toBeGreaterThanOrEqual(5);
    expect(report.missingApiVersionIds).toEqual([]);
    expect(report.missingMetadataRecipes).toEqual([]);
    expect(report.countsByDomain.payments).toBeGreaterThanOrEqual(2);
    expect(report.countsByStatus.exemplar).toBeGreaterThanOrEqual(1);
    expect(report.countsByLiveQualification["offline-protocol-only"]).toBeGreaterThanOrEqual(1);

    const mdRun = runCli([
      "--markdown",
      "--recipes-root",
      RECIPES_ROOT,
      "--now",
      "2026-04-15T00:00:00.000Z",
    ]);
    expect(mdRun.status).toBe(0);
    expect(mdRun.stdout).toContain("## Upstream Drift & Catalog Freshness Watch");
    expect(mdRun.stdout).toContain("### Counts by Domain");
    expect(mdRun.stdout).toContain("### Counts by Status");
    expect(mdRun.stdout).toContain("### Counts by Live Qualification");
    expect(mdRun.stdout).toContain("### Platform Version Lag");
    expect(mdRun.stdout).toContain("### Stale Dated Sandbox Receipts");
  });

  it("detects platform version lag and stale dated sandbox receipts (> 180 days)", () => {
    const tmpCatalog = createTempCatalogCopy();

    const adyenPath = path.join(tmpCatalog, "payments", "adyen", "recipe.json");
    const adyen = JSON.parse(readFileSync(adyenPath, "utf8")) as Record<string, unknown>;
    // Newer than every recipe of the catalogue, so a raise of the catalogue does not change this test.
    adyen.testedAgainstPlatformVersion = "1.90.0";
    adyen.liveQualification = {
      status: "dated-sandbox-receipt",
      checklist: "LIVE_QUALIFICATION.md",
      qualifiedAt: "2025-01-01T00:00:00.000Z",
      qualifiedPlatformVersion: "1.90.0",
    };
    writeFileSync(adyenPath, `${JSON.stringify(adyen, null, 2)}\n`, "utf8");

    const molliePath = path.join(tmpCatalog, "payments", "mollie", "recipe.json");
    const mollie = JSON.parse(readFileSync(molliePath, "utf8")) as Record<string, unknown>;
    mollie.testedAgainstPlatformVersion = "1.6.0";
    mollie.liveQualification = {
      status: "dated-sandbox-receipt",
      checklist: "LIVE_QUALIFICATION.md",
      qualifiedAt: "2026-04-01T00:00:00.000Z",
      qualifiedPlatformVersion: "1.6.0",
    };
    writeFileSync(molliePath, `${JSON.stringify(mollie, null, 2)}\n`, "utf8");

    const report = auditUpstreamDrift({
      recipesRoot: tmpCatalog,
      now: "2026-04-15T00:00:00.000Z",
    });

    expect(report.highestPlatformVersion).toBe("1.90.0");
    expect(report.countsByLiveQualification["dated-sandbox-receipt"]).toBe(2);
    expect(report.countsByLiveQualification["offline-protocol-only"]).toBe(1);

    const laggingIds = report.laggingPlatformRecipes.map((r) => r.id);
    expect(laggingIds).toContain("payments/mollie");
    expect(laggingIds).toContain("fulfillment/shipbob");
    expect(laggingIds).not.toContain("payments/adyen");

    expect(report.staleSandboxReceiptRecipes.map((r) => r.id)).toEqual(["payments/adyen"]);
    expect(report.staleSandboxReceiptRecipes[0]?.ageDays).toBeGreaterThan(180);

    const markdown = formatUpstreamDriftMarkdown(report);
    expect(markdown).toContain("`payments/mollie`");
    expect(markdown).toContain("`payments/adyen`");
  });

  it("detects missing providerApiVersion and only exits non-zero when --fail-on-missing-api-version is set", () => {
    const tmpCatalog = createTempCatalogCopy();

    const shipbobPath = path.join(tmpCatalog, "fulfillment", "shipbob", "recipe.json");
    const shipbob = JSON.parse(readFileSync(shipbobPath, "utf8")) as Record<string, unknown>;
    delete shipbob.providerApiVersion;
    writeFileSync(shipbobPath, `${JSON.stringify(shipbob, null, 2)}\n`, "utf8");

    const advisoryRun = runCli(["--json", "--recipes-root", tmpCatalog]);
    expect(advisoryRun.status).toBe(0);
    const advisoryReport = JSON.parse(advisoryRun.stdout) as UpstreamDriftReport;
    expect(advisoryReport.missingApiVersionIds).toEqual(["fulfillment/shipbob"]);
    expect(advisoryReport.missingMetadataRecipes).toEqual([
      { id: "fulfillment/shipbob", missingFields: ["providerApiVersion"] },
    ]);

    const strictRun = runCli([
      "--json",
      "--fail-on-missing-api-version",
      "--recipes-root",
      tmpCatalog,
    ]);
    expect(strictRun.status).toBe(1);
    const strictReport = JSON.parse(strictRun.stdout) as UpstreamDriftReport;
    expect(strictReport.missingApiVersionIds).toEqual(["fulfillment/shipbob"]);
  });

  it("returns exit code 64 on mutually exclusive or unknown CLI flags", () => {
    const conflictRun = runCli(["--json", "--markdown"]);
    expect(conflictRun.status).toBe(64);
    expect(conflictRun.stderr).toContain("mutually exclusive");

    const unknownRun = runCli(["--bogus-flag"]);
    expect(unknownRun.status).toBe(64);
    expect(unknownRun.stderr).toContain("Unknown argument");
  });
});
