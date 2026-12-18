/**
 * Connector primitives — the contract a concrete first-party integration
 * (Google Calendar, HubSpot, Stripe, ...) implements. Lower level than the
 * hub-side `IntegrationProvider` interface from `../index.ts`: a single
 * `IntegrationProvider` typically wraps several connectors (e.g., a
 * "first-party" provider that lists all your shipped connectors as a
 * single catalog).
 *
 * Layering:
 *
 *   IntegrationHub                                — vendor-neutral facade (../index.ts)
 *     ↓
 *   IntegrationProvider                           — one per gateway or first-party provider
 *     ↓
 *   ConnectorAdapter (this file)                  — one per integration (Google Calendar, ...)
 *     ↓
 *   upstream HTTP API                             — vendor SDK / fetch / OAuth
 *
 * Three load-bearing decisions encoded here:
 *
 * 1. Capabilities are typed (`read` vs `mutation`). Every mutation MUST
 *    declare a CAS strategy. Conflict resolution is the SDK's job, not the
 *    connector's. `validateConnectorManifest()` rejects unsafe manifests
 *    before a connector is registered.
 *
 * 2. ConsistencyModel pins what the rest of the system can assume:
 *      authoritative → the source IS the truth (Calendar, payments)
 *      cache         → we mirror with TTL and may serve stale (price list)
 *      advisory      → informational only (FAQ doc)
 *    Agent planners can (and should) refuse to promise outcomes based on
 *    `cache`/`advisory` data without a live `authoritative` confirmation.
 *
 * 3. Capabilities surface to the calling agent's tool registry by
 *    transformation, not by hand-wiring. Adding a connector automatically
 *    expands the agent's toolbelt for that specific user without touching
 *    the prompt or runner.
 */

/** Minimal JSON-schema shape used for capability arg validation. We
 *  intentionally don't pull `@types/json-schema` — most consumers already
 *  declare parameters as `Record<string, unknown>` and the
 *  shape is whatever the LLM SDK's structured-output expects. Keep the
 *  contract loose at the boundary; tighten via runtime zod where needed. */
export type CapabilityParameterSchema = Record<string, unknown>

/** What the rest of the system is allowed to assume about freshness. */
export type ConsistencyModel = 'authoritative' | 'cache' | 'advisory'

import type { IntegrationInputPreview } from '../core-types.js'
import type { RestConnectorSpec } from './adapters/declarative-rest.js'
export type { IntegrationInputPreview }

/** Compare-and-swap strategy a mutation uses to detect conflicts. */
export type CASStrategy =
  /** Upstream returns an etag/sequence on read, accepts If-Match on write
   *  (Google Calendar, GitHub, GDocs revision_id). The connector returns
   *  412 / Precondition Failed on conflict; the SDK maps to ResourceContention. */
  | 'etag-if-match'
  /** Upstream guarantees exactly-once-per-key (Stripe, idempotent webhooks).
   *  The SDK passes the idempotency key through; no etag check. */
  | 'native-idempotency'
  /** No upstream concurrency control. Connector MUST do read-then-write
   *  and verify nothing changed in-between (best-effort). Suitable only
   *  for low-contention single-user resources; rejected for any
   *  consistencyModel='authoritative' write that may race. */
  | 'optimistic-read-verify'
  /** Source is not contended (e.g. logging, telemetry). Mutations are
   *  fire-and-forget. Marks the capability as not eligible for
   *  authoritative writes. */
  | 'none'

export interface CapabilityRead {
  name: string
  class: 'read'
  description: string
  /** JSON-schema for the tool args the agent passes when invoking. */
  parameters: CapabilityParameterSchema
  /** Override the connector default when this action has a different consistency guarantee. */
  consistencyModel?: ConsistencyModel
  /** Optional: declare which scopes (per the connector manifest) this
   *  capability requires. The capability is hidden from the agent's
   *  tool registry if the user's grant didn't include them. */
  requiredScopes?: string[]
  /** How input previews (approval, audit, sandbox, errors) project this
   *  capability's args; defaults to heuristic redaction. */
  inputPreview?: IntegrationInputPreview
}

export interface CapabilityMutation {
  name: string
  class: 'mutation'
  description: string
  parameters: CapabilityParameterSchema
  /** Override the connector default when this action has a different consistency guarantee. */
  consistencyModel?: ConsistencyModel
  /** Mandatory: how does the connector guarantee at-most-once + conflict-detect? */
  cas: CASStrategy
  /** True for capabilities that affect resources outside the calling user
   *  (e.g. booking against a shared calendar, charging a card). The agent's
   *  planner treats these specially: requires explicit caller confirmation
   *  before the call. */
  externalEffect: boolean
  requiredScopes?: string[]
  /** How input previews (approval, audit, sandbox, errors) project this
   *  capability's args; defaults to heuristic redaction. */
  inputPreview?: IntegrationInputPreview
}

