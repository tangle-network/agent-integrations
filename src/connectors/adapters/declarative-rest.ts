import { isIP } from 'node:net'
import { randomBytes } from 'node:crypto'
import { oauth1Authorization } from './oauth1.js'
import {
  type Capability,
  type CapabilityMutationResult,
  type CapabilityReadResult,
  type ConnectorAdapter,
  type ConnectorCredentials,
  type ConnectorInvocation,
  type IntegrationInputPreview,
  CredentialsExpired,
  InvalidCapabilityArgument,
  ProviderConfigError,
  ProviderRateLimited,
  ProviderRequestError,
} from '../types.js'
import {
  type AwsCredentialBundle,
  amzDateNow,
  canonicalizeAwsQuery,
  hashSha256Hex,
  parseAwsCredentialBundle,
  signSigV4,
} from './aws-sigv4.js'
import { classifyGoogleError, googleErrorClass, googleErrorCodes } from './google-errors.js'
import { metaRefusal } from './meta-errors.js'

export type RestCredentialPlacement =
  | { kind: 'bearer' }
  /** Authorization header whose scheme depends on the selected auth mode.
   *  Some providers use Bearer for OAuth but require a raw personal token in
   *  the same header for API-key connections (for example ClickUp). */
  | { kind: 'authorization-by-auth'; oauth2Prefix?: string; apiKeyPrefix?: string }
  /** HTTP Basic with the API key as the username and an empty password.
   *  Insightly uses this convention for its otherwise single-secret auth. */
  | { kind: 'basic-api-key' }
  | { kind: 'header'; header: string; prefix?: string; suffix?: string }
  /** HTTP Basic from a JSON credential bundle. The two named fields are
   *  encoded as `username:password` without exposing either in metadata. */
  | { kind: 'basic-structured'; usernameField: string; passwordField: string }
  | { kind: 'query'; parameter: string }
  /** Multi-part credentials stored as either `custom.values` or a JSON object
   *  in the api-key field. Keys are copied into provider headers. This keeps
   *  Bill.com's developer key + session id inside the encrypted credential
   *  envelope instead of leaking either through connection metadata. */
  | { kind: 'structured-headers'; fields: Readonly<Record<string, string>> }
  /** OAuth 1.0a user credentials in the existing protected structured envelope. */
  | { kind: 'oauth1' }
  /** Multi-part credentials copied into a JSON request body. Plaid requires
   *  client_id, secret, and access_token on every request rather than using an
   *  Authorization header. Credential values override model-authored args. */
  | { kind: 'structured-json-body'; fields: Readonly<Record<string, string>> }
  /** AWS Signature Version 4. The api-key credential field carries a JSON
   *  bundle (accessKeyId + secretAccessKey + region [+ sessionToken, endpoint]);
   *  the runtime signs each request at fetch time. `service` is the SigV4
   *  signing name (e.g. `sqs`, `s3`); `defaultRegion` is used only when neither
   *  the bundle nor connection metadata supplies a region. The target host is
   *  derived from the region via the adapter's `{region}`-templated baseUrl. */
  | { kind: 'aws-sigv4'; service: string; defaultRegion?: string }

export interface RestConnectorSpec {
  kind: string
  displayName: string
  description: string
  auth: ConnectorAdapter['manifest']['auth']
  category: ConnectorAdapter['manifest']['category']
  defaultConsistencyModel: ConnectorAdapter['manifest']['defaultConsistencyModel']
  baseUrl: string | { metadataKey: string; fallback?: string }
  /** Exact upstream base URLs accepted after connection-metadata resolution.
   *  Use this for regional SaaS hosts so a user-controlled metadata value
   *  cannot redirect provider credentials to an arbitrary server. */
  allowedBaseUrls?: readonly string[]
  /** HTTPS hostname suffixes accepted for tenant-specific provider hosts.
   *  A suffix `.example.com` accepts `tenant.example.com`, never
   *  `example.com.attacker.test`. */
  allowedBaseUrlSuffixes?: readonly string[]
  /** Require a user-supplied host to use HTTPS and reject literal/private
   *  network targets. Use this for federated providers that cannot be pinned
   *  to one vendor suffix, such as Mastodon. */
  requirePublicHttpsBaseUrl?: boolean
  /** HTTP statuses that mean the stored credential is unusable. Defaults to
   *  401 and 403. Some providers use 403 for content-policy failures, so they
   *  can narrow this list to 401 and preserve the provider error body.
   *  Not consulted under {@link RestConnectorSpec.errorModel}. */
  credentialsExpiredStatuses?: readonly number[]
  /** The provider's documented error model, read from the body of every
   *  non-2xx answer before any error is chosen. `'google'` is Google's
   *  (AIP-193, https://google.aip.dev/193): `classifyGoogleError` reads the
   *  ErrorInfo reason, the Google Ads error codes, the legacy `errors[].reason`
   *  and `error.status`, so only a 401 or a reason naming a dead credential is
   *  `CredentialsExpired`. A 403 such as SERVICE_DISABLED,
   *  ACCESS_TOKEN_SCOPE_INSUFFICIENT or a quota is a `ProviderConfigError` or
   *  `ProviderRateLimited` carrying its reason, since reconnecting cannot
   *  enable an API or refill a quota. A Google Ads code decides even on a 401:
   *  CUSTOMER_NOT_FOUND is a `ProviderRequestError`, NOT_ADS_USER a
   *  `ProviderConfigError`. Any other refusal is thrown as without a model.
   *  `'meta'` is the Graph API's: `metaRefusal` keeps `error.code`, and only a
   *  401 or code 190 is `CredentialsExpired`. */
  errorModel?: 'google' | 'meta'
  credentialPlacement?: RestCredentialPlacement
  defaultHeaders?: Record<string, string>
  /** Header the provider deduplicates retried mutations on (Notion:
   *  `Idempotency-Key`). Forwarded for native-idempotency mutations only;
   *  opt-in per spec because a wrong name can poison caches or fail validation. */
  idempotencyHeader?: string
  /** Server-owned app credentials, never copied to the public manifest or model arguments. */
  credentialHeaders?: Readonly<Record<string, string>>
  capabilities: RestOperationSpec[]
  test?: RestTestSpec
}

