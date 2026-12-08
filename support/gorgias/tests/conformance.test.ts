import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type {
  CreateHelpdeskTicketRequest,
  GetHelpdeskTicketRequest,
  HelpdeskPort,
  SyncHelpdeskCustomerContextRequest,
} from "@openlup/platform/account-support/contracts";
import {
  runHelpdeskPortConformance,
  type HelpdeskPortTestSubject,
  type HelpdeskScenarioHarness,
} from "@openlup/platform/account-support";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  GORGIAS_CUSTOMERS_PATH,
  GORGIAS_PROVIDER_KIND,
  GORGIAS_STATIC_CAPABILITIES,
  GORGIAS_TICKETS_PATH,
  GORGIAS_WEBHOOK_SIGNATURE_HEADER,
  GorgiasClientError,
  assertValidGorgiasCredentials,
  assertValidGorgiasSubdomain,
  buildGorgiasOrigin,
  createGorgiasHelpdeskAdapter,
  createGorgiasHttpClient,
  mapGorgiasStatus,
  projectGorgiasStaticCapabilities,
  verifyGorgiasWebhook,
  type GorgiasFetchLike,
} from "../server/index.js";
import {
  FIXTURE_API_EMAIL,
  FIXTURE_API_KEY,
  FIXTURE_BASIC_AUTH,
  FIXTURE_CUSTOMER_EMAIL,
  FIXTURE_CUSTOMER_PAYLOAD,
  FIXTURE_ORDER_REF,
  FIXTURE_ORIGIN,
  FIXTURE_PII_CANARY,
  FIXTURE_SUBDOMAIN,
  FIXTURE_SUBSCRIPTION_REF,
  FIXTURE_TICKET_ID,
  FIXTURE_TICKET_PAYLOAD,
  FIXTURE_WEBHOOK_SECRET,
} from "./fixtures.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const RECIPE_ROOT = resolve(THIS_DIR, "..");