export type Capability = CapabilityRead | CapabilityMutation

/** A connected, authenticated, ready-to-call data source for a project.
 *  Persistence shape mirrors the product's connection/source row but normalized — the
 *  encrypted credentials envelope is decrypted at hand-out time and held
 *  in memory only for the duration of the call. */
export interface ResolvedDataSource {
  id: string
  projectId: string
  publishedAgentId: string | null
  kind: string
  label: string
  consistencyModel: ConsistencyModel
  scopes: string[]
  metadata: Record<string, unknown>
  /** Unwrapped credentials handed to the connector at call-time. Never
   *  persisted in this shape; never logged. */
  credentials: ConnectorCredentials
  status: 'active' | 'revoked' | 'error'
}

/** Discriminated union of credential shapes. Connectors that need new
 *  shapes extend this union — `kind` is sealed via the tagged pattern so
 *  TypeScript catches an exhaustiveness gap at compile time. */
export type ConnectorCredentials =
  | { kind: 'oauth2'; accessToken: string; refreshToken?: string; expiresAt?: number }
  | { kind: 'api-key'; apiKey: string }
  | { kind: 'custom'; values: Record<string, unknown> }
  | { kind: 'hmac'; secret: string }
  | { kind: 'none' }

/** Result of a read capability invocation. */
export interface CapabilityReadResult {
  /** Free-form payload — the connector's data shape. The agent receives
   *  this as the tool result; planners consume it via JSON-shape contract
   *  declared in the capability's `parameters` (output schema). */
  data: unknown
  /** Optional etag/sequence the caller can reuse for a subsequent CAS
   *  mutation. */
  etag?: string
  /** When this read happened (UTC ms since epoch). */
  fetchedAt: number
}

/** Result of a mutation capability invocation. Either committed (with the
 *  resulting etag/sequence so the caller can chain mutations), or
 *  contended (the upstream rejected with a state mismatch — the agent
 *  should re-read and retry, or surface alternatives to the caller). */
export type CapabilityMutationResult =
  | {
      status: 'committed'
      data: unknown
      etagAfter?: string
      committedAt: number
      /** True iff this commit was returned from the idempotency store
       *  rather than executed against upstream. The caller can use this
       *  to suppress confirmation messages on retry. */
      idempotentReplay: boolean
    }
  | {
      status: 'conflict'
      /** Best-effort alternative options the upstream surfaced (e.g.,
       *  next-available calendar slots after a booking conflict). */
      alternatives: unknown[]
      /** The current authoritative state, if the connector could re-read
       *  cheaply. */
      currentState?: unknown
      message: string
    }
  | {
      status: 'rate-limited'
      /** Wall-clock ms the caller should wait before retrying. The SDK
       *  computes this from the bucket's refill schedule so the agent
       *  doesn't have to guess. */
      retryAfterMs: number
      message: string
    }

/** Inputs the SDK passes into the connector's executeRead / executeMutation. */
export interface ConnectorInvocation {
  source: ResolvedDataSource
  capabilityName: string
  args: Record<string, unknown>
  /** Idempotency key the caller (or the SDK's defaulting policy) supplied.
   *  Always present at the connector boundary — the SDK manufactures one
   *  if the agent didn't pass one. */
  idempotencyKey: string
  /** Optional caller-supplied etag the connector should send as If-Match. */
  expectedEtag?: string
  /** Product/session id (if any) for forensic logging. */
  callSessionId?: string
  /** Fired by the adapter when it rotates the credentials mid-call (e.g. an
   *  OAuth access token refreshed on expiry). The host re-encrypts +
   *  persists the rotated envelope so the next expiry does not force a
   *  reconnect. Adapters MUST invoke this with the FULL rotated envelope,
   *  not a partial — the previous refresh token is preserved by the caller's
   *  refresh logic, not inferred here. */
  onCredentialsRotated?: (
    credentials: ConnectorCredentials,
  ) => Promise<void> | void
}

/** A single inbound event extracted from a push payload. The webhook
 *  receiver persists one `InboundEvent` row per entry the connector returns. */
export interface InboundEvent {
  eventType: string
  providerEventId?: string
  payload: Record<string, unknown>
}