export interface RestOperationSpec {
  name: string
  class: 'read' | 'mutation'
  description: string
  parameters: Record<string, unknown>
  requiredScopes?: string[]
  request: RestRequestSpec
  cas?: 'etag-if-match' | 'native-idempotency' | 'optimistic-read-verify' | 'none'
  externalEffect?: boolean
  /** Overrides heuristic preview redaction for this op's args on the
   *  approval, audit, sandbox, and error paths. */
  inputPreview?: IntegrationInputPreview
  /** Values the schema's type admits but the provider would answer
   *  misleadingly, refused before any request. They stay out of the published
   *  schema so a model provider never has to compile them. */
  refuseArguments?: readonly RestArgumentRefusal[]
}

export interface RestArgumentRefusal {
  /** Top-level argument name. */
  field: string
  /** Regular expression source. A string argument matching it is refused. */
  pattern: string
  /** Why the value is wrong and what to pass instead. */
  message: string
}

export interface RestRequestSpec {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  /** Operation-owned endpoint selection (e.g. vector data vs control plane). Same host policy applies. */
  baseUrl?: RestConnectorSpec['baseUrl']
  /** Refuse redirects for credential-bound object fetches. */
  redirect?: 'error'
  /** Object-key placeholders whose slashes separate path segments. Dot segments are refused. */
  pathSegmentParameters?: readonly string[]
  query?: Record<string, string | number | boolean | undefined>
  headers?: Record<string, string>
  body?: 'args' | string | Record<string, unknown> | readonly unknown[]
  /** Request-body serialization. JSON remains the default. Form encoding
   *  accepts only a flat object of scalar values and omits nullish fields. */
  bodyEncoding?: 'json' | 'form'
  /** Existence-probe operations (e.g. GitHub star/follow/membership checks)
   *  encode the answer in the HTTP status: 204 = present, 404 = absent. Set
   *  this so the adapter maps both to an explicit `{ exists: boolean }` instead
   *  of returning a null body on 204 and THROWING on 404. Any other non-2xx
   *  status still fails loud through the normal error path. */
  existenceCheck?: boolean
  /** Build the successful result from one response header. Some create APIs
   *  return an empty body and put the new resource id in a header instead. */
  resultFromHeader?: { header: string; field: string }
  /** Return a successful binary response as base64 instead of decoding it as UTF-8 text. */
  responseBody?: 'json-or-text' | 'base64'
  /** Hard response-byte budget, enforced while streaming before parsing/decoding. */
  maxResponseBytes?: number
}

export interface RestTestSpec extends RestRequestSpec {
  expectResponse?: RestResponseExpectation | RestResponseExpectation[]
}

export interface RestResponseExpectation {
  path: string
  equals: unknown
}

export function declarativeRestConnector(spec: RestConnectorSpec): ConnectorAdapter {
  const capabilities = spec.capabilities.map(operationToCapability)
  const argumentRules = new Map(spec.capabilities.map((op) => [op.name, compileArgumentRules(spec.kind, op)]))
  const adapter: ConnectorAdapter = {
    manifest: {
      kind: spec.kind,
      displayName: spec.displayName,
      description: spec.description,
      auth: spec.auth,
      category: spec.category,
      defaultConsistencyModel: spec.defaultConsistencyModel,
      capabilities,
    }, rest: spec,

    async executeRead(inv: ConnectorInvocation): Promise<CapabilityReadResult> {
      const op = readOperation(spec, inv.capabilityName, 'read')
      checkArguments(spec.kind, op.name, argumentRules.get(op.name)!, inv.args)
      const response = await executeRestRequest(spec, op.request, inv, requiredArgsOf(op.parameters))
      // `CapabilityReadResult` has no soft-failure channel, so a tagged
      // transport outcome MUST throw here: returning it as `data` reported the
      // provider's 429/409 error body as a successful read.
      if (response.outcome === 'rate-limited') {
        const retryAfterMs = response.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS
        throw new ProviderRateLimited(
          `${spec.displayName} ${inv.capabilityName} rate limit (429); retry after ${retryAfterMs}ms`,
          inv.source.id,
          { status: 429, body: response.data, retryAfterMs },
        )
      }
      if (response.outcome === 'conflict') {
        throw new Error(
          `${spec.kind} ${op.request.method} ${op.request.path} HTTP ${response.status ?? 409}: ${(response.message ?? '').slice(0, 300)}`,
        )
      }
      return {
        data: response.data,
        etag: response.etag,
        fetchedAt: Date.now(),
      }
    },

    async executeMutation(inv: ConnectorInvocation): Promise<CapabilityMutationResult> {
      const op = readOperation(spec, inv.capabilityName, 'mutation')
      checkArguments(spec.kind, op.name, argumentRules.get(op.name)!, inv.args)
      const request = spec.idempotencyHeader && (op.cas ?? 'native-idempotency') === 'native-idempotency'
        ? { ...op.request, headers: { ...op.request.headers, [spec.idempotencyHeader]: inv.idempotencyKey } }
        : op.request
      const response = await executeRestRequest(spec, request, inv, requiredArgsOf(op.parameters))
      return mutationResultFromTransport(spec.displayName, response)
    },

    async test(source) {
      if (!spec.test) return { ok: true }
      try {
        const response = await executeRestRequest(spec, spec.test, {
          source,
          capabilityName: '__test__',
          args: {},
          idempotencyKey: 'test',
        })
        // A throttled or conflicted probe proved nothing about the connection;
        // validating expectations against the error body (or passing outright
        // when the spec has none) would report a health check that never ran
        // as green.
        if (response.outcome) {
          return {
            ok: false,
            reason: `${spec.displayName} test HTTP ${response.status}: ${response.message || response.outcome}`,
          }
        }
        validateTestResponse(spec, spec.test, response.data)
        return { ok: true }
      } catch (error) {
        // A typed refusal says why the provider refused: a dead credential,
        // a permission or project setting, a quota, or the request itself.
        // Its text would be read for a status, and Google Ads answers 401 for
        // a login without Ads access while the token works.
        if (isTypedProviderError(error)) throw error
        return { ok: false, reason: error instanceof Error ? error.message : 'unknown error' }
      }
    },
  }
  return adapter
}

/** The provider errors a connection test rethrows for the host to classify
 *  by type rather than by its message. */
function isTypedProviderError(error: unknown): boolean {
  return error instanceof CredentialsExpired
    || error instanceof ProviderConfigError
    || error instanceof ProviderRateLimited
    || error instanceof ProviderRequestError
}

