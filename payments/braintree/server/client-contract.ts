import {
  createHardenedFetch,
  HardenedFetchError,
  sanitizeDiagnosticCode,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened GraphQL HTTP client
 * for Braintree GraphQL API (`Braintree-Version: 2024-08-01`).
 * Zero vendor SDK, zero ambient environment reads, zero ambient fetch,
 * strict HTTPS origin pinning, Basic Auth, redirect: "error".
 */

export type BraintreeFetchLike = typeof fetch;

export type BraintreeMode = "live" | "test";

export const BRAINTREE_API_VERSION = "2024-08-01" as const;

export const BRAINTREE_API_ORIGINS: Readonly<Record<BraintreeMode, string>> = Object.freeze({
  live: "https://payments.braintree-api.com",
  test: "https://payments.sandbox.braintree-api.com",
});

export interface BraintreeMoney {
  value: string;
  currencyCode: string;
}

export type BraintreeTransactionStatus =
  | "AUTHORIZED"
  | "AUTHORIZING"
  | "AUTHORIZATION_EXPIRED"
  | "FAILED"
  | "GATEWAY_REJECTED"
  | "PROCESSOR_DECLINED"
  | "SETTLED"
  | "SETTLEMENT_DECLINED"
  | "SETTLEMENT_PENDING"
  | "SETTLING"
  | "SUBMITTED_FOR_SETTLEMENT"
  | "VOIDED";

export interface BraintreeRefundNode {
  id: string;
  status: string;
  amount: BraintreeMoney;
}

export interface BraintreeDisputeNode {
  id: string;
  status: string;
  amountDisputed: BraintreeMoney;
}

export interface BraintreeTransactionResource {
  id: string;
  status: BraintreeTransactionStatus;
  amount: BraintreeMoney;
  orderId?: string | null;
  customFields?: readonly { name: string; value: string }[] | null;
  customer?: { id: string } | null;
  paymentMethod?: {
    id: string;
    details?: { __typename?: string } | null;
  } | null;
  processorResponseCode?: string | null;
  processorResponseText?: string | null;
  gatewayRejectionReason?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  refunds?: readonly BraintreeRefundNode[] | null;
  disputes?: readonly BraintreeDisputeNode[] | null;
}

export interface BraintreeChargePaymentMethodRequest {
  paymentMethodId: string;
  amount: string;
  merchantAccountId?: string;
  orderId?: string;
  recurring?: boolean;
  customFields?: readonly { name: string; value: string }[];
  customerId?: string;
}

export interface BraintreeChargeUsBankAccountRequest {
  paymentMethodId: string;
  amount: string;
  merchantAccountId?: string;
  orderId?: string;
  customFields?: readonly { name: string; value: string }[];
  customerId?: string;
}

export interface BraintreeRefundTransactionRequest {
  transactionId: string;
  amount: string;
  idempotencyKey: string;
  reason?: string;
}

export interface BraintreeCaptureTransactionRequest {
  transactionId: string;
  amount: string;
  idempotencyKey: string;
  finalCapture?: boolean;
}

export interface BraintreeCreateClientTokenRequest {
  merchantAccountId?: string;
  customerId?: string;
}

export interface BraintreeClientTokenResource {
  clientToken: string;
}

export interface BraintreeRequestOptions {
  signal?: AbortSignal;
}

/** Narrow structural client contract consumed by createBraintreePaymentAdapter. */
export interface BraintreeClient {
  chargePaymentMethod(
    request: BraintreeChargePaymentMethodRequest,
    options?: BraintreeRequestOptions,
  ): Promise<BraintreeTransactionResource>;
  chargeUsBankAccount(
    request: BraintreeChargeUsBankAccountRequest,
    options?: BraintreeRequestOptions,
  ): Promise<BraintreeTransactionResource>;
  createClientToken(
    request: BraintreeCreateClientTokenRequest,
    options?: BraintreeRequestOptions,
  ): Promise<BraintreeClientTokenResource>;
  getTransaction(
    transactionId: string,
    options?: BraintreeRequestOptions,
  ): Promise<BraintreeTransactionResource | null>;
  reverseTransaction(
    transactionId: string,
    options?: BraintreeRequestOptions,
  ): Promise<BraintreeTransactionResource>;
  refundTransaction(
    request: BraintreeRefundTransactionRequest,
    options?: BraintreeRequestOptions,
  ): Promise<BraintreeRefundNode>;
  captureTransaction(
    request: BraintreeCaptureTransactionRequest,
    options?: BraintreeRequestOptions,
  ): Promise<BraintreeTransactionResource>;
}

export interface BraintreeCredentials {
  publicKey: string;
  privateKey: string;
}

export interface BraintreeHttpClientConfig {
  mode: BraintreeMode;
  /** Static credentials or per-call resolver. */
  credentials: BraintreeCredentials | (() => BraintreeCredentials);
  /** Explicitly injected fetch implementation (never ambient global fetch). */
  fetchImpl: BraintreeFetchLike;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

const SAFE_BRAINTREE_ID = /^[A-Za-z0-9_=+-]{1,192}$/u;
const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/u;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 262_144;
const MIN_CREDENTIAL_LENGTH = 6;

const SUPPORTED_ISO_CURRENCIES: ReadonlySet<string> = new Set(
  Intl.supportedValuesOf("currency"),
);
const CURRENCY_EXPONENT_CACHE = new Map<string, number>();

function hasWhitespaceOrControlChar(value: string): boolean {
  if (/\s/u.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function toSafeBraintreeDiagnosticCode(raw: string, fallback: string): string {
  return sanitizeDiagnosticCode(raw, fallback);
}

/**
 * Redacted transport error carrying only allowlisted diagnostic codes.
 * Raw HTTP bodies, headers, and credentials never enter Error.message.
 */
export class BraintreeTransportError extends Error {
  readonly diagnosticCode: string;
  readonly httpStatus: number | null;
  readonly phase: "before-dispatch" | "unknown";

  constructor(input: {
    diagnosticCode: string;
    httpStatus: number | null;
    phase: "before-dispatch" | "unknown";
  }) {
    const safeCode = toSafeBraintreeDiagnosticCode(input.diagnosticCode, "BRAINTREE_TRANSPORT_ERROR");
    super(`Braintree transport error: ${safeCode}`);
    this.name = "BraintreeTransportError";
    this.diagnosticCode = safeCode;
    this.httpStatus = input.httpStatus;
    this.phase = input.phase;
  }
}

export function assertSafeBraintreeId(id: string, label = "TRANSACTION_ID"): string {
  if (typeof id !== "string" || !SAFE_BRAINTREE_ID.test(id)) {
    throw new BraintreeTransportError({
      diagnosticCode: `BRAINTREE_INVALID_${label}`,
      httpStatus: null,
      phase: "before-dispatch",
    });
  }
  return id;
}

export function assertValidBraintreeCredentials(creds: unknown): BraintreeCredentials {
  if (!creds || typeof creds !== "object" || Array.isArray(creds)) {
    throw new BraintreeTransportError({
      diagnosticCode: "BRAINTREE_CREDENTIALS_MISSING",
      httpStatus: null,
      phase: "before-dispatch",
    });
  }
  const { publicKey, privateKey } = creds as Record<string, unknown>;
  if (
    typeof publicKey !== "string"
    || typeof privateKey !== "string"
    || publicKey.length < MIN_CREDENTIAL_LENGTH
    || privateKey.length < MIN_CREDENTIAL_LENGTH
    || publicKey.includes(":")
    || hasWhitespaceOrControlChar(publicKey)
    || hasWhitespaceOrControlChar(privateKey)
  ) {
    throw new BraintreeTransportError({
      diagnosticCode: "BRAINTREE_CREDENTIALS_MISSING",
      httpStatus: null,
      phase: "before-dispatch",
    });
  }
  return { publicKey, privateKey };
}

/** Resolves ISO-4217 minor-unit exponent from Intl without hardcoded currency tables. */
export function resolveBraintreeCurrencyExponent(currency: string): number | null {
  if (typeof currency !== "string" || !CURRENCY_CODE_PATTERN.test(currency)) {
    return null;
  }
  if (!SUPPORTED_ISO_CURRENCIES.has(currency)) {
    return null;
  }
  const cached = CURRENCY_EXPONENT_CACHE.get(currency);
  if (cached !== undefined) {
    return cached;
  }
  const options = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
  }).resolvedOptions();
  const digits = options.maximumFractionDigits;
  if (typeof digits !== "number" || !Number.isInteger(digits) || digits < 0 || digits > 6) {
    return null;
  }
  CURRENCY_EXPONENT_CACHE.set(currency, digits);
  return digits;
}

/** Exact integer minor units -> Braintree decimal string (zero float math). */
export function minorToBraintreeAmount(amountMinor: number, currency: string): string {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) {
    throw new Error("Invalid minor unit amount");
  }
  const exponent = resolveBraintreeCurrencyExponent(currency);
  if (exponent === null) {
    throw new Error("Invalid ISO-4217 currency code");
  }
  if (exponent === 0) {
    return String(amountMinor);
  }
  const factor = 10n ** BigInt(exponent);
  const minor = BigInt(amountMinor);
  const whole = minor / factor;
  const remainder = (minor % factor).toString().padStart(exponent, "0");
  return `${whole}.${remainder}`;
}

/** Strict Braintree decimal string -> safe integer minor units (zero float math). */
export function braintreeAmountToMinor(value: unknown, currency: string): number | null {
  if (typeof value !== "string") {
    return null;
  }
  const exponent = resolveBraintreeCurrencyExponent(currency);
  if (exponent === null) {
    return null;
  }
  const pattern =
    exponent === 0
      ? /^(?:0|[1-9][0-9]*)$/u
      : new RegExp(`^(?:0|[1-9][0-9]*)\\.[0-9]{${exponent}}$`, "u");
  if (!pattern.test(value)) {
    return null;
  }
  const digits = exponent === 0 ? value : value.replace(".", "");
  const minor = BigInt(digits);
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return Number(minor);
}

const CHARGE_PAYMENT_METHOD_MUTATION = `
mutation ChargePaymentMethod($input: ChargePaymentMethodInput!) {
  chargePaymentMethod(input: $input) {
    transaction {
      id
      status
      amount { value currencyCode }
      orderId
      customFields { name value }
      customer { id }
      paymentMethod { id details { __typename } }
      createdAt
      updatedAt
    }
  }
}`;

const CREATE_CLIENT_TOKEN_MUTATION = `
mutation CreateClientToken($input: CreateClientTokenInput) {
  createClientToken(input: $input) {
    clientToken
  }
}`;

const GET_TRANSACTION_QUERY = `
query GetTransaction($id: ID!) {
  node(id: $id) {
    ... on Transaction {
      id
      status
      amount { value currencyCode }
      orderId
      customFields { name value }
      customer { id }
      paymentMethod { id details { __typename } }
      createdAt
      updatedAt
      refunds { id status amount { value currencyCode } }
      disputes { id status amountDisputed { value currencyCode } }
    }
  }
}`;

const REVERSE_TRANSACTION_MUTATION = `
mutation ReverseTransaction($input: ReverseTransactionInput!) {
  reverseTransaction(input: $input) {
    reversal {
      ... on Transaction {
        id
        status
        amount { value currencyCode }
        updatedAt
      }
    }
  }
}`;

const CHARGE_US_BANK_ACCOUNT_MUTATION = `
mutation ChargeUsBankAccount($input: ChargeUsBankAccountInput!) {
  chargeUsBankAccount(input: $input) {
    transaction {
      id
      status
      amount { value currencyCode }
      orderId
      customFields { name value }
      customer { id }
      paymentMethod { id details { __typename } }
      createdAt
      updatedAt
    }
  }
}`;

const REFUND_TRANSACTION_MUTATION = `
mutation RefundTransaction($input: RefundTransactionInput!) {
  refundTransaction(input: $input) {
    refund {
      id
      status
      amount { value currencyCode }
    }
  }
}`;

const CAPTURE_TRANSACTION_MUTATION = `
mutation CaptureTransaction($input: CaptureTransactionInput!) {
  captureTransaction(input: $input) {
    transaction {
      id
      status
      amount { value currencyCode }
      orderId
      createdAt
      updatedAt
    }
  }
}`;

function mapHardenedError(error: unknown): BraintreeTransportError {
  if (error instanceof BraintreeTransportError) {
    return error;
  }
  if (error instanceof HardenedFetchError) {
    const status = error.status ?? null;
    if (error.kind === "timeout") {
      return new BraintreeTransportError({
        diagnosticCode: "BRAINTREE_REQUEST_TIMEOUT",
        httpStatus: status,
        phase: "unknown",
      });
    }
    if (error.kind === "body_too_large") {
      return new BraintreeTransportError({
        diagnosticCode: "BRAINTREE_RESPONSE_TOO_LARGE",
        httpStatus: status,
        phase: "unknown",
      });
    }
    if (error.kind === "origin_rejected") {
      return new BraintreeTransportError({
        diagnosticCode: "BRAINTREE_ORIGIN_REJECTED",
        httpStatus: null,
        phase: "before-dispatch",
      });
    }
    if (error.kind === "malformed_json") {
      return new BraintreeTransportError({
        diagnosticCode: "BRAINTREE_MALFORMED_RESPONSE",
        httpStatus: status,
        phase: "unknown",
      });
    }
    if (error.kind === "http_error" && status !== null) {
      const phase: "before-dispatch" | "unknown" =
        status === 401 || status === 403 ? "before-dispatch" : "unknown";
      return new BraintreeTransportError({
        diagnosticCode: `BRAINTREE_HTTP_${status}`,
        httpStatus: status,
        phase,
      });
    }
    return new BraintreeTransportError({
      diagnosticCode: "BRAINTREE_NETWORK_ERROR",
      httpStatus: status,
      phase: "unknown",
    });
  }
  return new BraintreeTransportError({
    diagnosticCode: "BRAINTREE_NETWORK_ERROR",
    httpStatus: null,
    phase: "unknown",
  });
}

/**
 * Zero-SDK hardened GraphQL HTTP client for Braintree (`Braintree-Version: 2024-08-01`).
 * Built on `@openlup/platform/adapter-kit` (`createHardenedFetch`).
 */
export function createBraintreeHttpClient(config: BraintreeHttpClientConfig): BraintreeClient {
  if (config.mode !== "live" && config.mode !== "test") {
    throw new Error("Invalid Braintree mode");
  }
  if (typeof config.fetchImpl !== "function") {
    throw new Error("Braintree HTTP client requires an explicit fetchImpl");
  }
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Invalid Braintree timeoutMs");
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new Error("Invalid Braintree maxResponseBytes");
  }

  if (typeof config.credentials !== "function") {
    assertValidBraintreeCredentials(config.credentials);
  }

  const origin = BRAINTREE_API_ORIGINS[config.mode];
  const hardened = createHardenedFetch({
    allowedOrigins: [origin],
    fetchImpl: config.fetchImpl,
    timeoutMs,
    maxResponseBytes,
    defaultHeaders: {
      "braintree-version": BRAINTREE_API_VERSION,
      accept: "application/json",
    },
  });

  const readAuthHeader = (): string => {
    const raw = typeof config.credentials === "function" ? config.credentials() : config.credentials;
    const { publicKey, privateKey } = assertValidBraintreeCredentials(raw);
    return `Basic ${Buffer.from(`${publicKey}:${privateKey}`, "utf8").toString("base64")}`;
  };

  async function executeGraphql<TData>(input: {
    query: string;
    variables?: Record<string, unknown>;
    signal?: AbortSignal | undefined;
  }): Promise<TData> {
    const authorization = readAuthHeader();
    try {
      const res = await hardened.fetchJson<{
        data?: TData;
        errors?: readonly { message?: string; extensions?: { errorClass?: string } }[];
      }>(`${origin}/graphql`, {
        method: "POST",
        headers: {
          authorization,
          "braintree-version": BRAINTREE_API_VERSION,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          query: input.query,
          ...(input.variables ? { variables: input.variables } : {}),
        }),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });

      if (!res.data || typeof res.data !== "object" || Array.isArray(res.data)) {
        throw new BraintreeTransportError({
          diagnosticCode: "BRAINTREE_MALFORMED_RESPONSE",
          httpStatus: res.status,
          phase: "unknown",
        });
      }

      if (Array.isArray(res.data.errors) && res.data.errors.length > 0) {
        const errorClass = res.data.errors[0]?.extensions?.errorClass ?? "GRAPHQL_ERROR";
        const isAuthOrValidation =
          errorClass === "AUTHENTICATION" || errorClass === "AUTHORIZATION" || errorClass === "VALIDATION";
        throw new BraintreeTransportError({
          diagnosticCode: `BRAINTREE_${toSafeBraintreeDiagnosticCode(errorClass, "GRAPHQL_ERROR")}`,
          httpStatus: res.status,
          phase: isAuthOrValidation ? "before-dispatch" : "unknown",
        });
      }

      if (!res.data.data || typeof res.data.data !== "object") {
        throw new BraintreeTransportError({
          diagnosticCode: "BRAINTREE_MALFORMED_RESPONSE",
          httpStatus: res.status,
          phase: "unknown",
        });
      }
      return res.data.data;
    } catch (error) {
      throw mapHardenedError(error);
    }
  }

  return {
    async chargePaymentMethod(request, options) {
      const data = await executeGraphql<{
        chargePaymentMethod?: { transaction?: BraintreeTransactionResource };
      }>({
        query: CHARGE_PAYMENT_METHOD_MUTATION,
        variables: {
          input: {
            paymentMethodId: request.paymentMethodId,
            transaction: {
              amount: request.amount,
              ...(request.merchantAccountId ? { merchantAccountId: request.merchantAccountId } : {}),
              ...(request.orderId ? { orderId: request.orderId } : {}),
              ...(request.recurring ? { recurring: true } : {}),
              ...(request.customerId ? { customerId: request.customerId } : {}),
              ...(request.customFields && request.customFields.length > 0
                ? { customFields: request.customFields }
                : {}),
            },
          },
        },
        signal: options?.signal,
      });
      const tx = data.chargePaymentMethod?.transaction;
      if (!tx || typeof tx.id !== "string") {
        throw new BraintreeTransportError({
          diagnosticCode: "BRAINTREE_MALFORMED_RESPONSE",
          httpStatus: 200,
          phase: "unknown",
        });
      }
      return tx;
    },

    async chargeUsBankAccount(request, options) {
      const data = await executeGraphql<{
        chargeUsBankAccount?: { transaction?: BraintreeTransactionResource };
      }>({
        query: CHARGE_US_BANK_ACCOUNT_MUTATION,
        variables: {
          input: {
            paymentMethodId: request.paymentMethodId,
            transaction: {
              amount: request.amount,
              ...(request.merchantAccountId ? { merchantAccountId: request.merchantAccountId } : {}),
              ...(request.orderId ? { orderId: request.orderId } : {}),
              ...(request.customerId ? { customerId: request.customerId } : {}),
              ...(request.customFields && request.customFields.length > 0
                ? { customFields: request.customFields }
                : {}),
            },
          },
        },
        signal: options?.signal,
      });
      const tx = data.chargeUsBankAccount?.transaction;
      if (!tx || typeof tx.id !== "string") {
        throw new BraintreeTransportError({
          diagnosticCode: "BRAINTREE_MALFORMED_RESPONSE",
          httpStatus: 200,
          phase: "unknown",
        });
      }
      return tx;
    },

    async createClientToken(request, options) {
      const data = await executeGraphql<{
        createClientToken?: { clientToken?: string };
      }>({
        query: CREATE_CLIENT_TOKEN_MUTATION,
        variables: {
          input: {
            clientToken: {
              ...(request.merchantAccountId ? { merchantAccountId: request.merchantAccountId } : {}),
              ...(request.customerId ? { customerId: request.customerId } : {}),
            },
          },
        },
        signal: options?.signal,
      });
      const token = data.createClientToken?.clientToken;
      if (typeof token !== "string" || token.length === 0) {
        throw new BraintreeTransportError({
          diagnosticCode: "BRAINTREE_MALFORMED_RESPONSE",
          httpStatus: 200,
          phase: "unknown",
        });
      }
      return { clientToken: token };
    },

    async getTransaction(transactionId, options) {
      const safeId = assertSafeBraintreeId(transactionId);
      const data = await executeGraphql<{
        node?: BraintreeTransactionResource | null;
      }>({
        query: GET_TRANSACTION_QUERY,
        variables: { id: safeId },
        signal: options?.signal,
      });
      if (data.node === null || data.node === undefined) {
        return null;
      }
      if (typeof data.node.id !== "string") {
        throw new BraintreeTransportError({
          diagnosticCode: "BRAINTREE_MALFORMED_RESPONSE",
          httpStatus: 200,
          phase: "unknown",
        });
      }
      return data.node;
    },

    async reverseTransaction(transactionId, options) {
      const safeId = assertSafeBraintreeId(transactionId);
      const data = await executeGraphql<{
        reverseTransaction?: { reversal?: BraintreeTransactionResource };
      }>({
        query: REVERSE_TRANSACTION_MUTATION,
        variables: {
          input: { transactionId: safeId },
        },
        signal: options?.signal,
      });
      const reversal = data.reverseTransaction?.reversal;
      if (!reversal || typeof reversal.id !== "string") {
        throw new BraintreeTransportError({
          diagnosticCode: "BRAINTREE_MALFORMED_RESPONSE",
          httpStatus: 200,
          phase: "unknown",
        });
      }
      return reversal;
    },

    async refundTransaction(request, options) {
      const safeId = assertSafeBraintreeId(request.transactionId);
      const data = await executeGraphql<{
        refundTransaction?: { refund?: BraintreeRefundNode };
      }>({
        query: REFUND_TRANSACTION_MUTATION,
        variables: {
          input: {
            clientMutationId: request.idempotencyKey,
            transactionId: safeId,
            refund: {
              amount: request.amount,
              ...(request.reason ? { orderId: request.reason.slice(0, 255) } : {}),
            },
          },
        },
        signal: options?.signal,
      });
      const refund = data.refundTransaction?.refund;
      if (!refund || typeof refund.id !== "string") {
        throw new BraintreeTransportError({
          diagnosticCode: "BRAINTREE_MALFORMED_RESPONSE",
          httpStatus: 200,
          phase: "unknown",
        });
      }
      return refund;
    },

    async captureTransaction(request, options) {
      const safeId = assertSafeBraintreeId(request.transactionId);
      const data = await executeGraphql<{
        captureTransaction?: { transaction?: BraintreeTransactionResource };
      }>({
        query: CAPTURE_TRANSACTION_MUTATION,
        variables: {
          input: {
            clientMutationId: request.idempotencyKey,
            transactionId: safeId,
            transaction: {
              amount: request.amount,
            },
          },
        },
        signal: options?.signal,
      });
      const tx = data.captureTransaction?.transaction;
      if (!tx || typeof tx.id !== "string") {
        throw new BraintreeTransportError({
          diagnosticCode: "BRAINTREE_MALFORMED_RESPONSE",
          httpStatus: 200,
          phase: "unknown",
        });
      }
      return tx;
    },
  };
}