/** Adapter response from an inbound-webhook dispatch. The receiver persists
 *  every `events[]` entry, then either honors the connector's `response`
 *  override (Slack `url_verification` echo, provider-specific 2xx body) or
 *  defaults to `{status: 200, body: {received: true, count: events.length}}`. */
export interface EventHandlerResult {
  events: InboundEvent[]
  /** Optional: how to respond to the provider. Stripe wants 200 within
   *  30s; Slack wants the challenge param echoed. */
  response?: { status: number; body: unknown; headers?: Record<string, string> }
}

/**
 * Connector adapter — one per integration kind. Stateless. The SDK holds
 * the persistence + crypto + mutation-guard concerns; the adapter only
 * knows how to talk to its upstream.
 */
export interface ConnectorAdapter {
  /** Manifest entry the registry uses to render UI + validate args. */
  manifest: ConnectorManifest
  /** Declarative REST spec the adapter was generated from; present when built by declarativeRestConnector. */
  rest?: RestConnectorSpec
  /** Strict normalization of caller-supplied connection metadata; null rejects it. */
  validateConnectionMetadata?(metadata: Record<string, unknown>): Record<string, unknown> | null
  /**
   * True when this adapter only receives provider events and must not appear
   * in public connector or action discovery. Hosts can still register it
   * explicitly for their inbound route, which preserves its stable kind id.
   */
  inboundOnly?: boolean
  /** Catalog declaration whose factory has no deployment configuration. Never execute it. */
  catalogOnly?: boolean
  /** Read invocation. Required when manifest.capabilities contains reads.
   *  Should return whatever shape the capability declared
   *  in its parameters output schema. */
  executeRead?(inv: ConnectorInvocation): Promise<CapabilityReadResult>
  /** Mutation invocation. Required when manifest.capabilities contains mutations.
   *  Throws ResourceContention on a CAS miss; throws
   *  any other Error for upstream failures. The MutationGuard wraps this
   *  with idempotency-key short-circuit + audit logging — adapters do
   *  NOT manage their own dedup. */
  executeMutation?(inv: ConnectorInvocation): Promise<CapabilityMutationResult>
  /** Inbound webhook signature verifier. Called BEFORE handleInboundEvent.
   *  MUST use constant-time comparison (`crypto.timingSafeEqual`) for any
   *  HMAC check. The receiver returns 401 on `valid=false` without invoking
   *  handleInboundEvent. Optional: connectors that don't accept push events
   *  omit this method and the receiver returns 405 for the kind. */
  verifySignature?(input: {
    rawBody: string
    headers: Record<string, string | string[] | undefined>
    source: ResolvedDataSource
  }): { valid: boolean; reason?: string }
  /** Inbound webhook dispatch. Called AFTER verifySignature passes. The
   *  adapter parses the provider payload and emits zero-or-more
   *  `InboundEvent` rows; the receiver persists them as one row each (modulo
   *  the (dataSourceId, providerEventId) dedup unique). The optional
   *  `response` overrides the receiver's default 200 (Slack `url_verification`
   *  needs to echo the challenge in the body to pass Slack's app-config check). */
  handleInboundEvent?(input: {
    source: ResolvedDataSource
    rawBody: string
    headers: Record<string, string | string[] | undefined>
  }): Promise<EventHandlerResult>
  /** OAuth callback handler — exchanges the auth code for tokens, returns
   *  the credentials envelope + scopes + metadata. Only present for
   *  oauth2-style adapters. */
  exchangeOAuth?(input: {
    code: string
    state: string
    /** Required unless this connector declares PKCE as unsupported. */
    codeVerifier?: string
    redirectUri: string
    signal?: AbortSignal
  }): Promise<{
    credentials: ConnectorCredentials
    scopes: string[]
    metadata: Record<string, unknown>
  }>
  /** Refresh access token. Only required for oauth2 adapters with
   *  short-lived access tokens. */
  refreshToken?(input: ConnectorCredentials): Promise<ConnectorCredentials>
  /** Health check — invoked when the user clicks "Test connection" in the
   *  UI. Should perform the cheapest possible read that proves the grant
   *  is still valid. Returns `{ok: false, reason}` for a failure it can
   *  only describe, and throws a typed provider error
   *  (`CredentialsExpired`, `ProviderConfigError`, `ProviderRateLimited`,
   *  `ProviderRequestError`) when the provider named why, so the host
   *  classifies it by type, not by its message. */
  test(
    source: ResolvedDataSource,
    /** Optional persistence sink for credentials rotated by the health check. */
    onCredentialsRotated?: (
      credentials: ConnectorCredentials,
    ) => Promise<void> | void,
  ): Promise<{ ok: true } | { ok: false; reason: string }>
}