function validateTestResponse(spec: RestConnectorSpec, test: RestTestSpec, data: unknown): void {
  const expectations = Array.isArray(test.expectResponse)
    ? test.expectResponse
    : test.expectResponse
      ? [test.expectResponse]
      : []
  for (const expectation of expectations) {
    const actual = readPath(data, expectation.path)
    if (!isJsonEqual(actual, expectation.equals)) {
      throw new Error(
        `${spec.displayName} test response expected ${expectation.path}=${formatValue(expectation.equals)}, got ${formatValue(actual)}`,
      )
    }
  }
}

function isJsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  return JSON.stringify(left) === JSON.stringify(right)
}

function formatValue(value: unknown): string {
  if (value === undefined) return 'undefined'
  return JSON.stringify(value)
}

function operationToCapability(op: RestOperationSpec): Capability {
  const base = {
    name: op.name,
    description: op.description,
    parameters: op.parameters,
    requiredScopes: op.requiredScopes,
    ...(op.inputPreview ? { inputPreview: op.inputPreview } : {}),
  }
  if (op.class === 'read') {
    return { ...base, class: 'read' }
  }
  return {
    ...base,
    class: 'mutation',
    cas: op.cas ?? 'native-idempotency',
    externalEffect: op.externalEffect ?? true,
  }
}

function readOperation(spec: RestConnectorSpec, name: string, expected: 'read' | 'mutation'): RestOperationSpec {
  const op = spec.capabilities.find((candidate) => candidate.name === name)
  if (!op || op.class !== expected) {
    throw new Error(`${spec.kind}: unknown ${expected} capability ${name}`)
  }
  return op
}

interface ArgumentRule {
  field: string
  /** Validate each string element of an array argument instead of the value. */
  each: boolean
  test: RegExp
  /** A match is refused (refusal) rather than required (schema pattern). */
  refuse: boolean
  message: string
}

// A declared `pattern` is the capability's contract, enforced before the
// request: a provider's answer to a broken value is often misleading (GitHub
// reads a commit sha passed as a branch name as "Branch not found"). Only
// top-level string arguments and arrays of strings are checked — that is where
// declarative schemas put their patterns. Patterns compile at connector build,
// so a malformed one fails at import instead of on a customer's call.
function compileArgumentRules(kind: string, op: RestOperationSpec): ArgumentRule[] {
  const rules: ArgumentRule[] = []
  const properties = objectField(op.parameters, 'properties')
  for (const [field, schema] of Object.entries(properties)) {
    const property = schema as Record<string, unknown>
    const items = objectField(property, 'items')
    const pattern = typeof property.pattern === 'string' ? property.pattern : undefined
    const itemPattern = typeof items.pattern === 'string' ? items.pattern : undefined
    const source = pattern ?? itemPattern
    if (source === undefined) continue
    const description = typeof property.description === 'string' ? ` ${property.description}` : ''
    rules.push({
      field,
      each: pattern === undefined,
      test: compilePattern(kind, op.name, field, source),
      refuse: false,
      message: `must match ${source}.${description}`,
    })
  }
  for (const refusal of op.refuseArguments ?? []) {
    rules.push({
      field: refusal.field,
      each: false,
      test: compilePattern(kind, op.name, refusal.field, refusal.pattern),
      refuse: true,
      message: refusal.message,
    })
  }
  return rules
}

function compilePattern(kind: string, operation: string, field: string, source: string): RegExp {
  try {
    return new RegExp(source)
  } catch (error) {
    throw new Error(`${kind} ${operation}: argument "${field}" declares an invalid pattern: ${(error as Error).message}`)
  }
}

function checkArguments(kind: string, operation: string, rules: readonly ArgumentRule[], args: Record<string, unknown>): void {
  for (const rule of rules) {
    const value = args[rule.field]
    const values = rule.each ? (Array.isArray(value) ? value : []) : [value]
    values.forEach((entry, index) => {
      if (typeof entry !== 'string' || rule.test.test(entry) !== rule.refuse) return
      const field = rule.each ? `${rule.field}[${index}]` : rule.field
      throw new InvalidCapabilityArgument(
        `${kind} ${operation}: invalid argument "${field}" (${JSON.stringify(entry.slice(0, 80))}): ${rule.message}`,
        field,
      )
    })
  }
}

