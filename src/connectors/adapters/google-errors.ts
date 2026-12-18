/**
 * Google API error classification.
 *
 * Google's JSON APIs collapse several very different failure modes onto HTTP
 * 403: a credential that's actually been revoked, a project whose API isn't
 * enabled (`accessNotConfigured`), a missing OAuth scope
 * (`insufficientPermissions`), AND a daily/per-user quota throttle
 * (`dailyLimitExceeded` — Gmail/Calendar surface quota as 403, not 429). The
 * actionable signal is the body's `error.errors[0].reason` (or the top-level
 * `error.status`), NOT the status code.
 *
 * Reading the body BEFORE deciding it's a credential failure is the whole
 * point: it lets the platform route config/permission 403s to "fix the
 * project/scope" and quota 403s to rate-limited, instead of flipping the hub
 * connection to `reconnect_required` (an unresolvable loop — reconnecting can't
 * enable an API or refill a quota window).
 *
 * The returned typed errors (`CredentialsExpired` / `ProviderConfigError` /
 * `ProviderRateLimited`) carry structured `{status, reason, body}` so the
 * reason survives to the platform classifier, and their messages embed the
 * status (+ "rate limit" for quota) so a platform that only inspects the
 * message string still classifies correctly.
 *
 * Google's error model, in the order a body is read here:
 *   - `error.details[]` `google.rpc.ErrorInfo.reason`, the machine-readable
 *     identifier of the error (AIP-193, https://google.aip.dev/193). For the
 *     `googleapis.com` domain its values are the `google.api.ErrorReason` enum
 *     (https://github.com/googleapis/googleapis/blob/master/google/api/error_reason.proto),
 *     such as `SERVICE_DISABLED`, `ACCESS_TOKEN_SCOPE_INSUFFICIENT`,
 *     `API_KEY_INVALID` or `RATE_LIMIT_EXCEEDED`;
 *   - the legacy `error.errors[].reason` older APIs still send beside it, such
 *     as Gmail's `authError` and `rateLimitExceeded`
 *     (https://developers.google.com/workspace/gmail/api/guides/handle-errors)
 *     or YouTube's `quotaExceeded`
 *     (https://developers.google.com/youtube/data/reference/rest/v3/errors);
 *   - `error.status`, the canonical code the HTTP status maps to
 *     (UNAUTHENTICATED 401, PERMISSION_DENIED 403, RESOURCE_EXHAUSTED 429).
 */

import {
  CredentialsExpired,
  ProviderConfigError,
  ProviderRateLimited,
  ProviderRequestError,
} from '../types.js'

/** Shape of a Google JSON API error envelope. */
interface GoogleErrorEnvelope {
  error?: {
    code?: number
    status?: string
    message?: string
    errors?: Array<{ reason?: string; message?: string; domain?: string }>
  }
}

// Reason vocabularies (compared lowercased): legacy `errors[].reason` values,
// canonical `error.status` codes, and the `google.api.ErrorReason` values of
// ErrorInfo (error_reason.proto, linked above).
//
// Only a credential that can never work again is `auth`: reconnecting is the
// one fix, so it is the one class that sends a connection to reconnect. From
// ErrorReason: ACCESS_TOKEN_EXPIRED, API_KEY_INVALID ("bad format, cannot be
// found, or has been expired"), ACCOUNT_STATE_INVALID (the token's account is
// disabled or deleted) and CREDENTIALS_MISSING.
const AUTH_REASONS = new Set([
  'autherror',
  'authenticationerror',
  'invalidcredentials',
  'invalid_grant',
  'invalidgrant',
  'unauthorized',
  'unauthenticated',
  'logindenied',
  'access_token_expired',
  'api_key_invalid',
  'account_state_invalid',
  'credentials_missing',
])
// A refusal a reconnect cannot fix: the Cloud project, its billing, a key's
// restrictions, an administrator's policy, or a scope the grant lacks.
const CONFIG_REASONS = new Set([
  'accessnotconfigured',
  'insufficientpermissions',
  'insufficientscopes',
  'forbidden',
  'permissiondenied',
  'permission_denied',
  'ssorequired',
  'service_disabled',
  'billing_disabled',
  'access_token_scope_insufficient',
  'api_key_service_blocked',
  'api_key_http_referrer_blocked',
  'api_key_ip_address_blocked',
  'api_key_android_app_blocked',
  'api_key_ios_app_blocked',
  'user_project_denied',
  'consumer_suspended',
  'consumer_invalid',
  'user_blocked_by_admin',
  'iam_permission_denied',
])
// Compute Engine answers a rate quota with HTTP 403 RATE_LIMIT_EXCEEDED
// (https://docs.cloud.google.com/docs/quotas/troubleshoot), so a quota reason
// outranks the 403 it arrives with.
const QUOTA_REASONS = new Set([
  'ratelimitexceeded',
  'userratelimitexceeded',
  'userratelimitexceededunreg',
  'dailylimitexceeded',
  'quotaexceeded',
  'resourceexhausted',
  'resource_exhausted',
  'rate_limit_exceeded',
  'resource_quota_exceeded',
])