/** Static manifest a connector module exports. Drives the UI catalog,
 *  scope display, capability discovery for the agent's tool registry. */
export interface ConnectorManifest {
  /** Stable kind id used as the foreign key in DataSource.kind. */
  kind: string
  /** Human label shown in the UI catalog. */
  displayName: string
  /** One-paragraph description shown next to the connect button. */
  description: string
  /** Auth shape this connector requires. */
  auth: AuthSpec
  /** Capability catalog — the agent's tool registry derives ToolDefinition
   *  entries from this list at request time. */
  capabilities: Capability[]
  /** ConsistencyModel default for this kind — overridable per capability and
   *  per DataSource when an action or instance has a different guarantee. */
  defaultConsistencyModel: ConsistencyModel
  /** Connector category for UI grouping. */
  category:
    | 'calendar'
    | 'spreadsheet'
    | 'crm'
    | 'doc'
    | 'webhook'
    | 'storage'
    | 'comms'
    | 'commerce'
    | 'database'
    | 'sales-intelligence'
    | 'market-intelligence'
    | 'hr'
    | 'other'
  /** Optional icon URL or named icon. */
  icon?: string
  /** Optional per-kind rate-limit budget. The SDK enforces it inside
   *  `executeGuardedMutation` and the read path of `/invoke`. Omit to
   *  leave the connector unrestricted. */
  rateLimit?: RateLimitSpec
}

/** Token-bucket budget the SDK enforces against the connector's upstream.
 *  We meter on OUR side rather than letting the upstream reject so a
 *  chatty agent can't burn quota that's shared across customers (almost
 *  every OAuth client is). */
export interface RateLimitSpec {
  /** Max requests per window. */
  requests: number
  /** Window in ms. */
  windowMs: number
  /** Whether to apply across all DataSources sharing the same OAuth
   *  client (true; default), or per-DataSource (false). The former
   *  matches how upstreams meter (per-app), so almost always pick true. */
  scope?: 'oauth-client' | 'data-source'
}

/** Source mapping for `OAuth2AuthSpec.tokenMetadata`. A bare string names the
 *  token-response field to capture (capture-if-present). The object form marks
 *  the field `required` so a missing/empty value fails the token exchange loud
 *  rather than silently capturing nothing. */
export type TokenMetadataSource = string | { field: string; required?: boolean }

/** How an OAuth token endpoint authenticates this client.
 *
 * Public clients use `none` and send only the client id. OAuth providers
 * otherwise default to `client_secret_post`, which sends both values in the
 * form body. `client_secret_basic` sends an HTTP Basic header instead. */
export type OAuth2TokenClientAuthMethod =
  | 'none'
  | 'client_secret_post'
  | 'client_secret_basic'

export type OAuth2UrlTemplateMetadataSpec =
  | { kind: 'dns-label'; label?: string; connectionMetadata?: { key: string; template: string } }
  | {
      /** A complete HTTPS provider base URL, substituted for a URL template
       *  placeholder such as `{accountUrl}`. */
      kind: 'base-url'
      /** Exact provider roots accepted for finite regional endpoint sets. */
      allowedBaseUrls?: readonly string[]
      /** HTTPS hostname suffixes accepted for tenant-specific provider roots. */
      allowedBaseUrlSuffixes?: readonly string[]
      /** Permit a caller-selected public HTTPS root for self-hosted providers. */
      requirePublicHttps?: boolean
    }
  | {
      /** One RFC 3986 unreserved path segment. The resolver encodes it and
       *  rejects separators, dot segments, query data, and fragments. */
      kind: 'path-segment'
    }