function objectField(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = source[key]
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

// The JSON-Schema `required` array names the arguments a caller MUST supply;
// body rendering uses it to decide which standalone `{placeholder}` body
// fields throw on absence versus get omitted.
function requiredArgsOf(parameters: Record<string, unknown>): readonly string[] | undefined {
  const required = (parameters as { required?: unknown }).required
  return Array.isArray(required) ? required.filter((entry): entry is string => typeof entry === 'string') : undefined
}

/**
 * One transport result. `outcome` is absent on a normal success; when present
 * it names a non-commit the caller must not treat as a write. It lives beside
 * `data` so an upstream field can never be mistaken for a transport tag.
 */
export interface RestTransportResponse {
  data: unknown
  etag?: string
  outcome?: 'conflict' | 'rate-limited'
  /** HTTP status that produced a tagged `outcome` (409/412/429). */
  status?: number
  /** Upstream's error text, kept verbatim for the caller's message. */
  message?: string
  /** Resolved from `Retry-After` on a 429. */
  retryAfterMs?: number
}

/**
 * Map a transport response onto the mutation contract. A CAS conflict
 * (409/412) and a throttle (429) are NOT commits — reporting them under
 * `status: 'committed'` told the caller a write landed when nothing was
 * written, so the caller skipped its retry. Shared so hand-rolled adapters
 * that call `executeRestRequest` directly apply the same rule.
 */
export function mutationResultFromTransport(displayName: string, response: RestTransportResponse): CapabilityMutationResult {
  if (response.outcome === 'conflict') {
    return {
      status: 'conflict',
      alternatives: [],
      // The upstream's parsed body — the contract calls this "the current
      // authoritative state", so it must be what the provider returned,
      // not the transport's own wrapper.
      currentState: response.data,
      message: response.message || `${displayName} rejected the write on a state conflict`,
    }
  }
  if (response.outcome === 'rate-limited') {
    return {
      status: 'rate-limited',
      retryAfterMs: response.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS,
      message: response.message || `${displayName} throttled the write`,
    }
  }
  return {
    status: 'committed',
    data: response.data,
    etagAfter: response.etag,
    committedAt: Date.now(),
    idempotentReplay: false,
  }
}

export async function executeRestRequest(
  spec: RestConnectorSpec,
  request: RestRequestSpec,
  inv: ConnectorInvocation,
  requiredArgs?: readonly string[],
): Promise<RestTransportResponse> {
  const placement = spec.credentialPlacement ?? { kind: 'bearer' }

  // SigV4 signs the body and binds the region into the host, so the credential
  // bundle must resolve before the URL is built. Non-AWS placements are unaffected.
  const aws = placement.kind === 'aws-sigv4' ? parseAwsCredentialBundle(inv.source.credentials) : undefined
  const awsRegion = aws ? resolveAwsRegion(aws, inv.source.metadata, placement as { defaultRegion?: string }) : undefined

  let baseUrl = resolveBaseUrl(
    request.baseUrl ?? spec.baseUrl,
    inv.source.metadata,
    spec.allowedBaseUrls,
    spec.allowedBaseUrlSuffixes,
    spec.requirePublicHttpsBaseUrl,
  )
  if (aws) baseUrl = applyRegionTemplate(baseUrl, awsRegion!, aws.endpoint)
  // Placeholder scope = the capability's arguments PLUS a reserved
  // `connection.*` namespace reading the connection's own metadata, for
  // providers that pin a tenant/realm/company id at connect time and require
  // it on every request (QuickBooks `realmId` in the path, Xero
  // `xero-tenant-id` as a header). Args win on a name clash.
  const scope = renderScope(inv, aws?.bucket ? { bucket: aws.bucket } : undefined)
  // Keep the operation path RELATIVE to the base URL so a base like
  // `https://api.emailit.com/v1` preserves its `/v1` prefix.
  const templatePath = request.path.replace(/^\/+/, '')
  const renderedPath = interpolate(templatePath, scope, request.pathSegmentParameters)
  // encodeURIComponent leaves `.` intact, so an argument of `.` or `..` would
  // become a dot segment that URL resolution collapses onto another endpoint.
  // A template may still use `..` deliberately to leave its base prefix.
  // Encoding keeps `/` out of values, so segments align with the template.
  const templateSegments = templatePath.split('/')
  if (renderedPath.split('/').some((segment, index) =>
    (segment === '.' || segment === '..') && templateSegments[index] !== segment)) {
    throw new Error('invalid path argument: dot segment')
  }
  const baseWithSlash = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  const url = new URL(renderedPath, baseWithSlash)
  for (const [key, value] of Object.entries(request.query ?? {})) {
    const rendered = renderQueryValue(value, scope)
    if (rendered !== undefined && rendered !== '') url.searchParams.set(key, String(rendered))
  }
  // Some AWS capabilities (Bedrock control-plane) express a different target
  // host as a `host` request header. `fetch` cannot send a custom Host, so fold
  // it into the URL; its `{region}` token bypasses `renderHeaders`, which would
  // throw on the unknown placeholder before we could substitute it.
  const requestHeaders = request.headers ?? {}
  const hostOverride = aws
    ? Object.entries(requestHeaders).find(([key]) => key.toLowerCase() === 'host')?.[1]
    : undefined
  const renderableHeaders = hostOverride
    ? Object.fromEntries(Object.entries(requestHeaders).filter(([key]) => key.toLowerCase() !== 'host'))
    : requestHeaders
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...renderHeaders(spec.defaultHeaders ?? {}, scope, true),
    ...renderHeaders(renderableHeaders, scope, false, requiredArgs),
    ...spec.credentialHeaders,
  }
  if (Object.values(spec.credentialHeaders ?? {}).some(value => !value.trim())) {
    throw new Error(`${spec.kind}: missing application credential header`)
  }
  const structuredCredentials =
    placement.kind === 'structured-headers' || placement.kind === 'structured-json-body'
      ? readStructuredCredentials(inv.source.credentials, placement.fields)
      : placement.kind === 'basic-structured'
        ? readStructuredCredentials(inv.source.credentials, {
            [placement.usernameField]: placement.usernameField,
            [placement.passwordField]: placement.passwordField,
          })
      : undefined
  if (placement.kind === 'structured-headers') {
    for (const [credentialName, headerName] of Object.entries(placement.fields)) {
      headers[headerName] = structuredCredentials![credentialName]!
    }
  }
  if (hostOverride) url.host = hostOverride.replace(/\{region\}/g, awsRegion!)
  if (inv.expectedEtag) headers['if-match'] = inv.expectedEtag
  // POST/PUT/PATCH always carry a body. DELETE carries one ONLY when the
  // operation explicitly declares `request.body` — some APIs (e.g. UserGems)
  // take the record identifier in a DELETE body. GET never carries a body.
  const sendsBody = request.method !== 'GET' && (request.method !== 'DELETE' || request.body !== undefined)
  const bodyEncoding = request.bodyEncoding ?? 'json'
  // Content-type must default case-insensitively: AWS adapters declare a
  // capitalized `Content-Type`, and a blind lowercase default would add a
  // second, conflicting entry (and corrupt the SigV4 signed-header set).
  if (sendsBody && getHeaderCI(headers, 'content-type') === undefined) {
    headers['content-type'] = bodyEncoding === 'form'
      ? 'application/x-www-form-urlencoded'
      : 'application/json'
  }
  // Serialize the body before signing — SigV4 hashes the payload into the
  // canonical request.
  let resolvedBody = sendsBody ? resolveBody(request.body, inv.args, scope, requiredArgs) : undefined
  if (placement.kind === 'structured-json-body') {
    if (!resolvedBody || typeof resolvedBody !== 'object' || Array.isArray(resolvedBody)) {
      throw new Error(`${spec.kind}: structured JSON credentials require an object request body`)
    }
    resolvedBody = {
      ...resolvedBody,
      ...Object.fromEntries(
        Object.entries(placement.fields).map(([credentialName, bodyName]) => [
          bodyName,
          structuredCredentials![credentialName],
        ]),
      ),
    }
  }
  const bodyString = sendsBody
    ? serializeRequestBody(spec.kind, bodyEncoding, resolvedBody)
    : undefined

  if (placement.kind === 'aws-sigv4') {
    signAwsRequest(headers, url, {
      method: request.method,
      body: bodyString ?? '',
      service: placement.service,
      region: awsRegion!,
      bundle: aws!,
    })
  } else if (placement.kind === 'oauth1') {
    const bundle = readStructuredCredentials(inv.source.credentials, {
      consumerKey: '', consumerSecret: '', accessToken: '', accessTokenSecret: '',
    })
    headers.authorization = oauth1Authorization({
      method: request.method,
      url,
      formBody: bodyEncoding === 'form' ? bodyString : undefined,
      credentials: {
        consumerKey: bundle.consumerKey!, consumerSecret: bundle.consumerSecret!,
        accessToken: bundle.accessToken!, accessTokenSecret: bundle.accessTokenSecret!,
      },
      nonce: randomBytes(24).toString('hex'),
      timestamp: String(Math.floor(Date.now() / 1000)),
    })
  } else if (placement.kind === 'basic-structured') {
    const username = structuredCredentials![placement.usernameField]!
    const password = structuredCredentials![placement.passwordField]!
    headers.authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
  } else if (placement.kind !== 'structured-headers' && placement.kind !== 'structured-json-body') {
    applyCredentials(headers, url, placement, inv.source.credentials)
  }

  const res = await fetch(url, {
    method: request.method,
    ...(request.redirect ? { redirect: request.redirect } : {}),
    headers,
    body: bodyString,
    signal: AbortSignal.timeout(20_000),
  })
  const boundedBytes = request.maxResponseBytes === undefined ? undefined : await readBoundedResponse(res, request.maxResponseBytes)
  const credentialsExpiredStatuses: readonly number[] = spec.errorModel ? [] : spec.credentialsExpiredStatuses ?? [401, 403]
  if (credentialsExpiredStatuses.includes(res.status)) {
    throw new CredentialsExpired(`${spec.displayName} rejected credentials (${res.status})`, inv.source.id)
  }
  // A non-commit is reported on the ENVELOPE, never as a `status` field inside
  // the body: tagging the body discarded the upstream's own JSON (a caller
  // reading `currentState` got the tag), and any 2xx body that happens to carry
  // `status: 'conflict'` would have a landed write reclassified as a failure.
  // ~200 connectors share this transport.
  if (res.status === 409 || res.status === 412) {
    const text = redactCredentialText(
      boundedBytes?.toString('utf8') ?? await safeErrorText(res),
      inv.source.credentials,
      [getHeaderCI(headers, 'authorization'), ...Object.values(spec.credentialHeaders ?? {})],
    )
    return {
      data: parseBodyText(text),
      outcome: 'conflict',
      status: res.status,
      message: text,
      etag: res.headers.get('etag') ?? undefined,
    }
  }
  if (res.status === 429) {
    const text = redactCredentialText(
      boundedBytes?.toString('utf8') ?? await safeErrorText(res),
      inv.source.credentials,
      [getHeaderCI(headers, 'authorization'), ...Object.values(spec.credentialHeaders ?? {})],
    )
    return {
      data: parseBodyText(text),
      outcome: 'rate-limited',
      status: res.status,
      message: text,
      retryAfterMs: retryAfterMsFromHeader(res.headers.get('retry-after')),
    }
  }
  // Existence-probe semantics: 204 = present, 404 = absent. Resolve to an
  // explicit boolean BEFORE the generic success path (204 would return a null
  // body) and BEFORE the `!res.ok` throw (404 would surface as an error);
  // every other status keeps its normal handling and still fails loud.
  if (request.existenceCheck && (res.status === 204 || res.status === 404)) {
    return { data: { exists: res.status === 204 } }
  }
  if (!res.ok) {
    const text = redactCredentialText(
      boundedBytes?.toString('utf8') ?? await safeErrorText(res),
      inv.source.credentials,
      [getHeaderCI(headers, 'authorization'), ...Object.values(spec.credentialHeaders ?? {})],
    )
    const body = parseBodyText(text)
    if (spec.errorModel === 'google' && googleErrorClass(res.status, body)) {
      const operation = inv.capabilityName === '__test__' ? 'test' : inv.capabilityName
      throw classifyGoogleError(res.status, body, `${spec.kind} ${operation}`, inv.source.id)
    }
    const message = `${spec.kind} ${request.method} ${url.pathname} HTTP ${res.status}: ${text.slice(0, 300)}`
    if (spec.errorModel === 'meta') throw metaRefusal(message, res.status, body, inv.source.id)
    throw providerRefusal(message, googleErrorCodes(body))
  }
  if (request.responseBody === 'base64') {
    const bytes = boundedBytes ?? Buffer.from(await res.arrayBuffer())
    return { data: { base64: bytes.toString('base64'), contentType: res.headers.get('content-type') ?? undefined }, etag: res.headers.get('etag') ?? undefined }
  }
  const text = boundedBytes?.toString('utf8') ?? await res.text()
  // Most upstreams return JSON, but some return raw payloads (scrapers return
  // HTML/markdown/PDF). Parse JSON when we can; otherwise surface the raw text
  // under `{ raw }` rather than throwing on a successful 200.
  let data: unknown = null
  if (text) {
    try {
      data = JSON.parse(text) as unknown
    } catch {
      data = { raw: text }
    }
  }
  if (request.resultFromHeader) {
    const value = res.headers.get(request.resultFromHeader.header)
    if (!value) {
      throw new Error(
        `${spec.kind} ${request.method} ${url.pathname} response missing ${request.resultFromHeader.header} header`,
      )
    }
    data = { [request.resultFromHeader.field]: value }
  }
  return { data, etag: res.headers.get('etag') ?? undefined }
}