/** Why a Google call failed: `auth` a dead credential (a reconnect fixes it),
 *  `config` a permission, project or account setup (a reconnect does not),
 *  `quota` a limit, `request` the request itself named something the
 *  account cannot reach (the caller fixes it). */
export type GoogleErrorClass = 'auth' | 'config' | 'quota' | 'request'

/**
 * Google Ads' AuthenticationError codes, by who fixes them. Google Ads answers
 * many of them with HTTP 401 (status UNAUTHENTICATED) while the token is
 * alive: CUSTOMER_NOT_FOUND names a customer id in the request, NOT_ADS_USER
 * a login without access to Google Ads. Only the first group is a dead token.
 * https://developers.google.com/google-ads/api/reference/rpc/v25/AuthenticationErrorEnum.AuthenticationError
 * https://developers.google.com/google-ads/api/docs/common-errors
 *
 * - `auth`: the token expired, is invalid, revoked or disabled, or its Google
 *   account is gone or failed authentication. Refreshing, then reconnecting,
 *   fixes it.
 * - `request`: the call named no customer, an invalid customer id or user id,
 *   or a customer this login cannot find. The caller fixes the request.
 * - `config`: the login is no Google Ads user, is not the Ads user of the
 *   account, or lacks the 2-Step Verification or Advanced Protection the
 *   account requires; or the platform's Cloud organization is not approved or
 *   recognised, or the request's OAuth header is malformed. The owner or the
 *   platform's operator fixes it; the token works.
 *
 * AUTHENTICATION_ERROR, the generic code, is left to the status: a 401 stays
 * `auth`. AuthorizationError codes arrive with 403, which is `config` already.
 */
const GOOGLE_ADS_CODE_CLASSES: ReadonlyMap<string, GoogleErrorClass> = new Map([
  ...[
    'OAUTH_TOKEN_EXPIRED',
    'OAUTH_TOKEN_INVALID',
    'OAUTH_TOKEN_REVOKED',
    'OAUTH_TOKEN_DISABLED',
    'GOOGLE_ACCOUNT_COOKIE_INVALID',
    'GOOGLE_ACCOUNT_DELETED',
    'GOOGLE_ACCOUNT_AUTHENTICATION_FAILED',
  ].map((code) => [code, 'auth'] as const),
  ...[
    'CUSTOMER_NOT_FOUND',
    'CLIENT_CUSTOMER_ID_INVALID',
    'CLIENT_CUSTOMER_ID_IS_REQUIRED',
    'USER_ID_INVALID',
  ].map((code) => [code, 'request'] as const),
  ...[
    'NOT_ADS_USER',
    'GOOGLE_ACCOUNT_USER_AND_ADS_USER_MISMATCH',
    'TWO_STEP_VERIFICATION_NOT_ENROLLED',
    'ADVANCED_PROTECTION_NOT_ENROLLED',
    'ORGANIZATION_NOT_APPROVED',
    'ORGANIZATION_NOT_RECOGNIZED',
    'DEVELOPER_TOKEN_INVALID',
    'OAUTH_TOKEN_HEADER_INVALID',
  ].map((code) => [code, 'config'] as const),
])

/** The class of a Google Ads AuthenticationError code, matched exactly as
 *  Google names it ({@link GOOGLE_ADS_CODE_CLASSES}), or undefined. */
export function googleAdsErrorClass(code: string | undefined): GoogleErrorClass | undefined {
  return code === undefined ? undefined : GOOGLE_ADS_CODE_CLASSES.get(code)
}

/** Extract the most specific reason token from a Google error body:
 *  `error.errors[0].reason`, else the top-level `error.status`. */
export function googleErrorReason(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined
  const error = (body as GoogleErrorEnvelope).error
  if (!error || typeof error !== 'object') return undefined
  const fromErrors = error.errors?.find(
    (entry) => typeof entry?.reason === 'string' && entry.reason.length > 0,
  )?.reason
  if (fromErrors) return fromErrors
  if (typeof error.status === 'string' && error.status.length > 0) {
    return error.status
  }
  return undefined
}