type OAuth2AuthSpec = {
  kind: 'oauth2'
  /** OAuth2 grant type. Defaults to `'authorization_code'` (the interactive
   *  3-legged flow). Set `'client_credentials'` for machine-to-machine
   *  providers (e.g. Paychex) that issue tokens directly from client
   *  id/secret with no user-facing authorization step — `authorizationUrl`
   *  is then omitted. */
  grantType?: 'authorization_code' | 'client_credentials'
  /** Authorization endpoint URL. Required for the `authorization_code`
   *  grant; omitted for `client_credentials` (there is no authorize step). */
  authorizationUrl?: string
  /** Token endpoint URL. */
  tokenUrl: string
  /** Scopes requested in the authorization grant. The user UI shows
   *  these so the customer knows what's being shared. */
  scopes: string[]
  /** Separator used when serializing multiple scopes into the authorization
   *  URL. OAuth defaults to spaces; Zoho requires comma-delimited scopes. */
  scopeSeparator?: ' ' | ','
  /** Provider PKCE posture. Defaults to the host flow policy when omitted. */
  pkce?: 'required' | 'supported' | 'unsupported'
  /** Query parameter that receives the OAuth client id on the authorization
   *  URL. Defaults to `client_id`; TikTok calls this value `client_key`. */
  authorizationClientIdParam?: string
  /** Whether the connector supports incremental authorization (Google
   *  does; many don't). */
  incremental?: boolean
  /** Env-var name holding the OAuth client_id. */
  clientIdEnv: string
  /** Env-var name holding the OAuth client_secret. Omit only for public
   *  clients whose tokenClientAuthMethod is `none`. */
  clientSecretEnv?: string
  /** Form parameter that receives the client id during token exchange.
   *  Defaults to `client_id`; TikTok calls this value `client_key`. */
  tokenClientIdParam?: string
  /** Form parameter that receives the client secret during token exchange.
   *  Defaults to `client_secret`. */
  tokenClientSecretParam?: string
  /** OAuth client authentication for the authorization-code token exchange.
   * Defaults to `client_secret_post` for backward compatibility. */
  tokenClientAuthMethod?: OAuth2TokenClientAuthMethod
  /** Optional extra params attached to the authorization URL (e.g.,
   *  Google's `access_type=offline&prompt=consent` to obtain refresh
   *  tokens). */
  extraAuthParams?: Record<string, string>
  /** Rules for metadata placeholders that represent provider roots or path
   *  segments. Placeholders without a rule remain single DNS labels. */
  urlTemplateMetadata?: Readonly<Record<string, OAuth2UrlTemplateMetadataSpec>>
  /** Non-secret headers sent to the token endpoint. Use this for provider
   *  identification headers such as Reddit's required User-Agent. The runtime
   *  always owns Authorization and Content-Type. */
  tokenRequestHeaders?: Record<string, string>
  /** Whether to send the `scope` query param on the authorization URL.
   *  Defaults to true. Set false for providers that reject a per-request
   *  scope and pin scopes app-side (e.g. HelloSign/Dropbox Sign). */
  sendScopeParam?: boolean
  /** Declarative capture of provider-specific fields from the OAuth token
   *  response into the connection's `metadata`, keyed by the connection-metadata
   *  key to write → the token-response field to read. The counterpart to
   *  `baseUrl.metadataKey`: providers like Gong return a per-customer host
   *  (`api_base_url_for_customer`) at token exchange that every later call must
   *  target, but the standard token parser keeps only the canonical OAuth
   *  fields and drops the rest. Declaring the mapping here makes `completeAuth`
   *  persist the value into `metadata` so `baseUrl` resolution finds it. Mark a
   *  field `required` to fail the exchange loud when it is absent (surfacing the
   *  break at connect, not first call). Optional and backward-compatible —
   *  connectors that omit it are unaffected. */
  tokenMetadata?: Record<string, TokenMetadataSource>
}
type ApiKeyAuthSpec = {
  kind: 'api-key'
  /** UI hint shown when collecting the key. */
  hint: string
}
type SingleAuthSpec = OAuth2AuthSpec | ApiKeyAuthSpec | { kind: 'hmac' } | { kind: 'none' }

export type AuthSpec =
  | SingleAuthSpec
  | {
      kind: 'one_of'
      /** Preferred auth kind for setup UI and OAuth-connect flows. */
      preferred: 'oauth2' | 'api-key'
      /** Explicit supported auth modes. Do not infer fallback modes. */
      options: readonly [SingleAuthSpec, SingleAuthSpec, ...SingleAuthSpec[]]
    }

/** Thrown by `executeMutation` when upstream rejects on CAS — caught and
 *  rewrapped by MutationGuard. */
export class ResourceContention extends Error {
  override readonly name = 'ResourceContention'
  constructor(
    message: string,
    public readonly alternatives: unknown[] = [],
    public readonly currentState?: unknown,
  ) {
    super(message)
  }
}

/** Structured HTTP failure detail attached to the typed provider errors below.
 *  The platform classifier reads `status`/`reason` off the thrown instance to
 *  route a 403 by WHY it failed (credential vs config/permission vs quota)
 *  instead of regexing a flattened message. */