function collectRelativeFiles(dir: string, root: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectRelativeFiles(full, root));
    } else if (entry.isFile()) {
      out.push(relative(root, full).replace(/\\/gu, "/"));
    }
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function signGorgiasBody(rawBody: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

function makeCreateAndReadbackHarness(): HelpdeskScenarioHarness<CreateHelpdeskTicketRequest> {
  let ioCount = 0;
  const ticketsByIdemKey = new Map<string, typeof FIXTURE_TICKET_PAYLOAD>();
  const ticketsById = new Map<string, typeof FIXTURE_TICKET_PAYLOAD>();

  const fetchImpl: GorgiasFetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(String(input));
    expect(url.origin).toBe(FIXTURE_ORIGIN);
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Basic ${FIXTURE_BASIC_AUTH}`);

    if (init?.method === "POST" && url.pathname === GORGIAS_TICKETS_PATH) {
      const idemKey = headers.get("idempotency-key");
      expect(idemKey).toBeTruthy();
      const existing = ticketsByIdemKey.get(idemKey!);
      if (existing) {
        return new Response(JSON.stringify(existing), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      ticketsByIdemKey.set(idemKey!, FIXTURE_TICKET_PAYLOAD);
      ticketsById.set(FIXTURE_TICKET_ID, FIXTURE_TICKET_PAYLOAD);
      return new Response(JSON.stringify(FIXTURE_TICKET_PAYLOAD), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }

    if (
      init?.method === "GET" &&
      url.pathname === `${GORGIAS_TICKETS_PATH}/${FIXTURE_TICKET_ID}`
    ) {
      const stored = ticketsById.get(FIXTURE_TICKET_ID);
      if (stored) {
        return new Response(JSON.stringify(stored), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
    }

    return new Response(JSON.stringify({ error: "not found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };

  const adapter = createGorgiasHelpdeskAdapter({
    subdomain: FIXTURE_SUBDOMAIN,
    apiEmail: FIXTURE_API_EMAIL,
    apiKey: FIXTURE_API_KEY,
    fetchImpl,
  });

  return {
    adapter,
    request: {
      idempotencyKey: "idem-gorgias-ticket-001",
      subject: "Delayed subscription parcel",
      body: "My monthly delivery is two days late.",
      customerEmail: FIXTURE_CUSTOMER_EMAIL,
      customerName: "Alex Mercer",
      orderRef: FIXTURE_ORDER_REF,
      subscriptionRef: FIXTURE_SUBSCRIPTION_REF,
      tags: ["subscription", "shipping"],
      priority: "high",
      channel: "web",
    },
    readIoCount: () => ioCount,
  };
}

function makeNotFoundHarness(): HelpdeskScenarioHarness<GetHelpdeskTicketRequest> {
  let ioCount = 0;
  const fetchImpl: GorgiasFetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(String(input));
    expect(url.origin).toBe(FIXTURE_ORIGIN);
    expect(init?.redirect).toBe("error");
    return new Response(
      JSON.stringify({
        error: `missing ticket ${FIXTURE_API_KEY} ${FIXTURE_PII_CANARY}`,
      }),
      { status: 404, headers: { "content-type": "application/json" } },
    );
  };

  const adapter = createGorgiasHelpdeskAdapter({
    subdomain: FIXTURE_SUBDOMAIN,
    apiEmail: FIXTURE_API_EMAIL,
    apiKey: FIXTURE_API_KEY,
    fetchImpl,
  });

  return {
    adapter,
    request: { ticketReference: "99999999" },
    readIoCount: () => ioCount,
  };
}

function makeTransientErrorHarness(): HelpdeskScenarioHarness<CreateHelpdeskTicketRequest> {
  let ioCount = 0;
  const fetchImpl: GorgiasFetchLike = async () => {
    ioCount += 1;
    return new Response(
      JSON.stringify({
        error: `upstream 503 ${FIXTURE_API_KEY} ${encodeURIComponent(FIXTURE_API_KEY)} ${FIXTURE_BASIC_AUTH} ${FIXTURE_PII_CANARY}`,
      }),
      { status: 503, headers: { "content-type": "application/json" } },
    );
  };

  const adapter = createGorgiasHelpdeskAdapter({
    subdomain: FIXTURE_SUBDOMAIN,
    apiEmail: FIXTURE_API_EMAIL,
    apiKey: FIXTURE_API_KEY,
    fetchImpl,
  });

  return {
    adapter,
    request: {
      idempotencyKey: "idem-gorgias-transient-001",
      subject: "Need invoice copy",
      body: "Please resend invoice PDF.",
      customerEmail: FIXTURE_CUSTOMER_EMAIL,
    },
    readIoCount: () => ioCount,
  };
}

function makeSyncCustomerHarness(): HelpdeskScenarioHarness<SyncHelpdeskCustomerContextRequest> {
  let ioCount = 0;
  const fetchImpl: GorgiasFetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(String(input));
    expect(url.origin).toBe(FIXTURE_ORIGIN);
    expect(url.pathname).toBe(GORGIAS_CUSTOMERS_PATH);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Basic ${FIXTURE_BASIC_AUTH}`);
    expect(headers.get("idempotency-key")).toBeTruthy();
    return new Response(JSON.stringify(FIXTURE_CUSTOMER_PAYLOAD), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const adapter = createGorgiasHelpdeskAdapter({
    subdomain: FIXTURE_SUBDOMAIN,
    apiEmail: FIXTURE_API_EMAIL,
    apiKey: FIXTURE_API_KEY,
    fetchImpl,
  });

  return {
    adapter,
    request: {
      idempotencyKey: "idem-gorgias-sync-001",
      customerEmail: FIXTURE_CUSTOMER_EMAIL,
      customerRef: "cust_openlup_001",
      displayName: "Alex Mercer",
      locale: "en-US",
      countryCode: "US",
      activeSubscriptionCount: 1,
      totalOrderCount: 5,
      recentOrderRefs: [FIXTURE_ORDER_REF],
      tags: ["vip"],
    },
    readIoCount: () => ioCount,
  };
}

describe("support/gorgias — Stages 1 & 2 conformance", () => {
  it("Stage 1: cold-import and construction perform zero I/O and reject invalid config", () => {
    let fetchCalls = 0;
    const spyFetch: GorgiasFetchLike = async () => {
      fetchCalls += 1;
      throw new Error("Unexpected network call");
    };

    const client = createGorgiasHttpClient({
      subdomain: FIXTURE_SUBDOMAIN,
      apiEmail: FIXTURE_API_EMAIL,
      apiKey: FIXTURE_API_KEY,
      fetchImpl: spyFetch,
    });
    const adapter = createGorgiasHelpdeskAdapter({ client });

    expect(fetchCalls).toBe(0);
    expect(client.origin).toBe(FIXTURE_ORIGIN);
    expect(adapter.capabilities()).toEqual(GORGIAS_STATIC_CAPABILITIES);
    expect(adapter.capabilities().providerKind).toBe(GORGIAS_PROVIDER_KIND);

    expect(buildGorgiasOrigin("Acme-Store")).toBe("https://acme-store.gorgias.com");
    expect(() => assertValidGorgiasSubdomain("")).toThrow(GorgiasClientError);
    expect(() => assertValidGorgiasSubdomain("evil.example.com")).toThrow(GorgiasClientError);
    expect(() => assertValidGorgiasSubdomain("bad/path")).toThrow(GorgiasClientError);
    expect(() => assertValidGorgiasCredentials("not-an-email", FIXTURE_API_KEY)).toThrow(
      GorgiasClientError,
    );
    expect(() => assertValidGorgiasCredentials(FIXTURE_API_EMAIL, "")).toThrow(GorgiasClientError);
    expect(() => assertValidGorgiasCredentials(FIXTURE_API_EMAIL, "bad\nkey")).toThrow(
      GorgiasClientError,
    );
    expect(fetchCalls).toBe(0);
  });

  it("Stage 2: passes official runHelpdeskPortConformance with raw + URL-encoded canaries", async () => {
    const subject: HelpdeskPortTestSubject = {
      id: "support-gorgias-v1",
      sensitiveValues: [
        FIXTURE_API_KEY,
        encodeURIComponent(FIXTURE_API_KEY),
        FIXTURE_BASIC_AUTH,
        FIXTURE_WEBHOOK_SECRET,
        encodeURIComponent(FIXTURE_WEBHOOK_SECRET),
        FIXTURE_PII_CANARY,
        encodeURIComponent(FIXTURE_PII_CANARY),
      ],
      createTicket: () => makeCreateAndReadbackHarness(),
      notFoundTicket: () => makeNotFoundHarness(),
      transientError: () => makeTransientErrorHarness(),
      syncCustomerContext: () => makeSyncCustomerHarness(),
    };

    const evidence = await runHelpdeskPortConformance(subject);
    expect(evidence.subjectId).toBe("support-gorgias-v1");
    expect(evidence.providerKind).toBe("gorgias");
    expect(evidence.capabilities).toEqual(GORGIAS_STATIC_CAPABILITIES);
    expect(evidence.ledger.some((e) => e.role === "happy" && e.ioDelta === 1)).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "idempotency")).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "readback" && e.ioDelta === 1)).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "not-found")).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "zero-io-refusal" && e.ioDelta === 0)).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "transient-error")).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "context-sync")).toBe(true);
  });

  it("maps Gorgias statuses to canonical HelpdeskTicketStatus values", () => {
    expect(mapGorgiasStatus("open")).toBe("open");
    expect(mapGorgiasStatus("pending")).toBe("pending");
    expect(mapGorgiasStatus("snoozed")).toBe("pending");
    expect(mapGorgiasStatus("solved")).toBe("solved");
    expect(mapGorgiasStatus("closed")).toBe("closed");
    expect(mapGorgiasStatus(undefined)).toBe("open");
  });

  it("enforces Retry-After cooldown on 429 and redacts secrets on 401", async () => {
    let nowMs = 1_700_000_000_000;
    let fetchCount = 0;

    const adapter = createGorgiasHelpdeskAdapter({
      subdomain: FIXTURE_SUBDOMAIN,
      apiEmail: FIXTURE_API_EMAIL,
      apiKey: FIXTURE_API_KEY,
      clock: () => nowMs,
      fetchImpl: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return new Response(
            JSON.stringify({ message: `rate limited ${FIXTURE_API_KEY}` }),
            {
              status: 429,
              headers: { "retry-after": "45", "content-type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify(FIXTURE_TICKET_PAYLOAD), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const first = await adapter.getTicket({ ticketReference: FIXTURE_TICKET_ID });
    expect(first).toMatchObject({ outcome: "refused", reason: "rate_limited", retryable: true });
    expect(JSON.stringify(first)).not.toContain(FIXTURE_API_KEY);
    expect(fetchCount).toBe(1);

    nowMs += 20_000;
    const cooling = await adapter.getTicket({ ticketReference: FIXTURE_TICKET_ID });
    expect(cooling).toMatchObject({ outcome: "refused", reason: "rate_limited", retryable: true });
    expect(fetchCount).toBe(1);

    nowMs += 30_000;
    const recovered = await adapter.getTicket({ ticketReference: FIXTURE_TICKET_ID });
    expect(recovered.outcome).toBe("found");
    expect(fetchCount).toBe(2);

    const authFailAdapter = createGorgiasHelpdeskAdapter({
      subdomain: FIXTURE_SUBDOMAIN,
      apiEmail: FIXTURE_API_EMAIL,
      apiKey: FIXTURE_API_KEY,
      fetchImpl: async () =>
        new Response(
          `unauthorized ${FIXTURE_API_KEY} ${encodeURIComponent(FIXTURE_API_KEY)} ${FIXTURE_BASIC_AUTH} ${FIXTURE_PII_CANARY}`,
          { status: 401 },
        ),
    });
    const authRes = await authFailAdapter.getTicket({ ticketReference: FIXTURE_TICKET_ID });
    expect(authRes).toMatchObject({
      outcome: "refused",
      reason: "configuration_error",
      retryable: false,
    });
    const serialized = JSON.stringify(authRes);
    expect(serialized).not.toContain(FIXTURE_API_KEY);
    expect(serialized).not.toContain(encodeURIComponent(FIXTURE_API_KEY));
    expect(serialized).not.toContain(FIXTURE_BASIC_AUTH);
    expect(serialized).not.toContain(FIXTURE_PII_CANARY);
  });

  it("verifies X-Gorgias-Signature webhooks with secret rotation", () => {
    const rawBody = JSON.stringify({
      event: "ticket-updated",
      ticket_id: FIXTURE_TICKET_ID,
    });
    const sig = signGorgiasBody(rawBody, FIXTURE_WEBHOOK_SECRET);

    expect(
      verifyGorgiasWebhook({
        rawBody,
        headers: { [GORGIAS_WEBHOOK_SIGNATURE_HEADER]: sig },
        secrets: ["whsec_rotated_new", FIXTURE_WEBHOOK_SECRET],
      }),
    ).toBe(true);

    expect(
      verifyGorgiasWebhook({
        rawBody: `${rawBody} `,
        headers: { [GORGIAS_WEBHOOK_SIGNATURE_HEADER]: sig },
        secrets: [FIXTURE_WEBHOOK_SECRET],
      }),
    ).toBe(false);

    expect(
      verifyGorgiasWebhook({
        rawBody,
        headers: {},
        secrets: [FIXTURE_WEBHOOK_SECRET],
      }),
    ).toBe(false);
  });

  it("recipe.json matches Manifest v1.1 schema, staticCapabilities, and rejects unknown non-x-* keys", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8")) as {
      id: string;
      domain: string;
      providerKind: string;
      status: string;
      openlupPlatformRange: string;
      testedAgainstPlatformVersion: string;
      sdkPolicy: string;
      egressOrigins: string[];
      webhookAuth: string;
      staticCapabilities: unknown;
      files: { allFiles: string[] };
    };

    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    expect(validateRecipeManifest({ ...manifest, unknownTopLevelKey: "forbidden" }).ok).toBe(false);
    expect(validateRecipeManifest({ ...manifest, "x-custom-note": "allowed" }).ok).toBe(true);

    expect(manifest.id).toBe("support/gorgias");
    expect(manifest.domain).toBe("support");
    expect(manifest.providerKind).toBe("gorgias");
    expect(manifest.status).toBe("exemplar");
    expect(manifest.openlupPlatformRange).toBe(">=1.9.0 <2.0.0");
    expect(manifest.testedAgainstPlatformVersion).toBe("1.9.0");
    expect(manifest.sdkPolicy).toBe("zero-dep-fetch");
    expect(manifest.egressOrigins).toEqual(["https://{subdomain}.gorgias.com"]);
    expect(manifest.webhookAuth).toBe("hmac-sha256-raw");
    expect(manifest.staticCapabilities).toEqual(projectGorgiasStaticCapabilities());

    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    expect(manifest.files.allFiles).toEqual(diskFiles);
    expect([...manifest.files.allFiles].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(
      manifest.files.allFiles,
    );
  });

  it("Negative control 1: planted secret leak in error message fails conformance", async () => {
    const leakyAdapter: HelpdeskPort = {
      capabilities: () => ({
        ...projectGorgiasStaticCapabilities(),
        supportsCustomerContextSync: false,
      }),
      async createTicket() {
        return {
          outcome: "refused",
          reason: "provider_unavailable",
          retryable: true,
          message: `Leaked key ${FIXTURE_API_KEY}`,
        };
      },
      async getTicket() {
        return { outcome: "not_found", retryable: false, message: "Not found." };
      },
    };

    await expect(
      runHelpdeskPortConformance({
        id: "planted-secret-leak",
        sensitiveValues: [FIXTURE_API_KEY],
        createTicket: () => ({
          adapter: leakyAdapter,
          request: {
            idempotencyKey: "idem-1",
            subject: "Help",
            body: "Need help",
            customerEmail: FIXTURE_CUSTOMER_EMAIL,
          },
          readIoCount: () => 0,
        }),
        notFoundTicket: () => ({
          adapter: leakyAdapter,
          request: { ticketReference: "999" },
          readIoCount: () => 0,
        }),
        transientError: () => ({
          adapter: leakyAdapter,
          request: {
            idempotencyKey: "idem-2",
            subject: "Help",
            body: "Need help",
            customerEmail: FIXTURE_CUSTOMER_EMAIL,
          },
          readIoCount: () => 0,
        }),
      }),
    ).rejects.toThrow(/HELPDESK_PORT_CONFORMANCE:secret_leak/u);
  });

  it("Negative control 2: performing I/O on invalid createTicket input fails conformance", async () => {
    let io = 0;
    const ioOnInvalidCreateAdapter: HelpdeskPort = {
      capabilities: () => ({
        ...projectGorgiasStaticCapabilities(),
        supportsCustomerContextSync: false,
      }),
      async createTicket(req) {
        io += 1; // Planted defect: performs I/O before validating blank idempotencyKey/subject/body/email
        if (req.idempotencyKey.trim().length === 0) {
          return {
            outcome: "refused",
            reason: "invalid_request",
            retryable: false,
            message: "Blank idempotencyKey.",
          };
        }
        return {
          outcome: "created",
          ticketReference: FIXTURE_TICKET_ID,
          status: "open",
          retryable: false,
        };
      },
      async getTicket(req) {
        if (req.ticketReference === FIXTURE_TICKET_ID) {
          return {
            outcome: "found",
            ticket: {
              ticketReference: FIXTURE_TICKET_ID,
              subject: "Help",
              status: "open",
              customerEmail: FIXTURE_CUSTOMER_EMAIL,
              createdAtIso: "2026-11-12T10:00:00Z",
              updatedAtIso: "2026-11-12T10:05:00Z",
            },
            retryable: false,
          };
        }
        return { outcome: "not_found", retryable: false, message: "Not found." };
      },
    };

    await expect(
      runHelpdeskPortConformance({
        id: "planted-io-on-invalid-create",
        createTicket: () => ({
          adapter: ioOnInvalidCreateAdapter,
          request: {
            idempotencyKey: "idem-1",
            subject: "Help",
            body: "Need help",
            customerEmail: FIXTURE_CUSTOMER_EMAIL,
          },
          readIoCount: () => io,
        }),
        notFoundTicket: () => ({
          adapter: ioOnInvalidCreateAdapter,
          request: { ticketReference: "999" },
          readIoCount: () => io,
        }),
        transientError: () => ({
          adapter: ioOnInvalidCreateAdapter,
          request: {
            idempotencyKey: "idem-2",
            subject: "Help",
            body: "Need help",
            customerEmail: FIXTURE_CUSTOMER_EMAIL,
          },
          readIoCount: () => io,
        }),
      }),
    ).rejects.toThrow(/HELPDESK_PORT_CONFORMANCE:refusal_performed_io/u);
  });
});
