import { createHash } from "node:crypto";
import { sanitizeDiagnosticCode } from "@openlup/platform/adapter-kit";
import type {
  DispatchEvidence,
  FulfillmentCapabilityDescriptor,
  FulfillmentDispatchPort,
  FulfillmentDispatchRequest,
  FulfillmentDispatchResult,
  FulfillmentLabelPort,
  FulfillmentObservation,
  FulfillmentObservationCodecs,
  FulfillmentObservationPagePort,
  FulfillmentOperationError,
  FulfillmentProductSyncProvider,
  FulfillmentProviderAdapter,
  FulfillmentReadbackPort,
  FulfillmentReadbackResult,
  FulfillmentReconciliationObservation,
  FulfillmentRefusal,
  FulfillmentStockSyncProvider,
} from "@openlup/platform/fulfillment/contracts";
import {
  ShipMonkTransportError,
  assertSafeShipMonkOrderId,
  type ShipMonkClient,
  type ShipMonkCreateOrderPayload,
  type ShipMonkOrderRecord,
} from "./client-contract.js";
import {
  SHIPMONK_MAPPER_VERSION,
  SHIPMONK_PROVIDER_REF,
  buildNormalizedTrackingRefs,
  createShipMonkWebhookVerifier,
  deterministicEvidenceReference,
  mapShipMonkStatus,
} from "./webhook.js";

const SAFE_REF_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/u;
const RFC3339_OFFSET_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
const MAX_PREPARED_ENTRIES = 2048;
const MAX_OUTCOME_ENTRIES = 2048;

export const shipmonkFulfillmentCapabilities: Readonly<FulfillmentCapabilityDescriptor> = Object.freeze({
  providerRef: SHIPMONK_PROVIDER_REF,
  role: "warehouse",
  operations: Object.freeze({
    dispatch: Object.freeze({ supported: true as const }),
    readback: Object.freeze({ supported: true as const }),
    exactAbsence: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    verifyObservation: Object.freeze({ supported: true as const }),
    syncStock: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    syncProducts: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    labelCreate: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    labelRead: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    labelVoid: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    cancel: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    pickupPoint: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    courierPickup: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
  }),
  authentication: "token",
  freshness: "not_available",
  defaultOff: true,
  selected: false,
  readiness: Object.freeze({
    ready: false as const,
    refusal: Object.freeze({
      reason: "not_ready" as const,
      phase: "selection" as const,
      retryable: false,
    }),
  }),
  ownsDeliveredNotification: false,
  stockAuthority: "local_atp",
  inventory: Object.freeze({
    reservationOwner: "local" as const,
    consumption: "finished_picking" as const,
  }),
  stockMovements: false,
  independentSplits: false,
  transportSelection: "provider",
  labelReadOwner: "none",
  actionPolicy: Object.freeze({
    providerSpecificAdminActions: false,
    genericAdminActions: true,
    mutationSurface: "provider_adapter" as const,
  }),
});

export function projectShipMonkStaticCapabilities(): FulfillmentCapabilityDescriptor {
  return JSON.parse(JSON.stringify(shipmonkFulfillmentCapabilities)) as FulfillmentCapabilityDescriptor;
}

export interface CreateShipMonkFulfillmentAdapterOptions {
  readonly client: ShipMonkClient;
  readonly webhookSigningSecrets: readonly string[];
  readonly clock: () => string;
  readonly selected?: boolean;
  readonly ready?: boolean;
  readonly approveTrackingUrl?: (url: string) => boolean;
  readonly observationCodecs?: FulfillmentObservationCodecs;
  readonly maxWebhookBodyBytes?: number;
}

interface PreparedCommandEntry {
  readonly requestKey: string;
  readonly fulfillmentRef: string;
  readonly orderKey: string;
  readonly command: ShipMonkCreateOrderPayload;
  readonly evidence: DispatchEvidence;
}

function boundedSet<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function safeRef(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && SAFE_REF_REGEX.test(trimmed) ? trimmed : null;
}

function safeIsoDate(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !ISO_DATE_REGEX.test(value)) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString().slice(0, 10) === value ? value : null;
}