export interface ProviderHttpErrorInit {
  /** Upstream HTTP status (e.g. 401, 403, 429). */
  status: number
  /** Provider-specific machine reason (e.g. Google's `accessNotConfigured`,
   *  `dailyLimitExceeded`, `invalid_grant`) — the actionable signal. */
  reason?: string
  /** Every machine code the body names, most specific first, at most five
   *  and only code-shaped ones (see `googleErrorCodes`). `reason` is one
   *  code; a host that ranks codes by what they ask someone to fix reads
   *  them all. */
  reasons?: readonly string[]
  /** Parsed upstream error body, kept for diagnostics/audit. */
  body?: unknown
}

/** A typed error's `reasons`: a frozen copy, or undefined when there are none. */
function frozenReasons(reasons: readonly string[] | undefined): readonly string[] | undefined {
  return reasons?.length ? Object.freeze([...reasons]) : undefined
}

/** Thrown when the connector finds the user's grant has been revoked or the
 *  access token is no longer valid AND refresh failed — reconnecting fixes it.
 *  Surfaces to the UI as "Reconnect required". Carries optional structured
 *  `{status, reason, body}` so the platform can confirm a 401/403 really is a
 *  credential reason before flipping the connection to reconnect_required. */
export class CredentialsExpired extends Error {
  override readonly name = 'CredentialsExpired'
  readonly status?: number
  readonly reason?: string
  readonly reasons?: readonly string[]
  readonly body?: unknown
  constructor(
    message: string,
    public readonly dataSourceId: string,
    init?: ProviderHttpErrorInit,
  ) {
    super(message)
    this.status = init?.status
    this.reason = init?.reason
    this.body = init?.body
    this.reasons = frozenReasons(init?.reasons)
  }
}

/** Thrown when the provider rejects the call for a configuration or permission
 *  reason that reconnecting the credential CANNOT fix — the API isn't enabled
 *  for the project (`accessNotConfigured`), a required scope is missing
 *  (`insufficientPermissions`), or the resource is forbidden
 *  (`PERMISSION_DENIED`). Distinct from CredentialsExpired so the platform
 *  surfaces "fix the project/scope" instead of sending the user into an
 *  unresolvable reconnect loop. */
export class ProviderConfigError extends Error {
  override readonly name = 'ProviderConfigError'
  readonly status: number
  readonly reason?: string
  readonly reasons?: readonly string[]
  readonly body?: unknown
  constructor(
    message: string,
    public readonly dataSourceId: string,
    init: ProviderHttpErrorInit,
  ) {
    super(message)
    this.status = init.status
    this.reason = init.reason
    this.body = init.body
    this.reasons = frozenReasons(init.reasons)
  }
}

export interface ProviderRateLimitedInit extends ProviderHttpErrorInit {
  /** Wall-clock ms the caller should wait before retrying — resolved from the
   *  provider's `Retry-After` when one was sent. */
  retryAfterMs?: number
}

/** Thrown when the provider throttles the call (quota / rate limit). Gmail and
 *  Calendar surface daily/per-user limits as HTTP 403 with a quota `reason`
 *  (`rateLimitExceeded`/`dailyLimitExceeded`/`userRateLimitExceeded`), NOT 429
 *  — so it is classified by reason, not status, and must never read as a
 *  credential failure. The message includes "rate limit" so a platform that
 *  only inspects the message still routes it to rate-limited. */
export class ProviderRateLimited extends Error {
  override readonly name = 'ProviderRateLimited'
  readonly status: number
  readonly reason?: string
  readonly reasons?: readonly string[]
  readonly body?: unknown
  readonly retryAfterMs?: number
  constructor(
    message: string,
    public readonly dataSourceId: string,
    init: ProviderRateLimitedInit,
  ) {
    super(message)
    this.status = init.status
    this.reason = init.reason
    this.body = init.body
    this.reasons = frozenReasons(init.reasons)
    this.retryAfterMs = init.retryAfterMs
  }
}

/** Thrown when the provider settles a call with a non-2xx status that is not
 *  a credential, permission or rate-limit failure: a 400 naming a bad field, a
 *  404, a 409, or a 5xx. Carries `{status, reason, body}` so the platform
 *  answers a refusal as a refusal (a 4xx with the provider's message) instead
 *  of a gateway fault, and keeps the provider's own error code as `reason`. */
export class ProviderRequestError extends Error {
  override readonly name = 'ProviderRequestError'
  readonly status: number
  readonly reason?: string
  readonly reasons?: readonly string[]
  readonly body?: unknown
  constructor(
    message: string,
    public readonly dataSourceId: string,
    init: ProviderHttpErrorInit,
  ) {
    super(message)
    this.status = init.status
    this.reason = init.reason
    this.body = init.body
    this.reasons = frozenReasons(init.reasons)
  }
}

