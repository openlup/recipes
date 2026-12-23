import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

// Follows `providerSeams` in examples/neutral-store/ownership.json of openlup/openlup.
// A symbol that is in neither list has no place in the starter: the host composes it.
const called = ["createOwnedPaymentRail", "createQuoteShipping", "createOwnedTaxQuoteAdapter"];
const refused = ["createOwnedFulfillmentRegistry", "createOwnedEmailTransport", "createOwnedInvoiceProvider"];

interface Manifest {
  readonly id: string;
  readonly wiring: {
    readonly starterSeam: string;
    readonly starterMountSymbol: string;
    readonly webhookRoute?: { readonly suggestedPath: string };
  };
}

const index = JSON.parse(read("index.json")) as { recipes: { id: string; manifestPath: string }[] };
const manifests = index.recipes.map((recipe) => JSON.parse(read(recipe.manifestPath)) as Manifest);

function support(symbol: string): string {
  if (called.includes(symbol)) return "called";
  return refused.includes(symbol) ? "refused" : "host-composed";
}

describe("starter seams", () => {
  it.each(manifests.map((manifest) => [manifest.id, manifest] as const))(
    "%s: the catalogue states what the starter does with its seam",
    (id, { wiring }) => {
      const row = read("README.md").split("\n").find((line) => line.startsWith(`| [\`${id}\`]`));
      expect(row).toContain(`| \`${wiring.starterSeam}\` | ${support(wiring.starterMountSymbol)} |`);
    },
  );

  it("names the called symbol wherever a recipe uses the file of a called seam", () => {
    const files = ["owned/payment-rail.ts", "owned/quote-shipping.ts", "owned/tax-adapter.ts"];
    const uses = manifests.filter(({ wiring }) => files.includes(wiring.starterSeam));
    expect(uses.length).toBeGreaterThan(0);
    for (const { id, wiring } of uses) expect([id, support(wiring.starterMountSymbol)]).toEqual([id, "called"]);
  });

  it("suggests only webhook paths that the starter accepts", () => {
    const routes = manifests.filter(({ wiring }) => wiring.webhookRoute);
    expect(routes.length).toBeGreaterThan(0);
    for (const { id, wiring } of routes) {
      expect([id, wiring.webhookRoute?.suggestedPath]).toEqual([id, `/api/webhooks/${id.split("/")[1]}`]);
    }
  });
});
