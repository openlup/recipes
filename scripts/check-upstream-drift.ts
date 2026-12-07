import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export interface UpstreamDriftCheckOptions {
  readonly recipesRoot?: string;
  readonly now?: Date | string;
  readonly maxReceiptAgeDays?: number;
}

export interface RecipeDriftEntry {
  readonly id: string;
  readonly domain: string;
  readonly status: string;
  readonly providerApiVersion: string | null;
  readonly testedAgainstPlatformVersion: string | null;
  readonly openlupPlatformRange: string | null;
  readonly liveQualificationStatus: string | null;
  readonly qualifiedAt: string | null;
  readonly egressOriginsCount: number;
  readonly missingFields: readonly string[];
  readonly lagsHighestPlatformVersion: boolean;
  readonly staleSandboxReceipt: boolean;
  readonly receiptAgeDays: number | null;
}

export interface MissingMetadataItem {
  readonly id: string;
  readonly missingFields: readonly string[];
}

export interface LaggingPlatformRecipeItem {
  readonly id: string;
  readonly testedAgainstPlatformVersion: string;
  readonly openlupPlatformRange: string | null;
}

export interface StaleSandboxReceiptItem {
  readonly id: string;
  readonly qualifiedAt: string | null;
  readonly ageDays: number | null;
  readonly reason: string;
}

export interface UpstreamDriftReport {
  readonly formatVersion: 1;
  readonly generatedAt: string;
  readonly recipesRoot: string;
  readonly highestPlatformVersion: string;
  readonly maxReceiptAgeDays: number;
  readonly totalRecipes: number;
  readonly countsByDomain: Readonly<Record<string, number>>;
  readonly countsByStatus: Readonly<Record<string, number>>;
  readonly countsByLiveQualification: Readonly<Record<string, number>>;
  readonly missingApiVersionIds: readonly string[];
  readonly missingMetadataRecipes: readonly MissingMetadataItem[];
  readonly laggingPlatformRecipes: readonly LaggingPlatformRecipeItem[];
  readonly staleSandboxReceiptRecipes: readonly StaleSandboxReceiptItem[];
  readonly recipes: readonly RecipeDriftEntry[];
}

export interface DriftCliArgs {
  readonly json: boolean;
  readonly markdown: boolean;
  readonly failOnMissingApiVersion: boolean;
  readonly recipesRoot?: string;
  readonly now?: string;
  readonly maxReceiptAgeDays?: number;
}

const DEFAULT_MAX_RECEIPT_AGE_DAYS = 180;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/u;

const KNOWN_STATUSES = ["exemplar", "verified", "experimental"] as const;
const KNOWN_LIVE_QUALIFICATION_STATUSES = [
  "offline-protocol-only",
  "dated-sandbox-receipt",
] as const;

function asciiCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function compareSemver(a: string, b: string): number {
  const [aCore, aPre] = a.split("-", 2);
  const [bCore, bPre] = b.split("-", 2);
  const aParts = aCore!.split(".").map(Number);
  const bParts = bCore!.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (aParts[i]! !== bParts[i]!) return aParts[i]! - bParts[i]!;
  }
  if (aPre === bPre) return 0;
  if (aPre === undefined) return 1;
  if (bPre === undefined) return -1;
  return asciiCompare(aPre, bPre);
}

function sortRecordKeys(record: Record<string, number>): Readonly<Record<string, number>> {
  const sorted: Record<string, number> = {};
  for (const key of Object.keys(record).sort(asciiCompare)) {
    sorted[key] = record[key]!;
  }
  return sorted;
}