/** The shape every code read by {@link googleErrorCodes} must have. AIP-193
 *  holds `ErrorInfo.reason` to `[A-Z][A-Z0-9_]+[A-Z0-9]` and at most 63
 *  characters (https://google.aip.dev/193), and Google Ads error codes are
 *  enum names such as `CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION`. The leading
 *  letter keeps out an all-digit project number or customer id; a message, a
 *  resource name or an email address fails on its lowercase or punctuation. */
const GOOGLE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,61}[A-Z0-9]$/
/** The most codes {@link googleErrorCodes} returns for one refusal. */
const GOOGLE_ERROR_CODE_LIMIT = 5
const ERROR_INFO_TYPE = 'type.googleapis.com/google.rpc.ErrorInfo'
const GOOGLE_ADS_FAILURE_TYPE = /^type\.googleapis\.com\/google\.ads\.googleads\.v\d+\.errors\.GoogleAdsFailure$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The machine codes a Google error body names, in the order it names them:
 * the `reason` of each `google.rpc.ErrorInfo` in `error.details`
 * (https://google.aip.dev/193), and each value of
 * each error's `errorCode` in a Google Ads `GoogleAdsFailure` detail, such as
 * `authorizationError: CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION`
 * (https://developers.google.com/google-ads/api/docs/best-practices/understand-api-errors).
 *
 * Google puts these after the message, so a refusal quoted as a short excerpt
 * of its body loses them. Only code-shaped values are kept
 * ({@link GOOGLE_ERROR_CODE}), each once, at most
 * {@link GOOGLE_ERROR_CODE_LIMIT}: never a message, metadata, a request id or
 * any other text of the body.
 */
export function googleErrorCodes(body: unknown): string[] {
  const codes = new Set<string>()
  const add = (value: unknown) => {
    if (codes.size < GOOGLE_ERROR_CODE_LIMIT && typeof value === 'string' && GOOGLE_ERROR_CODE.test(value)) {
      codes.add(value)
    }
  }
  const error = isRecord(body) ? body.error : undefined
  const details = isRecord(error) && Array.isArray(error.details) ? error.details : []
  for (const detail of details) {
    if (!isRecord(detail)) continue
    const type = detail['@type']
    if (type === ERROR_INFO_TYPE) {
      add(detail.reason)
    } else if (typeof type === 'string' && GOOGLE_ADS_FAILURE_TYPE.test(type) && Array.isArray(detail.errors)) {
      for (const failure of detail.errors) {
        if (isRecord(failure) && isRecord(failure.errorCode)) Object.values(failure.errorCode).forEach(add)
      }
    }
  }
  return [...codes]
}

/** Map a Google reason token to its failure class, or undefined if unknown. */
export function classifyGoogleReason(
  reason: string | undefined,
): GoogleErrorClass | undefined {
  if (!reason) return undefined
  const key = reason.toLowerCase()
  if (QUOTA_REASONS.has(key)) return 'quota'
  if (AUTH_REASONS.has(key)) return 'auth'
  if (CONFIG_REASONS.has(key)) return 'config'
  return undefined
}

function stringifyBody(body: unknown): string {
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? {})
  return text.slice(0, 200)
}

/** Every reason a Google error body gives, most specific first: its ErrorInfo
 *  and Google Ads codes ({@link googleErrorCodes}), then the first legacy
 *  `errors[].reason`, then `error.status`. */
function googleReasons(body: unknown): string[] {
  const error: Record<string, unknown> = isRecord(body) && isRecord(body.error) ? body.error : {}
  const entries: unknown[] = Array.isArray(error.errors) ? error.errors : []
  const candidates = [
    ...googleErrorCodes(body),
    entries.map((entry) => (isRecord(entry) ? entry.reason : undefined)).find(isReason),
    error.status,
  ]
  return [...new Set(candidates.filter(isReason))]
}

function isReason(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/**
 * Why a Google API call failed, or undefined when neither its body nor its
 * status names a credential, permission or quota failure. The most specific
 * reason {@link classifyGoogleReason} recognises decides, ahead of the bare
 * status, because Google overloads 403 for quota and permission alike:
 *
 *   0. Google Ads AuthenticationError code → its class, at any status
 *   1. quota reason  | 429      → 'quota'
 *   2. auth reason   | bare 401 → 'auth' (reconnect fixes it)
 *   3. config reason | bare 403 → 'config' (reconnect can't fix it)
 *
 * So a 403 is never 'auth' unless Google names a dead credential, and a 400
 * naming one (`API_KEY_INVALID`) is. A Google Ads code outranks the 401 and
 * the UNAUTHENTICATED status it arrives with ({@link googleAdsErrorClass}):
 * Google Ads answers 401 for a customer id it cannot find, with the token
 * alive, and only its code says so.
 */
export function googleErrorClass(status: number, body: unknown): GoogleErrorClass | undefined {
  return failureClass(status, googleReasons(body))
}

function failureClass(status: number, reasons: readonly string[]): GoogleErrorClass | undefined {
  const ads = reasons.map(googleAdsErrorClass).find((cls) => cls !== undefined)
  if (ads) return ads
  const named = reasons.map(classifyGoogleReason).find((cls) => cls !== undefined)
  if (named === 'quota' || status === 429) return 'quota'
  if (named === 'auth' || status === 401) return 'auth'
  if (named === 'config' || status === 403) return 'config'
  return undefined
}

/**
 * Turn a Google API failure (status + parsed body) into the typed error that
 * reflects WHY it failed, as {@link googleErrorClass} decides:
 *
 *   'quota'      → ProviderRateLimited
 *   'auth'       → CredentialsExpired (reconnect fixes it)
 *   'config'     → ProviderConfigError (reconnect can't fix it)
 *   'request'    → ProviderRequestError (the caller fixes the request)
 *   unclassified → generic Error (status + body snippet)
 *
 * `reason` is the most specific code the body gives, an ErrorInfo reason
 * such as `SERVICE_DISABLED` ahead of the `PERMISSION_DENIED` status it
 * arrives with, so a host can tell an API to enable from a scope to grant.
 * `reasons` lists every code the body names ({@link googleErrorCodes}), so a
 * host finds the one it acts on wherever Google lists it.
 */
export function classifyGoogleError(
  status: number,
  body: unknown,
  context: string,
  dataSourceId: string,
): Error {
  const reasons = googleReasons(body)
  const cls = failureClass(status, reasons)
  const reason = reasons[0]
  const init = { status, reason, reasons: googleErrorCodes(body), body }
  const suffix = reason ? `: ${reason}` : ''

  if (cls === 'request') {
    return new ProviderRequestError(
      `${context} refused the request (${status})${suffix}`,
      dataSourceId,
      init,
    )
  }
  if (cls === 'quota') {
    return new ProviderRateLimited(
      `${context} rate limit (${status})${suffix}`,
      dataSourceId,
      init,
    )
  }
  if (cls === 'auth') {
    return new CredentialsExpired(
      `${context} rejected token (${status})${suffix}`,
      dataSourceId,
      init,
    )
  }
  if (cls === 'config') {
    return new ProviderConfigError(
      `${context} permission/config error (${status})${suffix}`,
      dataSourceId,
      init,
    )
  }
  return new Error(`${context} ${status}: ${stringifyBody(body)}`)
}

/**
 * Read a non-OK Google API Response and return the typed error reflecting why
 * it failed, reading the provider error body BEFORE classifying. The body is
 * consumed exactly once (as text, then JSON-parsed) so the caller must only
 * invoke this after confirming `!res.ok`. `context` carries the capability for
 * the message (e.g. `"gmail list_messages"`); `dataSourceId` threads onto the
 * credential errors so the hub can identify the connection.
 */
export async function googleApiError(
  res: Response,
  context: string,
  dataSourceId: string,
): Promise<Error> {
  const body = await readErrorBody(res)
  return classifyGoogleError(res.status, body, context, dataSourceId)
}

/** Human-readable reason for a connector `test()` result on a non-OK response.
 *  Mirrors `classifyGoogleError`'s routing but only says "reconnect required"
 *  for a true credential failure — a config/quota 403 gets actionable text
 *  instead of a misleading reconnect prompt. */
export function googleTestFailureReason(
  status: number,
  body: unknown,
  provider: string,
): string {
  const reasons = googleReasons(body)
  const cls = failureClass(status, reasons)
  const detail = reasons[0] ? `, ${reasons[0]}` : ''
  if (cls === 'request') {
    return `${provider} refused the request (${status}${detail}) — check what it names`
  }
  if (cls === 'quota') {
    return `${provider} rate limit (${status}${detail}) — retry later`
  }
  if (cls === 'auth') {
    return `${provider} rejected token (${status}${detail}) — reconnect required`
  }
  if (cls === 'config') {
    return `${provider} permission/config error (${status}${detail}) — check the API is enabled and scopes are granted`
  }
  return `${provider} returned ${status}`
}

async function readErrorBody(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '')
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}
