import { createHash } from "node:crypto";
import { sanitizeDiagnosticCode } from "@openlup/platform/adapter-kit";
import type {
  CanonicalLocalFulfillmentStatus,
  DispatchEvidence,
  FulfillmentCapabilityDescriptor,
  FulfillmentDispatchPort,
  FulfillmentDispatchRequest,
  FulfillmentDispatchResult,
  FulfillmentLabelPort,
  FulfillmentObservation,
  FulfillmentObservationCodecs,
  FulfillmentObservationPagePort,
  FulfillmentObservationPort,
  FulfillmentOperationError,
  FulfillmentProductSyncProvider,
  FulfillmentProviderAdapter,
  FulfillmentReadbackPort,
  FulfillmentReadbackResult,
  FulfillmentReconciliationObservation,
  FulfillmentRefusal,
  FulfillmentStockSyncProvider,
  FulfillmentTrackingReference,
} from "@openlup/platform/fulfillment/contracts";
import {
  ExtensivTransportError,
  assertSafeExtensivOrderId,
  type ExtensivClient,
  type ExtensivCreateOrderPayload,
  type ExtensivOrderRecord,
} from "./client-contract.js";

export const EXTENSIV_PROVIDER_REF = "extensiv" as const;
export const EXTENSIV_MAPPER_VERSION = "extensiv-3plcentral-v1" as const;

const SAFE_REF_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/u;
const RFC3339_OFFSET_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
const MAX_PREPARED_ENTRIES = 2048;
const MAX_OUTCOME_ENTRIES = 2048;