function resolveNowDate(now?: Date | string): Date {
  if (now === undefined) return new Date();
  const parsed = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp for now: ${JSON.stringify(String(now))}`);
  }
  return parsed;
}

export function auditUpstreamDrift(options: UpstreamDriftCheckOptions = {}): UpstreamDriftReport {
  const defaultRecipesRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const recipesRoot = path.resolve(options.recipesRoot ?? defaultRecipesRoot);
  const nowDate = resolveNowDate(options.now);
  const nowMs = nowDate.getTime();
  const maxReceiptAgeDays = options.maxReceiptAgeDays ?? DEFAULT_MAX_RECEIPT_AGE_DAYS;
  if (!Number.isInteger(maxReceiptAgeDays) || maxReceiptAgeDays < 0) {
    throw new Error(
      `Invalid maxReceiptAgeDays: ${JSON.stringify(maxReceiptAgeDays)}. Expected a non-negative integer.`,
    );
  }

  const indexPath = path.join(recipesRoot, "index.json");
  const rawIndex = JSON.parse(readFileSync(indexPath, "utf8")) as unknown;
  if (!isPlainObject(rawIndex) || !Array.isArray(rawIndex.recipes)) {
    throw new Error(`Invalid index.json at ${indexPath}: expected an object with a recipes array.`);
  }

  const indexEntries = rawIndex.recipes
    .filter((entry): entry is Record<string, unknown> => isPlainObject(entry))
    .map((entry) => ({
      id: asNonEmptyString(entry.id),
      domain: asNonEmptyString(entry.domain),
      status: asNonEmptyString(entry.status),
      testedAgainstPlatformVersion: asNonEmptyString(entry.testedAgainstPlatformVersion),
    }))
    .filter((entry): entry is {
      id: string;
      domain: string | null;
      status: string | null;
      testedAgainstPlatformVersion: string | null;
    } => entry.id !== null)
    .sort((a, b) => asciiCompare(a.id, b.id));

  let highestPlatformVersion =
    typeof rawIndex.platformVersion === "string" && SEMVER_PATTERN.test(rawIndex.platformVersion)
      ? rawIndex.platformVersion
      : "0.0.0";

  const loadedManifests: Array<{
    readonly id: string;
    readonly indexDomain: string | null;
    readonly indexStatus: string | null;
    readonly manifest: Record<string, unknown>;
  }> = [];

  for (const entry of indexEntries) {
    const manifestPath = path.join(recipesRoot, entry.id, "recipe.json");
    const parsedManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
    if (!isPlainObject(parsedManifest)) {
      throw new Error(`Invalid recipe.json at ${manifestPath}: expected a JSON object.`);
    }

    const testedVersion = asNonEmptyString(parsedManifest.testedAgainstPlatformVersion);
    if (testedVersion !== null && SEMVER_PATTERN.test(testedVersion)) {
      if (compareSemver(testedVersion, highestPlatformVersion) > 0) {
        highestPlatformVersion = testedVersion;
      }
    }
    if (
      entry.testedAgainstPlatformVersion !== null &&
      SEMVER_PATTERN.test(entry.testedAgainstPlatformVersion) &&
      compareSemver(entry.testedAgainstPlatformVersion, highestPlatformVersion) > 0
    ) {
      highestPlatformVersion = entry.testedAgainstPlatformVersion;
    }

    loadedManifests.push({
      id: entry.id,
      indexDomain: entry.domain,
      indexStatus: entry.status,
      manifest: parsedManifest,
    });
  }

  const countsByDomain: Record<string, number> = {};
  const countsByStatus: Record<string, number> = {};
  for (const status of KNOWN_STATUSES) {
    countsByStatus[status] = 0;
  }
  const countsByLiveQualification: Record<string, number> = {};
  for (const lqStatus of KNOWN_LIVE_QUALIFICATION_STATUSES) {
    countsByLiveQualification[lqStatus] = 0;
  }

  const missingApiVersionIds: string[] = [];
  const missingMetadataRecipes: MissingMetadataItem[] = [];
  const laggingPlatformRecipes: LaggingPlatformRecipeItem[] = [];
  const staleSandboxReceiptRecipes: StaleSandboxReceiptItem[] = [];
  const recipes: RecipeDriftEntry[] = [];

  for (const { id, indexDomain, indexStatus, manifest } of loadedManifests) {
    const domain = asNonEmptyString(manifest.domain) ?? indexDomain ?? "unknown";
    const status = asNonEmptyString(manifest.status) ?? indexStatus ?? "unknown";
    const providerApiVersion = asNonEmptyString(manifest.providerApiVersion);
    const testedAgainstPlatformVersion = asNonEmptyString(manifest.testedAgainstPlatformVersion);
    const openlupPlatformRange = asNonEmptyString(manifest.openlupPlatformRange);

    const liveQualification = isPlainObject(manifest.liveQualification)
      ? manifest.liveQualification
      : null;
    const liveQualificationStatus = liveQualification
      ? asNonEmptyString(liveQualification.status)
      : null;
    const qualifiedAt = liveQualification ? asNonEmptyString(liveQualification.qualifiedAt) : null;

    const validEgressOrigins = Array.isArray(manifest.egressOrigins)
      ? manifest.egressOrigins.filter((origin): origin is string => asNonEmptyString(origin) !== null)
      : [];

    const missingFields: string[] = [];
    if (providerApiVersion === null) {
      missingFields.push("providerApiVersion");
      missingApiVersionIds.push(id);
    }
    if (testedAgainstPlatformVersion === null) {
      missingFields.push("testedAgainstPlatformVersion");
    }
    if (openlupPlatformRange === null) {
      missingFields.push("openlupPlatformRange");
    }
    if (liveQualificationStatus === null) {
      missingFields.push("liveQualification.status");
    }
    if (validEgressOrigins.length === 0) {
      missingFields.push("egressOrigins");
    }

    if (missingFields.length > 0) {
      missingMetadataRecipes.push({ id, missingFields });
    }

    countsByDomain[domain] = (countsByDomain[domain] ?? 0) + 1;
    countsByStatus[status] = (countsByStatus[status] ?? 0) + 1;
    const lqBucket = liveQualificationStatus ?? "missing";
    countsByLiveQualification[lqBucket] = (countsByLiveQualification[lqBucket] ?? 0) + 1;

    const lagsHighestPlatformVersion =
      testedAgainstPlatformVersion !== null &&
      SEMVER_PATTERN.test(testedAgainstPlatformVersion) &&
      highestPlatformVersion !== "0.0.0" &&
      compareSemver(testedAgainstPlatformVersion, highestPlatformVersion) < 0;

    if (lagsHighestPlatformVersion && testedAgainstPlatformVersion !== null) {
      laggingPlatformRecipes.push({
        id,
        testedAgainstPlatformVersion,
        openlupPlatformRange,
      });
    }

    let staleSandboxReceipt = false;
    let receiptAgeDays: number | null = null;
    if (liveQualificationStatus === "dated-sandbox-receipt") {
      if (qualifiedAt === null) {
        staleSandboxReceipt = true;
        staleSandboxReceiptRecipes.push({
          id,
          qualifiedAt: null,
          ageDays: null,
          reason: "missing liveQualification.qualifiedAt timestamp",
        });
      } else {
        const qualifiedMs = Date.parse(qualifiedAt);
        if (Number.isNaN(qualifiedMs)) {
          staleSandboxReceipt = true;
          staleSandboxReceiptRecipes.push({
            id,
            qualifiedAt,
            ageDays: null,
            reason: "invalid liveQualification.qualifiedAt timestamp",
          });
        } else {
          receiptAgeDays = Math.floor((nowMs - qualifiedMs) / MS_PER_DAY);
          if (receiptAgeDays > maxReceiptAgeDays) {
            staleSandboxReceipt = true;
            staleSandboxReceiptRecipes.push({
              id,
              qualifiedAt,
              ageDays: receiptAgeDays,
              reason: `receipt is ${receiptAgeDays} days old (exceeds ${maxReceiptAgeDays}-day threshold)`,
            });
          }
        }
      }
    }

    recipes.push({
      id,
      domain,
      status,
      providerApiVersion,
      testedAgainstPlatformVersion,
      openlupPlatformRange,
      liveQualificationStatus,
      qualifiedAt,
      egressOriginsCount: validEgressOrigins.length,
      missingFields,
      lagsHighestPlatformVersion,
      staleSandboxReceipt,
      receiptAgeDays,
    });
  }

  return {
    formatVersion: 1,
    generatedAt: nowDate.toISOString(),
    recipesRoot,
    highestPlatformVersion,
    maxReceiptAgeDays,
    totalRecipes: recipes.length,
    countsByDomain: sortRecordKeys(countsByDomain),
    countsByStatus: sortRecordKeys(countsByStatus),
    countsByLiveQualification: sortRecordKeys(countsByLiveQualification),
    missingApiVersionIds,
    missingMetadataRecipes,
    laggingPlatformRecipes,
    staleSandboxReceiptRecipes,
    recipes,
  };
}

export function formatUpstreamDriftMarkdown(report: UpstreamDriftReport): string {
  const lines: string[] = [];
  lines.push("## Upstream Drift & Catalog Freshness Watch");
  lines.push("");
  lines.push(`- **Generated at:** \`${report.generatedAt}\``);
  lines.push(`- **Total recipes:** ${report.totalRecipes}`);
  lines.push(`- **Highest platform version in catalog:** \`${report.highestPlatformVersion}\``);
  lines.push(`- **Missing \`providerApiVersion\`:** ${report.missingApiVersionIds.length}`);
  lines.push(`- **Recipes with missing drift metadata:** ${report.missingMetadataRecipes.length}`);
  lines.push(
    `- **Lagging behind \`${report.highestPlatformVersion}\`:** ${report.laggingPlatformRecipes.length}`,
  );
  lines.push(
    `- **Stale sandbox receipts (>${report.maxReceiptAgeDays} days):** ${report.staleSandboxReceiptRecipes.length}`,
  );
  lines.push("");

  lines.push("### Counts by Domain");
  lines.push("");
  lines.push("| Domain | Recipes |");
  lines.push("| --- | ---: |");
  for (const [domain, count] of Object.entries(report.countsByDomain)) {
    lines.push(`| \`${domain}\` | ${count} |`);
  }
  lines.push("");

  lines.push("### Counts by Status");
  lines.push("");
  lines.push("| Status | Recipes |");
  lines.push("| --- | ---: |");
  for (const [status, count] of Object.entries(report.countsByStatus)) {
    lines.push(`| \`${status}\` | ${count} |`);
  }
  lines.push("");

  lines.push("### Counts by Live Qualification");
  lines.push("");
  lines.push("| Live Qualification Status | Recipes |");
  lines.push("| --- | ---: |");
  for (const [status, count] of Object.entries(report.countsByLiveQualification)) {
    lines.push(`| \`${status}\` | ${count} |`);
  }
  lines.push("");

  lines.push("### Missing Drift Metadata");
  lines.push("");
  if (report.missingMetadataRecipes.length === 0) {
    lines.push("None — all recipes declare `providerApiVersion`, `testedAgainstPlatformVersion`, `openlupPlatformRange`, `liveQualification.status`, and `egressOrigins`.");
  } else {
    lines.push("| Recipe | Missing Fields |");
    lines.push("| --- | --- |");
    for (const item of report.missingMetadataRecipes) {
      lines.push(`| \`${item.id}\` | ${item.missingFields.map((f) => `\`${f}\``).join(", ")} |`);
    }
  }
  lines.push("");

  lines.push(`### Platform Version Lag (below \`${report.highestPlatformVersion}\`)`);
  lines.push("");
  if (report.laggingPlatformRecipes.length === 0) {
    lines.push(`None — all recipes are tested against \`${report.highestPlatformVersion}\`.`);
  } else {
    lines.push("| Recipe | Tested Against | Platform Range |");
    lines.push("| --- | --- | --- |");
    for (const item of report.laggingPlatformRecipes) {
      lines.push(
        `| \`${item.id}\` | \`${item.testedAgainstPlatformVersion}\` | \`${item.openlupPlatformRange ?? "missing"}\` |`,
      );
    }
  }
  lines.push("");

  lines.push(`### Stale Dated Sandbox Receipts (>${report.maxReceiptAgeDays} days)`);
  lines.push("");
  if (report.staleSandboxReceiptRecipes.length === 0) {
    lines.push("None.");
  } else {
    lines.push("| Recipe | Qualified At | Age (days) | Note |");
    lines.push("| --- | --- | ---: | --- |");
    for (const item of report.staleSandboxReceiptRecipes) {
      lines.push(
        `| \`${item.id}\` | ${item.qualifiedAt ? `\`${item.qualifiedAt}\`` : "missing"} | ${item.ageDays ?? "n/a"} | ${item.reason} |`,
      );
    }
  }
  lines.push("");

  return `${lines.join("\n")}`;
}

export function formatUpstreamDriftText(report: UpstreamDriftReport): string {
  const lines: string[] = [
    `Upstream Drift Watch (${report.totalRecipes} recipes, highest platform version: ${report.highestPlatformVersion})`,
    `  Missing providerApiVersion: ${report.missingApiVersionIds.length}`,
    `  Missing drift metadata: ${report.missingMetadataRecipes.length}`,
    `  Lagging platform version: ${report.laggingPlatformRecipes.length}`,
    `  Stale sandbox receipts (>${report.maxReceiptAgeDays}d): ${report.staleSandboxReceiptRecipes.length}`,
  ];
  return `${lines.join("\n")}\n`;
}

export function parseCliArgs(argv: readonly string[]): DriftCliArgs {
  let json = false;
  let markdown = false;
  let failOnMissingApiVersion = false;
  let recipesRoot: string | undefined;
  let now: string | undefined;
  let maxReceiptAgeDays: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--markdown") {
      markdown = true;
    } else if (arg === "--fail-on-missing-api-version") {
      failOnMissingApiVersion = true;
    } else if (arg === "--recipes-root") {
      const next = argv[i + 1];
      if (next === undefined || next.length === 0 || next.startsWith("--")) {
        throw new Error(
          `Invalid or missing value for --recipes-root: ${JSON.stringify(next ?? "")}.`,
        );
      }
      recipesRoot = next;
      i += 1;
    } else if (arg === "--now") {
      const next = argv[i + 1];
      if (next === undefined || next.length === 0 || next.startsWith("--")) {
        throw new Error(`Invalid or missing value for --now: ${JSON.stringify(next ?? "")}.`);
      }
      now = next;
      i += 1;
    } else if (arg === "--max-receipt-age-days") {
      const next = argv[i + 1];
      const parsed = next !== undefined ? Number(next) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(
          `Invalid value for --max-receipt-age-days: ${JSON.stringify(next ?? "")}. Expected non-negative integer.`,
        );
      }
      maxReceiptAgeDays = parsed;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (json && markdown) {
    throw new Error("Flags --json and --markdown are mutually exclusive.");
  }

  return {
    json,
    markdown,
    failOnMissingApiVersion,
    ...(recipesRoot !== undefined ? { recipesRoot } : {}),
    ...(now !== undefined ? { now } : {}),
    ...(maxReceiptAgeDays !== undefined ? { maxReceiptAgeDays } : {}),
  };
}

function runCli(): void {
  const rawArgs = process.argv.slice(2);
  let parsedArgs: DriftCliArgs;
  try {
    parsedArgs = parseCliArgs(rawArgs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `Observed: ${message}\n` +
        `Cause: invalid CLI arguments.\n` +
        `Fix: pass optional --json, --markdown, --fail-on-missing-api-version, --recipes-root <dir>, --now <iso-date>, or --max-receipt-age-days <int>.\n` +
        `Recheck: rerun check-upstream-drift.ts with valid flags.\n`,
    );
    process.exitCode = 64;
    return;
  }

  let report: UpstreamDriftReport;
  try {
    report = auditUpstreamDrift({
      ...(parsedArgs.recipesRoot !== undefined ? { recipesRoot: parsedArgs.recipesRoot } : {}),
      ...(parsedArgs.now !== undefined ? { now: parsedArgs.now } : {}),
      ...(parsedArgs.maxReceiptAgeDays !== undefined
        ? { maxReceiptAgeDays: parsedArgs.maxReceiptAgeDays }
        : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `Observed: ${message}\n` +
        `Cause: failed to read index.json or a recipe.json manifest under the target recipes root.\n` +
        `Fix: verify --recipes-root points to a valid recipes catalog.\n` +
        `Recheck: rerun check-upstream-drift.ts.\n`,
    );
    process.exitCode = 1;
    return;
  }

  if (parsedArgs.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (parsedArgs.markdown) {
    process.stdout.write(formatUpstreamDriftMarkdown(report));
  } else {
    process.stdout.write(formatUpstreamDriftText(report));
  }

  if (parsedArgs.failOnMissingApiVersion && report.missingApiVersionIds.length > 0) {
    process.exitCode = 1;
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  runCli();
}