function safeRfc3339(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !RFC3339_OFFSET_REGEX.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function toOperationError(
  error: unknown,
  defaultMayHaveSucceeded: boolean,
): FulfillmentOperationError {
  if (error instanceof ShipMonkTransportError) {
    return {
      code: sanitizeDiagnosticCode(error.code, "SHIPMONK_OPERATION_FAILED"),
      status: error.status,
      retryable: error.retryable,
      mayHaveSucceeded: error.mayHaveSucceeded,
      submissionAttempted: error.submissionAttempted,
      responseBodyRead: error.responseBodyRead,
    };
  }
  return {
    code: "SHIPMONK_TRANSPORT_ERROR",
    status: null,
    retryable: true,
    mayHaveSucceeded: defaultMayHaveSucceeded,
    submissionAttempted: defaultMayHaveSucceeded,
    responseBodyRead: false,
  };
}

function cloneResult<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function buildObservationFromOrderRecord(params: {
  readonly record: ShipMonkOrderRecord;
  readonly source: "provider_response" | "provider_reconciliation";
  readonly receivedAt: string;
  readonly externalRefOverride?: string;
  readonly correlationOverride?: { readonly fulfillmentRef?: string | null };
  readonly approveTrackingUrl?: ((url: string) => boolean) | undefined;
  readonly observationCodecs?: FulfillmentObservationCodecs | undefined;
}): FulfillmentReconciliationObservation {
  const externalRef = params.externalRefOverride ?? safeRef(params.record.id);
  const shipments = params.record.shipments ?? [];
  const latestShipment = shipments.length > 0 ? shipments[shipments.length - 1] : undefined;
  const shipmentStatus = latestShipment?.status?.trim() || null;
  const mapped = mapShipMonkStatus(params.record.status, shipmentStatus);

  const occurredAt =
    safeRfc3339(params.record.updated_at) ??
    safeRfc3339(latestShipment?.updated_at) ??
    safeRfc3339(params.record.created_at) ??
    params.receivedAt;
  const createdAt = safeRfc3339(params.record.created_at);
  const updatedAt = safeRfc3339(params.record.updated_at) ?? occurredAt;

  const canonicalSnapshot = JSON.stringify({
    id: params.record.id,
    order_key: params.record.order_key ?? null,
    status: params.record.status,
    shipmentStatus,
    updatedAt,
  });
  const digest = createHash("sha256").update(canonicalSnapshot, "utf8").digest("hex");
  const rawRef = deterministicEvidenceReference(digest);

  const orderNumber = safeRef(params.record.order_number);
  const parcelRef = safeRef(params.record.order_key) ?? orderNumber;
  const correlation: FulfillmentObservation["correlation"] = {
    orderRef: null,
    fulfillmentRef: safeRef(params.correlationOverride?.fulfillmentRef) ?? null,
    externalRef,
    orderNumber,
    providerFulfillmentRef: safeRef(latestShipment?.id) ?? externalRef,
    parcelRef,
  };

  if (!externalRef || !mapped) {
    return {
      kind: "unmapped",
      externalRef,
      evidence: {
        eventKey: `shipmonk:unmapped:${externalRef ?? "unknown"}:${digest.slice(0, 16)}`,
        correlation,
        providerStatus: { primary: safeRef(params.record.status), subStatus: safeRef(shipmentStatus) },
      },
    };
  }

  const occurrenceKey = `sm_rb_${digest.slice(0, 24)}`;
  const eventKey = `shipmonk:${externalRef}:${mapped.eventKind}:${mapped.canonicalStatus}:${occurredAt}:${occurrenceKey}`;
  const factId = `sm_fact_${createHash("sha256").update(eventKey).digest("hex").slice(0, 24)}`;

  const tracking = buildNormalizedTrackingRefs({
    rawTracking: shipments
      .filter((s) => s.tracking_number !== undefined)
      .map((s) => ({
        trackingNumber: s.tracking_number,
        carrierCode: s.carrier,
        serviceRef: s.service,
        trackingUrl: s.tracking_url,
      })),
    approveTrackingUrl: params.approveTrackingUrl,
    codecs: params.observationCodecs,
  });

  const diagnostics: NonNullable<FulfillmentObservation["diagnostics"]> = {};
  if (tracking.rejectedTrackingRefs > 0 || tracking.rejectedTrackingUrls > 0) {
    diagnostics.admission = {
      rejectedTrackingRefs: tracking.rejectedTrackingRefs,
      rejectedTrackingUrls: tracking.rejectedTrackingUrls,
    };
  }
  if (tracking.redactedFieldCount > 0) {
    diagnostics.redactedFieldCount = tracking.redactedFieldCount;
  }

  return {
    kind: "found",
    externalRef,
    createdAt,
    updatedAt,
    observation: {
      eventKey,
      correlation,
      providerStatus: { primary: safeRef(params.record.status), subStatus: safeRef(shipmentStatus) },
      fact: {
        schemaVersion: 1,
        mapperVersion: SHIPMONK_MAPPER_VERSION,
        factId,
        providerKind: SHIPMONK_PROVIDER_REF,
        fulfillmentReference: externalRef,
        canonicalStatus: mapped.canonicalStatus,
        provenance: { source: params.source, authority: "provider_asserted" },
        occurredAt,
        receivedAt: params.receivedAt,
        rawEvent: { reference: rawRef, digestAlgorithm: "sha256", digest },
      },
      eventKind: mapped.eventKind,
      firstReceivedAt: params.receivedAt,
      trackingRefs: tracking.trackingRefs,
      intake: { occurredAt, occurrenceKey, recovery: mapped.recovery },
      ...(Object.keys(diagnostics).length > 0 ? { diagnostics } : {}),
    },
  };
}

export function createShipMonkFulfillmentAdapter(
  options: CreateShipMonkFulfillmentAdapterOptions,
): FulfillmentProviderAdapter {
  const baseCaps = projectShipMonkStaticCapabilities();
  const capabilities: FulfillmentCapabilityDescriptor = {
    ...baseCaps,
    selected: options.selected === true,
    readiness:
      options.ready === true
        ? { ready: true }
        : {
            ready: false,
            refusal: { reason: "not_ready", phase: "selection", retryable: false },
          },
  };

  const preparedByFingerprint = new Map<string, PreparedCommandEntry>();
  const retainedOutcomes = new Map<string, FulfillmentDispatchResult>();
  let exhaustedAtPage: number | null = null;

  const dispatch: FulfillmentDispatchPort = {
    async prepare(request: FulfillmentDispatchRequest) {
      if (!request.selection.providerRef) {
        return { kind: "refused", refusal: { reason: "selection_required", phase: "selection", retryable: false } };
      }
      if (request.selection.providerRef !== SHIPMONK_PROVIDER_REF) {
        return { kind: "refused", refusal: { reason: "provider_mismatch", phase: "selection", retryable: false } };
      }
      if (request.selection.deliveryKind === "parcel-locker" || request.selection.pickupPoint !== null) {
        return { kind: "refused", refusal: { reason: "unsupported", phase: "prepare", retryable: false } };
      }

      const orderKey = (request.parcelRef ?? request.fulfillmentRef).trim();
      const validLines =
        request.lines.length > 0 &&
        request.lines.every(
          (line) => Boolean(line.skuRef.trim()) && Number.isSafeInteger(line.quantity) && line.quantity > 0,
        );
      const line1 = request.recipient.line1.trim();
      const city = request.recipient.city.trim();
      const postalCode = request.recipient.postalCode.trim();
      const country = request.recipient.country.trim().toUpperCase();
      const state = request.recipient.subdivision?.trim() || undefined;
      const validAddress =
        Boolean(line1) && Boolean(city) && Boolean(postalCode) && /^[A-Z]{2}$/u.test(country);

      if (!orderKey || !SAFE_REF_REGEX.test(orderKey) || !request.requestKey.trim() || !validLines || !validAddress) {
        return { kind: "refused", refusal: { reason: "not_dispatchable", phase: "prepare", retryable: false } };
      }

      const orderNumber = (request.orderNumber?.trim() || request.orderRef.trim()).slice(0, 128);
      const line2 = request.recipient.line2?.trim() || undefined;
      const email = request.recipient.email?.trim() || undefined;
      const phone = request.recipient.phone?.trim() || undefined;

      const command: ShipMonkCreateOrderPayload = {
        order_key: orderKey,
        order_number: orderNumber,
        ...(request.selection.serviceRef ? { shipping_service: request.selection.serviceRef.trim() } : {}),
        shipping_address: {
          name: request.recipient.name?.trim() || "Recipient",
          street1: line1,
          ...(line2 ? { street2: line2 } : {}),
          city,
          ...(state ? { state } : {}),
          zip: postalCode,
          country_code: country,
          ...(email ? { email } : {}),
          ...(phone ? { phone } : {}),
        },
        items: request.lines.map((line) => ({
          sku: line.skuRef.trim(),
          quantity: line.quantity,
        })),
      };

      const commandFingerprint = createHash("sha256").update(JSON.stringify(command), "utf8").digest("hex");

      let redactedFieldCount = 0;
      const carrierRef =
        request.selection.carrierRef === null
          ? null
          : (safeRef(request.selection.carrierRef) ?? ((redactedFieldCount += 1), null));
      const serviceRef =
        request.selection.serviceRef === null
          ? null
          : (safeRef(request.selection.serviceRef) ?? ((redactedFieldCount += 1), null));

      const items = request.lines.map((line) => ({
        skuRef: safeRef(line.skuRef) ?? ((redactedFieldCount += 1), "redacted"),
        quantity: line.quantity,
        lotRef: line.lotRef == null ? null : (safeRef(line.lotRef) ?? ((redactedFieldCount += 1), null)),
        expirationDate:
          line.expirationDate == null
            ? null
            : (safeIsoDate(line.expirationDate) ?? ((redactedFieldCount += 1), null)),
      }));

      const evidence: DispatchEvidence = {
        commandFingerprint,
        contactRevision: { ...request.contactRevision },
        providerRef: SHIPMONK_PROVIDER_REF,
        carrierRef,
        serviceRef,
        transcript: {
          itemCount: items.length,
          items,
          deliveryKind: "courier",
          pickupPointRef: null,
          ...(redactedFieldCount > 0 ? { redactedFieldCount } : {}),
        },
      };

      boundedSet(
        preparedByFingerprint,
        commandFingerprint,
        { requestKey: request.requestKey, fulfillmentRef: request.fulfillmentRef, orderKey, command, evidence },
        MAX_PREPARED_ENTRIES,
      );
      return { kind: "prepared", evidence: cloneResult(evidence) };
    },

    async dispatch(request, evidence) {
      const prepared = preparedByFingerprint.get(evidence.commandFingerprint);
      const matches =
        prepared !== undefined &&
        prepared.requestKey === request.requestKey &&
        prepared.fulfillmentRef === request.fulfillmentRef &&
        prepared.evidence.providerRef === evidence.providerRef &&
        prepared.evidence.contactRevision.schemaVersion === evidence.contactRevision.schemaVersion &&
        prepared.evidence.contactRevision.source === evidence.contactRevision.source &&
        prepared.evidence.contactRevision.revision === evidence.contactRevision.revision;

      if (!matches) {
        return {
          kind: "not_dispatched",
          effectMayHaveSucceeded: false,
          refusal: { reason: "not_dispatchable", phase: "dispatch", retryable: false },
        };
      }

      const retained = retainedOutcomes.get(evidence.commandFingerprint);
      if (retained) return cloneResult(retained);

      try {
        const created = await options.client.createOrder(prepared.command);
        if (!created || !created.id) {
          const malformed: FulfillmentDispatchResult = {
            kind: "unknown",
            effectMayHaveSucceeded: true,
            refusal: { reason: "io_failure", phase: "dispatch", retryable: true },
            error: {
              code: "SHIPMONK_MALFORMED_RESPONSE",
              status: null,
              retryable: true,
              mayHaveSucceeded: true,
              submissionAttempted: true,
              responseBodyRead: true,
            },
          };
          boundedSet(retainedOutcomes, evidence.commandFingerprint, malformed, MAX_OUTCOME_ENTRIES);
          return cloneResult(malformed);
        }
        const externalRef = created.id;
        const receiptKey = `shipmonk:receipt:${externalRef}`;
        const accepted: FulfillmentDispatchResult = {
          kind: "accepted",
          externalRef,
          evidence: cloneResult(prepared.evidence),
          providerAttemptKey: `shipmonk:attempt:${evidence.commandFingerprint.slice(0, 24)}`,
          labelKey: receiptKey,
          receiptKey,
        };
        boundedSet(retainedOutcomes, evidence.commandFingerprint, accepted, MAX_OUTCOME_ENTRIES);
        return cloneResult(accepted);
      } catch (error) {
        const opError = toOperationError(error, true);
        if (opError.submissionAttempted === false) {
          return {
            kind: "not_dispatched",
            effectMayHaveSucceeded: false,
            refusal: { reason: "io_failure", phase: "dispatch", retryable: opError.retryable },
            error: opError,
          };
        }
        if (!opError.mayHaveSucceeded) {
          return {
            kind: "not_dispatched",
            effectMayHaveSucceeded: false,
            refusal: { reason: "not_dispatchable", phase: "dispatch", retryable: false },
            error: opError,
          };
        }
        const unknownResult: FulfillmentDispatchResult = {
          kind: "unknown",
          effectMayHaveSucceeded: true,
          refusal: { reason: "io_failure", phase: "dispatch", retryable: true },
          error: opError,
        };
        boundedSet(retainedOutcomes, evidence.commandFingerprint, unknownResult, MAX_OUTCOME_ENTRIES);
        return cloneResult(unknownResult);
      }
    },
  };

  const observation = createShipMonkWebhookVerifier({
    webhookSigningSecrets: options.webhookSigningSecrets,
    approveTrackingUrl: options.approveTrackingUrl,
    observationCodecs: options.observationCodecs,
    maxBodyBytes: options.maxWebhookBodyBytes,
  });

  const readback: FulfillmentReadbackPort = {
    async read(input): Promise<FulfillmentReadbackResult> {
      if (input.providerRef !== SHIPMONK_PROVIDER_REF) {
        return { kind: "unknown", refusal: { reason: "provider_mismatch", phase: "readback", retryable: false } };
      }
      if (input.externalRef === null || !input.externalRef.trim()) {
        return { kind: "unsupported", refusal: { reason: "unsupported", phase: "readback", retryable: false } };
      }
      let safeOrderId: string;
      try {
        safeOrderId = assertSafeShipMonkOrderId(input.externalRef);
      } catch {
        return { kind: "unknown", refusal: { reason: "malformed", phase: "readback", retryable: false } };
      }

      try {
        const record = await options.client.getOrder(safeOrderId);
        if (!record) {
          return { kind: "unknown", refusal: { reason: "local_missing", phase: "readback", retryable: false } };
        }
        const built = buildObservationFromOrderRecord({
          record,
          source: "provider_response",
          receivedAt: options.clock(),
          externalRefOverride: safeOrderId,
          correlationOverride: { fulfillmentRef: input.fulfillmentRef },
          approveTrackingUrl: options.approveTrackingUrl,
          observationCodecs: options.observationCodecs,
        });
        if (built.kind === "unmapped") {
          return { kind: "unknown", refusal: { reason: "unsupported_event", phase: "readback", retryable: false } };
        }
        return built;
      } catch (error) {
        const opError = toOperationError(error, false);
        return { kind: "unknown", refusal: { reason: "io_failure", phase: "readback", retryable: opError.retryable } };
      }
    },
  };

  const reconciliation: FulfillmentObservationPagePort = {
    async readPage(input) {
      if (
        !Number.isSafeInteger(input.page) ||
        input.page < 0 ||
        !Number.isSafeInteger(input.size) ||
        input.size <= 0
      ) {
        return { kind: "failed", refusal: { reason: "malformed", phase: "readback", retryable: false } };
      }
      if (input.page === 0) exhaustedAtPage = null;
      else if (exhaustedAtPage !== null && input.page > exhaustedAtPage) {
        return { kind: "page_exhausted" };
      }

      let orders: readonly ShipMonkOrderRecord[];
      try {
        orders = await options.client.listOrders({ page: input.page + 1, limit: input.size });
      } catch (error) {
        const opError = toOperationError(error, false);
        return { kind: "failed", refusal: { reason: "io_failure", phase: "readback", retryable: opError.retryable }, error: opError };
      }

      if (orders.length === 0) {
        exhaustedAtPage = input.page;
        return { kind: "page", rows: [] };
      }
      const receivedAt = options.clock();
      return {
        kind: "page",
        rows: orders.map((record) =>
          buildObservationFromOrderRecord({
            record,
            source: "provider_reconciliation",
            receivedAt,
            approveTrackingUrl: options.approveTrackingUrl,
            observationCodecs: options.observationCodecs,
          }),
        ),
      };
    },
  };

  const unsupportedSyncRefusal: FulfillmentRefusal = { reason: "unsupported", phase: "sync", retryable: false };
  const stockSync: FulfillmentStockSyncProvider = {
    async getStock() { throw unsupportedSyncRefusal; },
    async getStockMovements() { throw unsupportedSyncRefusal; },
  };
  const label: FulfillmentLabelPort = {
    async create() { return { kind: "refused", refusal: { reason: "unsupported", phase: "dispatch", retryable: false } }; },
    async read() { return { kind: "refused", refusal: { reason: "unsupported", phase: "dispatch", retryable: false } }; },
    async void() { return { providerDeletion: "unconfirmed", labelDeleted: false, canProceed: false, refusal: { reason: "unsupported", phase: "dispatch", retryable: false } }; },
  };
  const productSync: FulfillmentProductSyncProvider = {
    async ensureProduct() { throw unsupportedSyncRefusal; },
    async getProductPacks() { throw unsupportedSyncRefusal; },
    async addProductPack() { throw unsupportedSyncRefusal; },
    async listStockedSkus() { throw unsupportedSyncRefusal; },
  };

  return { capabilities, dispatch, observation, readback, reconciliation, stockSync, label, productSync };
}