/**
 * A refusal `executeRestRequest` throws for a non-2xx answer no typed error
 * covers. Its message is unchanged: the status and the first 300 characters
 * of the redacted body. When the body names machine codes (a Google
 * `ErrorInfo.reason`, a Google Ads error code; see `googleErrorCodes`),
 * `reasons` holds them, at most five, and `reason` the first, the field a
 * host reads off a typed provider error (`ProviderHttpErrorInit.reason`).
 * Google puts those codes after its message, so the excerpt alone lost
 * `CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION` behind a long one. Neither field
 * carries any other text of the body.
 */
export type RestProviderRefusal = Error & {
  readonly reason?: string
  readonly reasons?: readonly string[]
}

function providerRefusal(message: string, codes: readonly string[]): RestProviderRefusal {
  const error = new Error(message)
  if (codes.length === 0) return error
  return Object.assign(error, { reason: codes[0]!, reasons: Object.freeze([...codes]) })
}

function serializeRequestBody(
  connectorKind: string,
  encoding: NonNullable<RestRequestSpec['bodyEncoding']>,
  body: unknown,
): string {
  if (encoding === 'json') return JSON.stringify(body)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error(`${connectorKind}: form request bodies require a flat object`)
  }
  const form = new URLSearchParams()
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined || value === null) continue
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new Error(`${connectorKind}: form field ${key} must be a scalar value`)
    }
    form.set(key, String(value))
  }
  return form.toString()
}

