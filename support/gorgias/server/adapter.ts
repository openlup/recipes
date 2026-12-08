import {
  createRetryAfterCooldown,
  verifyHmacSha256,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";
import type {
  CreateHelpdeskTicketRequest,
  CreateHelpdeskTicketResult,
  GetHelpdeskTicketRequest,
  GetHelpdeskTicketResult,
  HelpdeskPort,
  HelpdeskPortCapabilities,
  HelpdeskRefusalReason,
  HelpdeskTicketPriority,
  HelpdeskTicketSnapshot,
  HelpdeskTicketStatus,
  SyncHelpdeskCustomerContextRequest,
  SyncHelpdeskCustomerContextResult,
} from "@openlup/platform/account-support/contracts";
import {
  GORGIAS_WEBHOOK_SIGNATURE_HEADER,
  GorgiasClientError,
  createGorgiasHttpClient,
  type GorgiasClient,
  type GorgiasFetchLike,
  type GorgiasTicketPayload,
} from "./client-contract.js";

export const GORGIAS_PROVIDER_KIND = "gorgias" as const;

export const GORGIAS_STATIC_CAPABILITIES: HelpdeskPortCapabilities = Object.freeze({
  providerKind: GORGIAS_PROVIDER_KIND,
  supportsTicketCreate: true,
  supportsTicketReply: false,
  supportsCustomerContextSync: true,
  supportsOrderTimelineLink: true,
  supportsWebhookVerification: true,
});

export function projectGorgiasStaticCapabilities(
  capabilities: HelpdeskPortCapabilities = GORGIAS_STATIC_CAPABILITIES,
): HelpdeskPortCapabilities {
  return {
    providerKind: capabilities.providerKind,
    supportsTicketCreate: capabilities.supportsTicketCreate,
    supportsTicketReply: capabilities.supportsTicketReply,
    supportsCustomerContextSync: capabilities.supportsCustomerContextSync,
    supportsOrderTimelineLink: capabilities.supportsOrderTimelineLink,
    supportsWebhookVerification: capabilities.supportsWebhookVerification,
  };
}

export type GorgiasHelpdeskAdapterOptions =
  | {
      readonly client: GorgiasClient;
      readonly clock?: () => number;
      readonly maxCooldownSeconds?: number;
    }
  | {
      readonly subdomain: string;
      readonly apiEmail: string;
      readonly apiKey: string;
      readonly fetchImpl: GorgiasFetchLike;
      readonly timeoutMs?: number;
      readonly maxResponseBytes?: number;
      readonly clock?: () => number;
      readonly maxCooldownSeconds?: number;
    };

const CONTROL_CHAR_PATTERN = /[\r\n\u0000-\u001f\u007f]/u;
const SAFE_TICKET_REFERENCE_PATTERN = /^[A-Za-z0-9._:-]{1,160}$/u;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/u;
const ISO_8601_WITH_TZ_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

export function mapGorgiasStatus(raw: string | undefined): HelpdeskTicketStatus {
  switch (raw?.trim().toLowerCase()) {
    case "open":
      return "open";
    case "pending":
    case "snoozed":
      return "pending";
    case "solved":
    case "resolved":
      return "solved";
    case "closed":
      return "closed";
    default:
      return "open";
  }
}

function mapGorgiasPriority(raw: string | null | undefined): HelpdeskTicketPriority | undefined {
  switch (raw?.trim().toLowerCase()) {
    case "low":
      return "low";
    case "normal":
    case "medium":
      return "normal";
    case "high":
      return "high";
    case "urgent":
    case "critical":
      return "urgent";
    default:
      return undefined;
  }
}

function trimOptional(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length <= maxLength ? trimmed : trimmed.slice(0, maxLength);
}

function normalizeId(value: number | string | undefined): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  return trimOptional(value, 160);
}

function normalizeHttpsUrl(value: string | undefined): string | undefined {
  const trimmed = trimOptional(value, 2048);
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

function normalizeIsoTimestamp(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (ISO_8601_WITH_TZ_PATTERN.test(trimmed) && !Number.isNaN(Date.parse(trimmed))) {
    return trimmed;
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedMs)) {
    return new Date(parsedMs).toISOString();
  }
  return undefined;
}

function isSafeTicketReference(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 160) return false;
  if (CONTROL_CHAR_PATTERN.test(value)) return false;
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..")) return false;
  return SAFE_TICKET_REFERENCE_PATTERN.test(trimmed);
}

function isNonBlankSafeString(value: unknown, maxLength: number): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return false;
  return !CONTROL_CHAR_PATTERN.test(value);
}