/** Thrown before any provider request when a caller's argument breaks the
 *  capability's declared contract: a value that fails its `pattern`, or one the
 *  provider would refuse with a misleading answer (a commit sha where a branch
 *  name belongs reads back as "Branch not found"). `field` names the argument,
 *  and the message says what to pass instead. `status` is 400 so a platform
 *  classifier answers it as a settled refusal: the same arguments fail again. */
export class InvalidCapabilityArgument extends Error {
  override readonly name = 'InvalidCapabilityArgument'
  readonly status = 400
  readonly reason = 'invalid_argument'
  constructor(
    message: string,
    public readonly field: string,
  ) {
    super(message)
  }
}

export interface ConnectorManifestValidationIssue {
  path: string
  message: string
}

export interface ConnectorManifestValidationResult {
  ok: boolean
  issues: ConnectorManifestValidationIssue[]
}

/** Validate the static connector manifest before a provider registers it.
 *  This catches the expensive mistakes early: duplicate capability names,
 *  mutation capabilities without CAS, authoritative fire-and-forget writes,
 *  and invalid rate-limit specs. */
export function validateConnectorManifest(manifest: ConnectorManifest): ConnectorManifestValidationResult {
  const issues: ConnectorManifestValidationIssue[] = []
  if (!manifest.kind.trim()) issues.push({ path: 'kind', message: 'kind is required' })
  if (!manifest.displayName.trim()) issues.push({ path: 'displayName', message: 'displayName is required' })
  const consistencyModels = new Set<ConsistencyModel>(['authoritative', 'cache', 'advisory'])
  if (!consistencyModels.has(manifest.defaultConsistencyModel)) {
    issues.push({ path: 'defaultConsistencyModel', message: 'unsupported consistency model' })
  }
  validateAuthSpec(manifest.auth, issues)
  const seen = new Set<string>()
  for (const [index, capability] of manifest.capabilities.entries()) {
    const path = `capabilities[${index}]`
    if (!capability.name.trim()) issues.push({ path: `${path}.name`, message: 'capability name is required' })
    if (seen.has(capability.name)) issues.push({ path: `${path}.name`, message: `duplicate capability name: ${capability.name}` })
    seen.add(capability.name)
    if (capability.consistencyModel !== undefined && !consistencyModels.has(capability.consistencyModel)) {
      issues.push({ path: `${path}.consistencyModel`, message: 'unsupported consistency model' })
    }
    if (capability.class === 'mutation') {
      if (!capability.cas) issues.push({ path: `${path}.cas`, message: 'mutation capability must declare a CAS strategy' })
      if ((capability.consistencyModel ?? manifest.defaultConsistencyModel) === 'authoritative' && capability.cas === 'none') {
        issues.push({ path: `${path}.cas`, message: 'authoritative mutations cannot use cas="none"' })
      }
    }
  }
  if (manifest.rateLimit) {
    if (!Number.isFinite(manifest.rateLimit.requests) || manifest.rateLimit.requests <= 0) {
      issues.push({ path: 'rateLimit.requests', message: 'rateLimit.requests must be positive' })
    }
    if (!Number.isFinite(manifest.rateLimit.windowMs) || manifest.rateLimit.windowMs <= 0) {
      issues.push({ path: 'rateLimit.windowMs', message: 'rateLimit.windowMs must be positive' })
    }
  }
  return { ok: issues.length === 0, issues }
}

function validateAuthSpec(auth: AuthSpec, issues: ConnectorManifestValidationIssue[]): void {
  if (auth.kind === 'oauth2') {
    validateOAuth2AuthSpec(auth, issues, 'auth')
    return
  }
  if (auth.kind !== 'one_of') return
  if (auth.options.length < 2) {
    issues.push({ path: 'auth.options', message: 'one_of auth must declare at least two options' })
  }
  const optionKinds = new Set(auth.options.map((option) => option.kind))
  if (!optionKinds.has(auth.preferred)) {
    issues.push({ path: 'auth.preferred', message: 'one_of preferred auth must match an option kind' })
  }
  for (const [index, option] of auth.options.entries()) {
    if (option.kind === 'oauth2') {
      validateOAuth2AuthSpec(option, issues, `auth.options[${index}]`)
    }
  }
}