function resolveBaseUrl(
  baseUrl: RestConnectorSpec['baseUrl'],
  metadata: Record<string, unknown>,
  allowedBaseUrls?: readonly string[],
  allowedBaseUrlSuffixes?: readonly string[],
  requirePublicHttpsBaseUrl?: boolean,
): string {
  let resolved: string
  if (typeof baseUrl === 'string') {
    resolved = baseUrl
  } else {
    const value = metadata[baseUrl.metadataKey]
    if (typeof value === 'string' && value.trim()) {
      resolved = value
    } else if (baseUrl.fallback) {
      resolved = baseUrl.fallback
    } else {
      throw new Error(`missing metadata.${baseUrl.metadataKey} base URL`)
    }
  }
  const exactAllowed = allowedBaseUrls?.some((candidate) => sameUrl(candidate, resolved)) ?? false
  const suffixAllowed = allowedBaseUrlSuffixes?.some((suffix) => hasHttpsHostnameSuffix(resolved, suffix)) ?? false
  if ((allowedBaseUrls || allowedBaseUrlSuffixes) && !exactAllowed && !suffixAllowed) {
    throw new Error('connection base URL is not an allowed provider endpoint')
  }
  if (requirePublicHttpsBaseUrl && !isPublicHttpsUrl(resolved)) {
    throw new Error('connection base URL must be a public HTTPS endpoint')
  }
  return resolved
}

function isPublicHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password) return false
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal') ||
      hostname.endsWith('.home.arpa')
    ) {
      return false
    }
    if (isIP(hostname) === 4) return isPublicIpv4(hostname)
    if (isIP(hostname) === 6) return isPublicIpv6(hostname)
    return hostname.includes('.')
  } catch {
    return false
  }
}

function isPublicIpv4(hostname: string): boolean {
  const [first, second] = hostname.split('.').map(Number)
  if (first === 0 || first === 10 || first === 127 || first >= 224) return false
  if (first === 100 && second >= 64 && second <= 127) return false
  if (first === 169 && second === 254) return false
  if (first === 172 && second >= 16 && second <= 31) return false
  if (first === 192 && (second === 0 || second === 168)) return false
  if (first === 198 && (second === 18 || second === 19)) return false
  return true
}

function isPublicIpv6(hostname: string): boolean {
  const normalized = hostname.toLowerCase()
  return !(
    normalized === '::' ||
    normalized === '::1' ||
    normalized.startsWith('fc') ||
    normalized.startsWith('fd') ||
    /^fe[89ab]/.test(normalized) ||
    normalized.startsWith('ff') ||
    normalized.startsWith('::ffff:')
  )
}

function hasHttpsHostnameSuffix(value: string, suffix: string): boolean {
  try {
    const url = new URL(value)
    const normalized = suffix.toLowerCase()
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      !url.search &&
      !url.hash &&
      normalized.startsWith('.') &&
      url.hostname.toLowerCase().endsWith(normalized)
    )
  } catch {
    return false
  }
}

function sameUrl(left: string, right: string): boolean {
  try {
    return new URL(left).href === new URL(right).href
  } catch {
    return false
  }
}

function applyCredentials(
  headers: Record<string, string>,
  url: URL,
  placement: RestCredentialPlacement,
  credentials: ConnectorCredentials,
): void {
  const token = credentialToken(credentials)
  if (placement.kind === 'bearer') headers.authorization = `Bearer ${token}`
  if (placement.kind === 'authorization-by-auth') {
    const prefix = credentials.kind === 'oauth2'
      ? placement.oauth2Prefix ?? 'Bearer '
      : placement.apiKeyPrefix ?? ''
    headers.authorization = `${prefix}${token}`
  }
  if (placement.kind === 'basic-api-key') {
    headers.authorization = `Basic ${Buffer.from(`${token}:`).toString('base64')}`
  }
  if (placement.kind === 'header') {
    headers[placement.header] = `${placement.prefix ?? ''}${token}${placement.suffix ?? ''}`
  }
  if (placement.kind === 'query') url.searchParams.set(placement.parameter, token)
}

function readStructuredCredentials(
  credentials: ConnectorCredentials,
  fields: Readonly<Record<string, string>>,
): Record<string, string> {
  let values: Record<string, unknown>
  if (credentials.kind === 'custom') {
    values = credentials.values
  } else if (credentials.kind === 'api-key') {
    try {
      const parsed = JSON.parse(credentials.apiKey) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
      values = parsed as Record<string, unknown>
    } catch {
      throw new Error('structured credentials require a JSON object in the api-key field')
    }
  } else {
    throw new Error(`structured credentials require custom or api-key credentials, got ${credentials.kind}`)
  }
  return Object.fromEntries(Object.keys(fields).map((name) => {
    const value = values[name]
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`structured credentials are missing ${name}`)
    }
    return [name, value]
  }))
}

function credentialToken(credentials: ConnectorCredentials): string {
  if (credentials.kind === 'oauth2') {
    if (!credentials.accessToken.trim()) {
      throw new Error('declarative REST connectors require a non-empty OAuth access token')
    }
    return credentials.accessToken
  }
  if (credentials.kind === 'api-key') {
    if (!credentials.apiKey.trim()) {
      throw new Error('declarative REST connectors require a non-empty API key')
    }
    return credentials.apiKey
  }
  throw new Error(`declarative REST connectors require oauth2 or api-key credentials, got ${credentials.kind}`)
}