function isValidEmail(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 320) return false;
  if (CONTROL_CHAR_PATTERN.test(value)) return false;
  return EMAIL_PATTERN.test(trimmed);
}

function normalizeTags(
  raw: readonly (string | { readonly name?: string })[] | undefined,
): readonly string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const tags: string[] = [];
  for (const item of raw) {
    const label = typeof item === "string" ? trimOptional(item, 64) : trimOptional(item?.name, 64);
    if (label) tags.push(label);
  }
  return tags.length > 0 ? tags : undefined;
}

function normalizeTicketSnapshot(
  payload: GorgiasTicketPayload,
  origin: string,
  fallbackRef: string,
): HelpdeskTicketSnapshot | null {
  const ticketReference = normalizeId(payload.id) ?? fallbackRef;
  const subject = trimOptional(payload.subject, 512);
  const customerEmail = trimOptional(payload.customer?.email, 320);
  const createdAtIso = normalizeIsoTimestamp(payload.created_datetime);
  const rawUpdatedAtIso = normalizeIsoTimestamp(payload.updated_datetime) ?? createdAtIso;

  if (!ticketReference || !subject || !customerEmail || !createdAtIso || !rawUpdatedAtIso) {
    return null;
  }

  const updatedAtIso =
    Date.parse(rawUpdatedAtIso) < Date.parse(createdAtIso) ? createdAtIso : rawUpdatedAtIso;

  const status = mapGorgiasStatus(payload.status);
  const priority = mapGorgiasPriority(payload.priority);
  const tags = normalizeTags(payload.tags);
  const meta = payload.meta;
  const orderRef = trimOptional(meta?.["order_ref"], 160);
  const subscriptionRef = trimOptional(meta?.["subscription_ref"], 160);
  const ticketUrl = normalizeHttpsUrl(
    payload.uri?.startsWith("https://")
      ? payload.uri
      : `${origin}/app/ticket/${encodeURIComponent(ticketReference)}`,
  );

  return {
    ticketReference,
    subject,
    status,
    ...(priority !== undefined ? { priority } : {}),
    customerEmail,
    ...(orderRef !== undefined ? { orderRef } : {}),
    ...(subscriptionRef !== undefined ? { subscriptionRef } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(ticketUrl !== undefined ? { ticketUrl } : {}),
    createdAtIso,
    updatedAtIso,
  };
}

function mapFailureReason(
  err: unknown,
  cooldown: RetryAfterCooldown,
): { readonly reason: HelpdeskRefusalReason; readonly retryable: boolean; readonly message: string } {
  if (err instanceof GorgiasClientError) {
    if (err.kind === "not_found") {
      return {
        reason: "not_found",
        retryable: false,
        message: "Helpdesk resource was not found.",
      };
    }
    if (err.kind === "rate_limited") {
      cooldown.recordRetryAfter(err.retryAfterSeconds);
      return {
        reason: "rate_limited",
        retryable: true,
        message: "Gorgias API rate limit exceeded.",
      };
    }
    if (err.kind === "auth_failed" || err.kind === "invalid_config") {
      return {
        reason: "configuration_error",
        retryable: false,
        message: "Gorgias adapter configuration or credentials were rejected.",
      };
    }
    if (
      err.kind === "provider_unavailable" ||
      err.kind === "timeout" ||
      err.kind === "malformed_response"
    ) {
      return {
        reason: "provider_unavailable",
        retryable: true,
        message: "Gorgias helpdesk service is temporarily unavailable.",
      };
    }
    return {
      reason: "provider_rejected",
      retryable: err.retryable,
      message: "Gorgias rejected the helpdesk request.",
    };
  }
  return {
    reason: "provider_unavailable",
    retryable: true,
    message: "Gorgias helpdesk request failed unexpectedly.",
  };
}

export function createGorgiasHelpdeskAdapter(options: GorgiasHelpdeskAdapterOptions): HelpdeskPort {
  const client: GorgiasClient =
    "client" in options
      ? options.client
      : createGorgiasHttpClient({
          subdomain: options.subdomain,
          apiEmail: options.apiEmail,
          apiKey: options.apiKey,
          fetchImpl: options.fetchImpl,
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.maxResponseBytes !== undefined
            ? { maxResponseBytes: options.maxResponseBytes }
            : {}),
          ...(options.clock !== undefined ? { clock: options.clock } : {}),
        });

  const cooldown = createRetryAfterCooldown({
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.maxCooldownSeconds !== undefined
      ? { maxCooldownSeconds: options.maxCooldownSeconds }
      : {}),
  });

  return Object.freeze({
    capabilities(): HelpdeskPortCapabilities {
      return projectGorgiasStaticCapabilities();
    },

    async createTicket(request: CreateHelpdeskTicketRequest): Promise<CreateHelpdeskTicketResult> {
      if (!isNonBlankSafeString(request.idempotencyKey, 160)) {
        return {
          outcome: "refused",
          reason: "invalid_request",
          retryable: false,
          message: "Idempotency key must be a non-blank string without control characters.",
        };
      }
      if (!isNonBlankSafeString(request.subject, 512)) {
        return {
          outcome: "refused",
          reason: "invalid_request",
          retryable: false,
          message: "Ticket subject must be a non-blank string.",
        };
      }
      if (typeof request.body !== "string" || request.body.trim().length === 0) {
        return {
          outcome: "refused",
          reason: "invalid_request",
          retryable: false,
          message: "Ticket body must be non-blank.",
        };
      }
      if (!isValidEmail(request.customerEmail)) {
        return {
          outcome: "refused",
          reason: "invalid_request",
          retryable: false,
          message: "Customer email address is invalid.",
        };
      }

      if (cooldown.isCoolingDown()) {
        return {
          outcome: "refused",
          reason: "rate_limited",
          retryable: true,
          message: "Gorgias adapter is cooling down after a rate limit response.",
        };
      }

      const customerEmail = request.customerEmail.trim();
      const customerName = trimOptional(request.customerName, 160);
      const channel = request.channel ?? "api";
      const meta: Record<string, string> = {};
      if (request.metadata) {
        for (const [k, v] of Object.entries(request.metadata)) {
          if (k.trim().length > 0 && typeof v === "string") {
            meta[k.trim()] = v;
          }
        }
      }
      const orderRef = trimOptional(request.orderRef, 160);
      const subscriptionRef = trimOptional(request.subscriptionRef, 160);
      if (orderRef) meta["order_ref"] = orderRef;
      if (subscriptionRef) meta["subscription_ref"] = subscriptionRef;

      const tags =
        request.tags && request.tags.length > 0
          ? request.tags
              .map((tag) => trimOptional(tag, 64))
              .filter((tag): tag is string => tag !== undefined)
              .map((name) => ({ name }))
          : undefined;

      try {
        const created = await client.createTicket({
          idempotencyKey: request.idempotencyKey.trim(),
          payload: {
            subject: request.subject.trim(),
            channel,
            via: "api",
            ...(request.priority !== undefined ? { priority: request.priority } : {}),
            customer: {
              email: customerEmail,
              ...(customerName !== undefined ? { name: customerName } : {}),
            },
            messages: [
              {
                channel,
                via: "api",
                from_agent: false,
                body_text: request.body.trim(),
                sender: {
                  email: customerEmail,
                  ...(customerName !== undefined ? { name: customerName } : {}),
                },
              },
            ],
            ...(tags && tags.length > 0 ? { tags } : {}),
            ...(Object.keys(meta).length > 0 ? { meta } : {}),
            ...(orderRef !== undefined ? { external_id: orderRef } : {}),
          },
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        });

        const ticketReference = normalizeId(created.id);
        if (!ticketReference) {
          return {
            outcome: "refused",
            reason: "provider_unavailable",
            retryable: true,
            message: "Gorgias returned a ticket response without a valid identifier.",
          };
        }

        const status = mapGorgiasStatus(created.status);
        const ticketUrl = normalizeHttpsUrl(
          created.uri?.startsWith("https://")
            ? created.uri
            : `${client.origin}/app/ticket/${encodeURIComponent(ticketReference)}`,
        );

        return {
          outcome: "created",
          ticketReference,
          status,
          ...(ticketUrl !== undefined ? { ticketUrl } : {}),
          retryable: false,
        };
      } catch (err) {
        const failure = mapFailureReason(err, cooldown);
        return {
          outcome: "refused",
          reason: failure.reason,
          retryable: failure.retryable,
          message: failure.message,
        };
      }
    },

    async getTicket(request: GetHelpdeskTicketRequest): Promise<GetHelpdeskTicketResult> {
      if (!isSafeTicketReference(request.ticketReference)) {
        return {
          outcome: "refused",
          reason: "invalid_request",
          retryable: false,
          message: "Ticket reference is invalid or contains unsafe characters.",
        };
      }

      if (cooldown.isCoolingDown()) {
        return {
          outcome: "refused",
          reason: "rate_limited",
          retryable: true,
          message: "Gorgias adapter is cooling down after a rate limit response.",
        };
      }

      const ticketReference = request.ticketReference.trim();
      try {
        const payload = await client.getTicket({
          ticketReference,
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        });
        if (!payload) {
          return {
            outcome: "not_found",
            retryable: false,
            message: "Helpdesk ticket was not found.",
          };
        }

        const ticket = normalizeTicketSnapshot(payload, client.origin, ticketReference);
        if (!ticket) {
          return {
            outcome: "refused",
            reason: "provider_unavailable",
            retryable: true,
            message: "Gorgias returned a malformed ticket snapshot.",
          };
        }

        return {
          outcome: "found",
          ticket,
          retryable: false,
        };
      } catch (err) {
        const failure = mapFailureReason(err, cooldown);
        return {
          outcome: "refused",
          reason: failure.reason,
          retryable: failure.retryable,
          message: failure.message,
        };
      }
    },

    async syncCustomerContext(
      request: SyncHelpdeskCustomerContextRequest,
    ): Promise<SyncHelpdeskCustomerContextResult> {
      if (!isNonBlankSafeString(request.idempotencyKey, 160)) {
        return {
          outcome: "refused",
          reason: "invalid_request",
          retryable: false,
          message: "Idempotency key must be a non-blank string without control characters.",
        };
      }
      if (!isValidEmail(request.customerEmail)) {
        return {
          outcome: "refused",
          reason: "invalid_request",
          retryable: false,
          message: "Customer email address is invalid.",
        };
      }

      if (cooldown.isCoolingDown()) {
        return {
          outcome: "refused",
          reason: "rate_limited",
          retryable: true,
          message: "Gorgias adapter is cooling down after a rate limit response.",
        };
      }

      const customerEmail = request.customerEmail.trim();
      const displayName = trimOptional(request.displayName, 160);
      const customerRef = trimOptional(request.customerRef, 160);
      const locale = trimOptional(request.locale, 32);
      const data: Record<string, unknown> = {};
      if (request.countryCode !== undefined) data["country_code"] = request.countryCode.trim();
      if (request.activeSubscriptionCount !== undefined) {
        data["active_subscription_count"] = request.activeSubscriptionCount;
      }
      if (request.totalOrderCount !== undefined) {
        data["total_order_count"] = request.totalOrderCount;
      }
      if (request.recentOrderRefs !== undefined) {
        data["recent_order_refs"] = [...request.recentOrderRefs];
      }
      if (request.tags !== undefined) {
        data["tags"] = [...request.tags];
      }

      try {
        const synced = await client.syncCustomerContext({
          idempotencyKey: request.idempotencyKey.trim(),
          payload: {
            email: customerEmail,
            ...(displayName !== undefined ? { name: displayName } : {}),
            ...(customerRef !== undefined ? { external_id: customerRef } : {}),
            ...(locale !== undefined ? { language: locale } : {}),
            ...(Object.keys(data).length > 0 ? { data } : {}),
          },
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        });

        const externalCustomerReference =
          normalizeId(synced.id) ?? trimOptional(synced.external_id, 160);
        if (!externalCustomerReference) {
          return {
            outcome: "refused",
            reason: "provider_unavailable",
            retryable: true,
            message: "Gorgias returned a customer response without a valid identifier.",
          };
        }

        return {
          outcome: "synced",
          externalCustomerReference,
          retryable: false,
        };
      } catch (err) {
        const failure = mapFailureReason(err, cooldown);
        return {
          outcome: "refused",
          reason: failure.reason,
          retryable: failure.retryable,
          message: failure.message,
        };
      }
    },
  });
}

export interface VerifyGorgiasWebhookInput {
  readonly rawBody: string | Uint8Array;
  readonly headers: Readonly<Record<string, string | string[] | undefined>> | Headers;
  readonly secrets: readonly string[];
}

function readHeaderCaseInsensitive(
  headers: Readonly<Record<string, string | string[] | undefined>> | Headers,
  name: string,
): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      if (Array.isArray(value)) return value[0];
      return value;
    }
  }
  return undefined;
}

/**
 * Verifies a Gorgias webhook request using the `X-Gorgias-Signature`
 * hex-encoded HMAC-SHA256 signature over the raw request body.
 */
export function verifyGorgiasWebhook(input: VerifyGorgiasWebhookInput): boolean {
  const signature = readHeaderCaseInsensitive(input.headers, GORGIAS_WEBHOOK_SIGNATURE_HEADER);
  if (!signature || signature.trim().length === 0) {
    return false;
  }
  return verifyHmacSha256({
    payload: input.rawBody,
    signature: signature.trim(),
    secrets: input.secrets,
    encoding: "hex",
    prefix: "sha256=",
  });
}