function validateOAuth2AuthSpec(
  auth: OAuth2AuthSpec,
  issues: ConnectorManifestValidationIssue[],
  path: string,
): void {
  if ((auth.grantType ?? 'authorization_code') === 'authorization_code' && !auth.authorizationUrl?.trim()) {
    issues.push({ path: `${path}.authorizationUrl`, message: 'authorization_code grant requires authorizationUrl' })
  }
  if (
    auth.pkce !== undefined &&
    auth.pkce !== 'required' &&
    auth.pkce !== 'supported' &&
    auth.pkce !== 'unsupported'
  ) {
    issues.push({
      path: `${path}.pkce`,
      message: 'pkce must be required, supported, or unsupported',
    })
  }
  for (const [key, spec] of Object.entries(auth.urlTemplateMetadata ?? {})) {
    if (!['base-url', 'path-segment', 'dns-label'].includes(spec.kind)) {
      issues.push({
        path: `${path}.urlTemplateMetadata.${key}.kind`,
        message: 'OAuth URL metadata kind must be base-url, path-segment, or dns-label',
      })
      continue
    }
    const placeholder = `{${key}}`
    if (!auth.authorizationUrl?.includes(placeholder) && !auth.tokenUrl.includes(placeholder)) {
      issues.push({
        path: `${path}.urlTemplateMetadata.${key}`,
        message: `OAuth URL metadata is unused; add ${placeholder} to an OAuth endpoint`,
      })
    }
    if (spec.kind === 'base-url') {
      if (
        !spec.requirePublicHttps &&
        !spec.allowedBaseUrls?.length &&
        !spec.allowedBaseUrlSuffixes?.length
      ) {
        issues.push({
          path: `${path}.urlTemplateMetadata.${key}`,
          message: 'OAuth base URL metadata requires an allowlist or public HTTPS policy',
        })
      }
      for (const suffix of spec.allowedBaseUrlSuffixes ?? []) {
        if (!/^\.[a-z0-9.-]+$/i.test(suffix)) {
          issues.push({
            path: `${path}.urlTemplateMetadata.${key}.allowedBaseUrlSuffixes`,
            message: 'OAuth base URL hostname suffixes must start with a dot',
          })
        }
      }
    } else if (spec.kind === 'path-segment') {
      for (const endpoint of [auth.authorizationUrl, auth.tokenUrl]) {
        if (
          endpoint?.includes(placeholder) &&
          !isOAuthPathSegmentPlaceholder(endpoint, placeholder)
        ) {
          issues.push({
            path: `${path}.urlTemplateMetadata.${key}`,
            message: `OAuth path metadata ${placeholder} must occupy a complete URL path segment`,
          })
        }
      }
    }
  }
  if (
    auth.tokenClientAuthMethod !== undefined &&
    auth.tokenClientAuthMethod !== 'none' &&
    auth.tokenClientAuthMethod !== 'client_secret_post' &&
    auth.tokenClientAuthMethod !== 'client_secret_basic'
  ) {
    issues.push({
      path: `${path}.tokenClientAuthMethod`,
      message: 'tokenClientAuthMethod must be none, client_secret_post, or client_secret_basic',
    })
  }
  if (
    (auth.tokenClientAuthMethod ?? 'client_secret_post') !== 'none' &&
    !auth.clientSecretEnv?.trim()
  ) {
    issues.push({
      path: `${path}.clientSecretEnv`,
      message: 'confidential OAuth clients require clientSecretEnv',
    })
  }
  for (const header of Object.keys(auth.tokenRequestHeaders ?? {})) {
    if (header.toLowerCase() === 'authorization' || header.toLowerCase() === 'content-type') {
      issues.push({
        path: `${path}.tokenRequestHeaders.${header}`,
        message: 'tokenRequestHeaders cannot override Authorization or Content-Type',
      })
    }
  }
}

function isOAuthPathSegmentPlaceholder(template: string, placeholder: string): boolean {
  const schemeIndex = template.indexOf('://')
  const rootEnd = schemeIndex >= 0
    ? schemeIndex + 3
    : template.startsWith('{')
      ? template.indexOf('}') + 1
      : 0
  const pathStart = template.indexOf('/', rootEnd)
  const queryStart = template.search(/[?#]/)
  let cursor = 0
  while (true) {
    const index = template.indexOf(placeholder, cursor)
    if (index < 0) return true
    const end = index + placeholder.length
    if (
      pathStart < 0 ||
      index < pathStart ||
      (queryStart >= 0 && index >= queryStart) ||
      template[index - 1] !== '/' ||
      (end < template.length && template[end] !== '/' && template[end] !== '?' && template[end] !== '#')
    ) {
      return false
    }
    cursor = end
  }
}

export function assertValidConnectorManifest(manifest: ConnectorManifest): void {
  const result = validateConnectorManifest(manifest)
  if (!result.ok) {
    throw new Error(`Invalid connector manifest ${manifest.kind || '<unknown>'}: ${result.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`)
  }
}