function redactCredentialText(
  text: string,
  credentials: ConnectorCredentials,
  additionalSecrets: Array<string | undefined> = [],
): string {
  const candidates = credentials.kind === 'oauth2'
    ? [credentials.accessToken, credentials.refreshToken]
    : credentials.kind === 'api-key'
      ? [credentials.apiKey, ...jsonStringValues(credentials.apiKey)]
      : credentials.kind === 'custom'
        ? Object.values(credentials.values)
      : []
  // Providers and reverse proxies sometimes echo only the credential portion
  // of an Authorization header. Redacting `Basic <base64>` as one string does
  // not hide a bare `<base64>` echo, so include both forms. The raw structured
  // fields above remain candidates because an upstream can echo those too.
  const authorizationSecrets = additionalSecrets.flatMap((secret) => {
    if (typeof secret !== 'string') return []
    if (secret.startsWith('OAuth ')) {
      return [secret, ...[...secret.matchAll(/oauth_(?:consumer_key|token|signature)="([^"]+)"/g)].map(match => match[1]!)]
    }
    const credential = secret.match(/^(?:Basic|Bearer)\s+(.+)$/i)?.[1]
    return credential ? [secret, credential] : [secret]
  })
  const secrets = [...candidates, ...authorizationSecrets].filter(
    (secret): secret is string => typeof secret === 'string' && secret.length > 0,
  )
  return [...new Set(secrets.flatMap(secret => [secret, encodeURIComponent(secret)]))].sort((a, b) => b.length - a.length).reduce<string>(
    (redacted, secret) => redacted.split(secret).join('[REDACTED]'),
    text,
  )
}

function jsonStringValues(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    return Object.values(parsed).filter((entry): entry is string => typeof entry === 'string')
  } catch {
    return []
  }
}

/** Region precedence for an AWS connection: the credential bundle wins, then
 *  connection `metadata.region`, then the adapter's declared default, then the
 *  AWS global default `us-east-1`. */
function resolveAwsRegion(
  bundle: AwsCredentialBundle,
  metadata: Record<string, unknown>,
  placement: { defaultRegion?: string },
): string {
  if (bundle.region) return bundle.region
  if (typeof metadata.region === 'string' && metadata.region.trim()) return metadata.region
  return placement.defaultRegion ?? 'us-east-1'
}

/** Resolve the effective AWS host: an explicit bundle `endpoint` (S3-compatible
 *  / LocalStack / custom partition) wins outright; otherwise substitute the
 *  region into the adapter's `{region}` host template. */
function applyRegionTemplate(baseUrl: string, region: string, endpoint?: string): string {
  if (endpoint) return endpoint
  return baseUrl.replace(/\{region\}/g, region)
}

/** Case-insensitive header lookup (header names are case-insensitive but the
 *  plain object we build is not). */
function getHeaderCI(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value
  }
  return undefined
}

/** Sign the request in place with SigV4 and attach the resulting AWS headers. */
function signAwsRequest(
  headers: Record<string, string>,
  url: URL,
  opts: { method: string; body: string; service: string; region: string; bundle: AwsCredentialBundle },
): void {
  // Re-serialize the query in AWS canonical form so the bytes on the wire match
  // what we sign. URLSearchParams uses form-encoding (space→'+'), which AWS would
  // canonicalize to %2B and reject; the canonical form emits %20 consistently.
  const canonicalSearch = canonicalizeAwsQuery(url.searchParams)
  url.search = canonicalSearch ? `?${canonicalSearch}` : ''
  // x-amz-content-sha256 is mandatory for S3 and signed by the AWS SDK for every
  // service, so always send + sign it. STS temp creds add x-amz-security-token.
  headers['x-amz-content-sha256'] = hashSha256Hex(opts.body)
  if (opts.bundle.sessionToken) headers['x-amz-security-token'] = opts.bundle.sessionToken
  const signed = signSigV4({
    method: opts.method,
    url,
    headers,
    body: opts.body,
    service: opts.service,
    region: opts.region,
    accessKeyId: opts.bundle.accessKeyId,
    secretAccessKey: opts.bundle.secretAccessKey,
    sessionToken: opts.bundle.sessionToken,
    amzDate: amzDateNow(),
  })
  headers['x-amz-date'] = signed.amzDate
  headers.authorization = signed.authorization
}

/**
 * `body: 'args'` splats the caller's arguments verbatim as the request body,
 * so it MUST use `args` — not the interpolation scope. The scope carries the
 * reserved `connection` namespace, and splatting that would post the
 * connection's metadata to the upstream on every `body: 'args'` connector.
 * Templated bodies (a string or object with `{placeholder}` fields) render
 * against the full scope, so they can reference `{connection.<field>}`.
 */
function resolveBody(
  body: RestRequestSpec['body'],
  args: Record<string, unknown>,
  scope: Record<string, unknown>,
  requiredArgs?: readonly string[],
): unknown {
  if (!body || body === 'args') return args
  return renderValue(body, scope, requiredArgs)
}

/** Conservative wait when the upstream throttles without saying for how long. */
const DEFAULT_RETRY_AFTER_MS = 60_000
/** Floor for an explicit `Retry-After`. `Retry-After: 0` is legal HTTP and is
 *  sometimes sent when a bucket has already refilled, but honouring it
 *  literally turns a throttle into a busy-loop against the upstream. */
const MIN_RETRY_AFTER_MS = 1_000

/** Parse a non-2xx body without throwing. Preserves the upstream's own JSON so
 *  a conflict can report real state; falls back to the raw text, matching how
 *  the success path handles non-JSON payloads. */
function parseBodyText(text: string): unknown {
  if (!text) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return { raw: text }
  }
}

/** `Retry-After` is either a seconds count or an HTTP-date. Absent or
 *  unparseable falls back to {@link DEFAULT_RETRY_AFTER_MS}; any parsed value
 *  is floored at {@link MIN_RETRY_AFTER_MS}. */
function retryAfterMsFromHeader(raw: string | null): number {
  if (typeof raw === 'string' && raw.trim()) {
    const seconds = Number(raw)
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.max(MIN_RETRY_AFTER_MS, Math.round(seconds * 1000))
    }
    const at = Date.parse(raw)
    if (Number.isFinite(at)) return Math.max(MIN_RETRY_AFTER_MS, at - Date.now())
  }
  return DEFAULT_RETRY_AFTER_MS
}