export const extensivFulfillmentCapabilities: Readonly<FulfillmentCapabilityDescriptor> = Object.freeze({
  providerRef: EXTENSIV_PROVIDER_REF,
  role: "warehouse",
  operations: Object.freeze({
    dispatch: Object.freeze({ supported: true as const }),
    readback: Object.freeze({ supported: true as const }),
    exactAbsence: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    verifyObservation: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    syncStock: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    syncProducts: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    labelCreate: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    labelRead: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    labelVoid: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    cancel: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    pickupPoint: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
    courierPickup: Object.freeze({ supported: false as const, reason: "not_exposed" as const }),
  }),
  authentication: "none",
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

export function projectExtensivStaticCapabilities(): FulfillmentCapabilityDescriptor {
  return JSON.parse(JSON.stringify(extensivFulfillmentCapabilities)) as FulfillmentCapabilityDescriptor;
}

export interface CreateExtensivFulfillmentAdapterOptions {
  readonly client: ExtensivClient;
  readonly clock: () => string;
  readonly selected?: boolean;
  readonly ready?: boolean;
  readonly approveTrackingUrl?: (url: string) => boolean;
  readonly observationCodecs?: FulfillmentObservationCodecs;
}

export interface MappedExtensivStatus {
  readonly canonicalStatus: CanonicalLocalFulfillmentStatus;
  readonly eventKind: FulfillmentObservation["eventKind"];
  readonly recovery: "provider_recovered" | "delivery_only" | "manual" | null;
}

export function mapExtensivStatus(
  orderStatusRaw: string | null | undefined,
  shipmentStatusRaw?: string | null,
): MappedExtensivStatus | null {
  const normalize = (v: string | null | undefined) =>
    typeof v === "string" ? v.trim().toUpperCase().replace(/[^A-Z0-9]+/gu, "") : "";
  const order = normalize(orderStatusRaw);
  const shipment = normalize(shipmentStatusRaw);

  const checkEx = (token: string): MappedExtensivStatus | null => {
    switch (token) {
      case "EXCEPTION":
      case "ONHOLD":
      case "HOLD":
      case "RETURNED":
        return { canonicalStatus: "exception", eventKind: "parcel.exception", recovery: "manual" };
      case "DELIVERYEXCEPTION":
      case "UNDELIVERABLE":
      case "LOST":
        return { canonicalStatus: "exception", eventKind: "parcel.exception", recovery: "delivery_only" };
      case "CANCELLED":
      case "CANCELED":
        return { canonicalStatus: "cancelled", eventKind: "parcel.cancelled", recovery: null };
      default:
        return null;
    }
  };
  const orderEx = checkEx(order);
  if (orderEx) return orderEx;
  const shipEx = checkEx(shipment);
  if (shipEx) return shipEx;

  if (shipment === "DELIVERED" || order === "DELIVERED") {
    return { canonicalStatus: "delivered", eventKind: "order.delivered", recovery: null };
  }
  if (shipment === "SHIPPED" || shipment === "INTRANSIT" || order === "CLOSED" || order === "COMPLETE" || order === "SHIPPED") {
    return { canonicalStatus: "in_transit", eventKind: "order.shipped", recovery: null };
  }
  if (shipment === "PACKED" || order === "PACKED") {
    return { canonicalStatus: "packed", eventKind: "order.picked", recovery: null };
  }
  if (shipment === "PICKING" || order === "PICKING" || order === "PICKED") {
    return { canonicalStatus: "picking", eventKind: "order.processing_started", recovery: null };
  }
  if (order === "OPEN" || order === "PENDING" || order === "PROCESSING") {
    return { canonicalStatus: "provider_received", eventKind: "order.processing_started", recovery: null };
  }
  return null;
}

interface PreparedCommandEntry {
  readonly requestKey: string;
  readonly fulfillmentRef: string;
  readonly referenceNum: string;
  readonly command: ExtensivCreateOrderPayload;
  readonly evidence: DispatchEvidence;
}

function deterministicEvidenceReference(digestHex: string): `evidence:${string}` {
  const hex = digestHex.slice(0, 32).padEnd(32, "0");
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `evidence:${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function boundedSet<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function safeRef(value: string | null | undefined, approve?: (v: string) => boolean): string | null {
  if (typeof value !== "string") return null;
  if (/[\p{Cc}\p{Cf}]/u.test(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[@]|[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) return null;
  return (approve ? approve(trimmed) : SAFE_REF_REGEX.test(trimmed)) ? trimmed : null;
}

function safeIsoDate(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !ISO_DATE_REGEX.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value ? value : null;
}

function safeRfc3339(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !RFC3339_OFFSET_REGEX.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function toOperationError(error: unknown, defaultMayHaveSucceeded: boolean): FulfillmentOperationError {
  if (error instanceof ExtensivTransportError) {
    return {
      code: sanitizeDiagnosticCode(error.code, "EXTENSIV_OPERATION_FAILED"),
      status: error.status,
      retryable: error.retryable,
      mayHaveSucceeded: error.mayHaveSucceeded,
      submissionAttempted: error.submissionAttempted,
      responseBodyRead: error.responseBodyRead,
    };
  }
  return {
    code: "EXTENSIV_TRANSPORT_ERROR",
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
  readonly record: ExtensivOrderRecord;
  readonly source: "provider_response" | "provider_reconciliation";
  readonly receivedAt: string;
  readonly externalRefOverride?: string;
  readonly correlationOverride?: { readonly fulfillmentRef?: string | null };
  readonly approveTrackingUrl?: ((url: string) => boolean) | undefined;
  readonly observationCodecs?: FulfillmentObservationCodecs | undefined;
}): FulfillmentReconciliationObservation {
  const externalRef = params.externalRefOverride ?? String(params.record.orderId);
  const shipmentStatus = params.record.shipmentStatus?.trim() || null;
  const mapped = mapExtensivStatus(params.record.status, shipmentStatus);

  const occurredAt =
    safeRfc3339(params.record.lastModifiedDate) ??
    safeRfc3339(params.record.creationDate) ??
    params.receivedAt;
  const createdAt = safeRfc3339(params.record.creationDate);
  const updatedAt = safeRfc3339(params.record.lastModifiedDate) ?? occurredAt;

  const canonicalSnapshot = JSON.stringify({
    orderId: params.record.orderId,
    referenceNum: params.record.referenceNum ?? null,
    status: params.record.status,
    shipmentStatus,
    updatedAt,
  });
  const digest = createHash("sha256").update(canonicalSnapshot, "utf8").digest("hex");
  const rawRef = deterministicEvidenceReference(digest);

  const orderNumber = safeRef(params.record.poNum);
  const parcelRef = safeRef(params.record.referenceNum) ?? orderNumber;
  const correlation: FulfillmentObservation["correlation"] = {
    orderRef: null,
    fulfillmentRef: safeRef(params.correlationOverride?.fulfillmentRef) ?? null,
    externalRef,
    orderNumber,
    providerFulfillmentRef: externalRef,
    parcelRef,
  };

  if (!externalRef || !mapped) {
    return {
      kind: "unmapped",
      externalRef,
      evidence: {
        eventKey: `extensiv:unmapped:${externalRef ?? "unknown"}:${digest.slice(0, 16)}`,
        correlation,
        providerStatus: { primary: safeRef(params.record.status), subStatus: safeRef(shipmentStatus) },
      },
    };
  }

  const occurrenceKey = `ex_rb_${digest.slice(0, 24)}`;
  const eventKey = `extensiv:${externalRef}:${mapped.eventKind}:${mapped.canonicalStatus}:${occurredAt}:${occurrenceKey}`;
  const factId = `ex_fact_${createHash("sha256").update(eventKey).digest("hex").slice(0, 24)}`;

  const trackingRefs: FulfillmentTrackingReference[] = [];
  if (params.record.trackingNumber) {
    const tn = safeRef(params.record.trackingNumber, params.observationCodecs?.approveReference);
    if (tn) {
      const carrierRef = params.record.carrier ? safeRef(params.record.carrier.toLowerCase()) : null;
      const serviceRef = params.record.mode ? safeRef(params.record.mode, params.observationCodecs?.approveReference) : null;
      let publicUrl: string | null = null;
      if (params.record.trackingUrl) {
        try {
          const u = new URL(params.record.trackingUrl);
          if (u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash && params.approveTrackingUrl?.(u.href)) {
            publicUrl = u.href;
          }
        } catch {
          publicUrl = null;
        }
      }
      trackingRefs.push({ trackingNumber: tn, carrierRef, serviceRef, publicUrl });
    }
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
        mapperVersion: EXTENSIV_MAPPER_VERSION,
        factId,
        providerKind: EXTENSIV_PROVIDER_REF,
        fulfillmentReference: externalRef,
        canonicalStatus: mapped.canonicalStatus,
        provenance: { source: params.source, authority: "provider_asserted" },
        occurredAt,
        receivedAt: params.receivedAt,
        rawEvent: { reference: rawRef, digestAlgorithm: "sha256", digest },
      },
      eventKind: mapped.eventKind,
      firstReceivedAt: params.receivedAt,
      trackingRefs,
      intake: { occurredAt, occurrenceKey, recovery: mapped.recovery },
    },
  };
}

export function createExtensivFulfillmentAdapter(
  options: CreateExtensivFulfillmentAdapterOptions,
): FulfillmentProviderAdapter {
  const baseCaps = projectExtensivStaticCapabilities();
  const capabilities: FulfillmentCapabilityDescriptor = {
    ...baseCaps,
    selected: options.selected === true,
    readiness:
      options.ready === true
        ? { ready: true }
        : { ready: false, refusal: { reason: "not_ready", phase: "selection", retryable: false } },
  };

  const preparedByFingerprint = new Map<string, PreparedCommandEntry>();
  const retainedOutcomes = new Map<string, FulfillmentDispatchResult>();
  let exhaustedAtPage: number | null = null;

  const dispatch: FulfillmentDispatchPort = {
    async prepare(request: FulfillmentDispatchRequest) {
      if (!request.selection.providerRef) {
        return { kind: "refused", refusal: { reason: "selection_required", phase: "selection", retryable: false } };
      }
      if (request.selection.providerRef !== EXTENSIV_PROVIDER_REF) {
        return { kind: "refused", refusal: { reason: "provider_mismatch", phase: "selection", retryable: false } };
      }
      if (request.selection.deliveryKind === "parcel-locker" || request.selection.pickupPoint !== null) {
        return { kind: "refused", refusal: { reason: "unsupported", phase: "prepare", retryable: false } };
      }

      const referenceNum = (request.parcelRef ?? request.fulfillmentRef).trim();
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
      const validAddress = Boolean(line1) && Boolean(city) && Boolean(postalCode) && /^[A-Z]{2}$/u.test(country);

      if (!referenceNum || !SAFE_REF_REGEX.test(referenceNum) || !request.requestKey.trim() || !validLines || !validAddress) {
        return { kind: "refused", refusal: { reason: "not_dispatchable", phase: "prepare", retryable: false } };
      }

      const poNum = (request.orderNumber?.trim() || request.orderRef.trim()).slice(0, 128);
      const line2 = request.recipient.line2?.trim() || undefined;
      const email = request.recipient.email?.trim() || undefined;
      const phone = request.recipient.phone?.trim() || undefined;

      const command: ExtensivCreateOrderPayload = {
        customerIdentifier: { id: options.client.customerId },
        facilityIdentifier: { id: options.client.facilityId },
        referenceNum,
        poNum,
        ...(request.selection.carrierRef || request.selection.serviceRef
          ? {
              routingInfo: {
                ...(request.selection.carrierRef ? { carrier: request.selection.carrierRef.trim() } : {}),
                ...(request.selection.serviceRef ? { mode: request.selection.serviceRef.trim() } : {}),
              },
            }
          : {}),
        shipTo: {
          name: request.recipient.name?.trim() || "Recipient",
          address1: line1,
          ...(line2 ? { address2: line2 } : {}),
          city,
          ...(state ? { state } : {}),
          zip: postalCode,
          country,
          ...(email ? { emailAddress: email } : {}),
          ...(phone ? { phoneNumber: phone } : {}),
        },
        orderItems: request.lines.map((line) => ({
          itemIdentifier: { sku: line.skuRef.trim() },
          qty: line.quantity,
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
        providerRef: EXTENSIV_PROVIDER_REF,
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
        { requestKey: request.requestKey, fulfillmentRef: request.fulfillmentRef, referenceNum, command, evidence },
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
        if (!created) {
          const malformed: FulfillmentDispatchResult = {
            kind: "unknown",
            effectMayHaveSucceeded: true,
            refusal: { reason: "io_failure", phase: "dispatch", retryable: true },
            error: {
              code: "EXTENSIV_MALFORMED_RESPONSE",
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
        const externalRef = String(created.orderId);
        const receiptKey = `extensiv:receipt:${externalRef}`;
        const accepted: FulfillmentDispatchResult = {
          kind: "accepted",
          externalRef,
          evidence: cloneResult(prepared.evidence),
          providerAttemptKey: `extensiv:attempt:${evidence.commandFingerprint.slice(0, 24)}`,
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

  const observation: FulfillmentObservationPort = {
    async verifyAndNormalize() {
      return {
        kind: "refused",
        refusal: { reason: "unsupported", phase: "verify", retryable: false },
      };
    },
  };

  const readback: FulfillmentReadbackPort = {
    async read(input): Promise<FulfillmentReadbackResult> {
      if (input.providerRef !== EXTENSIV_PROVIDER_REF) {
        return { kind: "unknown", refusal: { reason: "provider_mismatch", phase: "readback", retryable: false } };
      }
      if (input.externalRef === null || !input.externalRef.trim()) {
        return { kind: "unsupported", refusal: { reason: "unsupported", phase: "readback", retryable: false } };
      }
      let safeOrderId: string;
      try {
        safeOrderId = assertSafeExtensivOrderId(input.externalRef);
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

      let orders: readonly ExtensivOrderRecord[];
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