function renderScope(inv: ConnectorInvocation, credentialDefaults?: Record<string, unknown>): Record<string, unknown> {
  // The connection namespace is applied LAST so it cannot be shadowed by a
  // caller-supplied argument.
  //
  // This is a tenant boundary, not a naming convenience. `{connection.<field>}`
  // carries identifiers pinned when the user connected — QuickBooks' realmId,
  // a company/tenant id — and those decide WHOSE data a request reads. With
  // args spread last, an argument named `connection` redirected the request:
  // a connection pinned to realm 9341454792738105 could be driven to
  // `companyinfo/ATTACKER-REALM` while still presenting that connection's
  // OAuth token. Whether the upstream rejects it is not our boundary to
  // delegate; a value fixed at connect time must not be reachable from
  // per-call arguments, which on this path are model-authored.
  //
  // Safe for existing adapters: no capability template references a bare
  // `{connection}`, and Auth0's `connection` parameter — the only one so
  // named — travels through the `body: 'args'` splat, which resolves against
  // the raw arguments rather than this scope.
  // Credential-derived request defaults are explicitly allowlisted by the
  // caller (currently only the non-secret S3-compatible bucket). Arguments
  // override defaults, while connection metadata remains an unshadowable
  // namespace. Never spread a parsed credential object here: it contains the
  // signing secret and would make it reachable from declarative templates.
  return { ...credentialDefaults, ...inv.args, connection: inv.source.metadata }
}

function renderHeaders(
  headers: Record<string, string>,
  args: Record<string, unknown>,
  rawExact = false,
  requiredArgs?: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    const exact = value.match(/^\{([a-zA-Z0-9_.-]+)\}$/)
    if (exact) {
      const resolved = readPath(args, exact[1])
      if (resolved === undefined || resolved === null) {
        if (rawExact || requiredArgs?.includes(exact[1])) {
          throw new Error(`missing required argument: ${exact[1]}`)
        }
        continue
      }
      out[key] = rawExact
        ? String(resolved)
        : encodeURIComponent(String(resolved))
      continue
    }
    out[key] = interpolate(value, args)
  }
  return out
}

function renderObject(
  input: Record<string, unknown>,
  args: Record<string, unknown>,
  requiredArgs?: readonly string[],
): Record<string, unknown> {
  // Dynamic JSON labels are data, including names such as __proto__.
  const out: Record<string, unknown> = Object.create(null)
  for (const [templateKey, value] of Object.entries(input)) {
    const key = templateKey.replace(/\{([a-zA-Z0-9_.-]+)\}/g,
      (_match, path: string) => String(readRequiredPath(args, path)))
    // A body field whose value is exactly `{placeholder}` is OPTIONAL unless the
    // placeholder is named in the capability's JSON-Schema `required` list:
    //   required → throw on absence (fail fast, preserves existing behavior),
    //   optional → drop the key (mirrors how query params already behave).
    // This stops every enumerated optional body field from becoming de-facto
    // mandatory just because it appears as a `{field}` placeholder.
    if (typeof value === 'string') {
      const exact = value.match(/^\{([a-zA-Z0-9_.-]+)\}$/)
      if (exact) {
        const name = exact[1]
        const resolved = readPath(args, name)
        if (resolved === undefined || resolved === null) {
          if (requiredArgs?.includes(name)) {
            throw new Error(`missing required argument: ${name}`)
          }
          continue
        }
        out[key] = resolved
        continue
      }
    }
    out[key] = renderValue(value, args, requiredArgs)
  }
  return out
}

function renderValue(value: unknown, args: Record<string, unknown>, requiredArgs?: readonly string[]): unknown {
  if (typeof value === 'string') {
    const exact = value.match(/^\{([a-zA-Z0-9_.-]+)\}$/)
    if (exact) return readRequiredPath(args, exact[1])
    return interpolate(value, args)
  }
  // Recurse into arrays and nested objects so declarative adapters that pass
  // structured request bodies (e.g. JSON:API envelopes, multi-line-item
  // payloads) get their placeholders interpolated, not left as literal
  // "{amount}" strings. Required by billplz/emailit/lemon-squeezy adds.
  if (Array.isArray(value)) {
    return value.map((entry) => renderValue(entry, args, requiredArgs))
  }
  if (value && typeof value === 'object') {
    return renderObject(value as Record<string, unknown>, args, requiredArgs)
  }
  return value
}

function renderQueryValue(value: unknown, args: Record<string, unknown>): unknown {
  if (typeof value !== 'string') return value
  const exact = value.match(/^\{([a-zA-Z0-9_.-]+)\}$/)
  if (exact) return readPath(args, exact[1])
  try {
    return interpolate(value, args)
  } catch {
    return undefined
  }
}

function interpolate(template: string, args: Record<string, unknown>, pathSegmentParameters?: readonly string[]): string {
  return template.replace(/\{([a-zA-Z0-9_.-]+)\}/g, (_match, key: string) => {
    const value = readPath(args, key)
    if (value === undefined || value === null) {
      throw new Error(`missing required argument: ${key}`)
    }
    if (pathSegmentParameters?.includes(key)) {
      const segments = String(value).split('/')
      if (segments.some(segment => segment === '.' || segment === '..')) {
        throw new Error('invalid path argument: dot segment')
      }
      return segments.map(segment => encodeURIComponent(segment).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)).join('/')
    }
    return encodeURIComponent(String(value))
  })
}

function readRequiredPath(input: unknown, path: string): unknown {
  const value = readPath(input, path)
  if (value === undefined || value === null) throw new Error(`missing required argument: ${path}`)
  return value
}

function readPath(input: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((value, part) => {
    if (value && typeof value === 'object' && part in value) {
      return (value as Record<string, unknown>)[part]
    }
    return undefined
  }, input)
}

async function safeErrorText(res: Response): Promise<string> {
  return (await res.text().catch(() => res.statusText)) || res.statusText
}

/** Prevent a provider response from allocating beyond an operation's declared budget. */
async function readBoundedResponse(response: Response, maximum: number): Promise<Buffer> {
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new Error('invalid response byte limit')
  const declared = response.headers.get('content-length')
  if (declared !== null && Number(declared) > maximum) {
    await response.body?.cancel()
    throw new Error(`provider response exceeds ${maximum} byte limit`)
  }
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const result = await reader.read()
      if (result.done) break
      size += result.value.byteLength
      if (size > maximum) {
        await reader.cancel()
        throw new Error(`provider response exceeds ${maximum} byte limit`)
      }
      chunks.push(result.value)
    }
    return Buffer.concat(chunks, size)
  } finally {
    reader.releaseLock()
  }
}
