import { describe, expect, it } from 'vitest'
import {
  classifyGoogleError,
  classifyGoogleReason,
  CredentialsExpired,
  googleAdsErrorClass,
  googleApiError,
  googleErrorClass,
  googleErrorReason,
  googleTestFailureReason,
  ProviderConfigError,
  ProviderRateLimited,
  ProviderRequestError,
} from '../src/connectors/index'

/** A Google Ads failure naming `codes` under `kind`, as Google Ads sends one
 *  (https://developers.google.com/google-ads/api/docs/best-practices/understand-api-errors). */
function adsFailure(code: number, status: string, kind: string, ...codes: string[]) {
  return {
    error: {
      code, status, message: 'msg',
      details: [{
        '@type': 'type.googleapis.com/google.ads.googleads.v25.errors.GoogleAdsFailure',
        errors: codes.map((value) => ({ errorCode: { [kind]: value }, message: 'msg' })),
      }],
    },
  }
}

/** A Google JSON API error envelope. */
function envelope(code: number, status: string, reason: string, message = 'msg') {
  return {
    error: { code, status, message, errors: [{ reason, message, domain: 'global' }] },
  }
}

describe('classifyGoogleError', () => {
  it('bare 401 → CredentialsExpired (reconnect)', () => {
    const err = classifyGoogleError(401, undefined, 'gmail list_messages', 'src_1')
    expect(err).toBeInstanceOf(CredentialsExpired)
    expect(err).toMatchObject({ name: 'CredentialsExpired', status: 401, dataSourceId: 'src_1' })
  })

  it('bare 403 (no reason) → ProviderConfigError, NOT a credential failure', () => {
    const err = classifyGoogleError(403, 'forbidden', 'gmail send', 'src_1')
    expect(err).toBeInstanceOf(ProviderConfigError)
    expect(err).not.toBeInstanceOf(CredentialsExpired)
    expect(err).toMatchObject({ name: 'ProviderConfigError', status: 403 })
  })

  it('403 accessNotConfigured → ProviderConfigError carrying the reason + body', () => {
    const body = envelope(403, 'PERMISSION_DENIED', 'accessNotConfigured')
    const err = classifyGoogleError(403, body, 'gmail list_messages', 'src_1') as ProviderConfigError
    expect(err.name).toBe('ProviderConfigError')
    expect(err.reason).toBe('accessNotConfigured')
    expect(err.body).toBe(body)
    expect(err.message).toContain('accessNotConfigured')
  })

  it('403 insufficientPermissions → ProviderConfigError', () => {
    const err = classifyGoogleError(403, envelope(403, 'PERMISSION_DENIED', 'insufficientPermissions'), 'x', 's')
    expect(err).toBeInstanceOf(ProviderConfigError)
  })

  it('403 with only a top-level PERMISSION_DENIED status → ProviderConfigError', () => {
    const body = { error: { code: 403, status: 'PERMISSION_DENIED', message: 'denied' } }
    expect(classifyGoogleError(403, body, 'x', 's')).toBeInstanceOf(ProviderConfigError)
  })

  it.each(['dailyLimitExceeded', 'rateLimitExceeded', 'userRateLimitExceeded'])(
    '403 %s → ProviderRateLimited (quota, not auth) with a "rate limit" message',
    (reason) => {
      const err = classifyGoogleError(403, envelope(403, 'RESOURCE_EXHAUSTED', reason), 'gmail list_messages', 's') as ProviderRateLimited
      expect(err).toBeInstanceOf(ProviderRateLimited)
      expect(err.reason).toBe(reason)
      expect(err.message.toLowerCase()).toContain('rate limit')
    },
  )

  it.each(['authError', 'invalidCredentials', 'invalid_grant'])(
    '403 with a true-credential reason %s → CredentialsExpired (reconnect)',
    (reason) => {
      expect(classifyGoogleError(403, envelope(403, 'PERMISSION_DENIED', reason), 'x', 's')).toBeInstanceOf(CredentialsExpired)
    },
  )

  it('429 → ProviderRateLimited', () => {
    expect(classifyGoogleError(429, undefined, 'x', 's')).toBeInstanceOf(ProviderRateLimited)
  })

  // Precedence on a 401 with a conflicting reason: quota is matched first, then
  // the 401 status, so the routing is order-sensitive — pin it so a reorder of
  // the guard chain fails a test rather than silently flipping the class.
  it('401 + quota reason → ProviderRateLimited (quota beats the 401 status)', () => {
    expect(classifyGoogleError(401, envelope(401, 'RESOURCE_EXHAUSTED', 'dailyLimitExceeded'), 'x', 's')).toBeInstanceOf(ProviderRateLimited)
  })

  it('401 + config reason → CredentialsExpired (the 401 status beats a config reason)', () => {
    expect(classifyGoogleError(401, envelope(401, 'PERMISSION_DENIED', 'insufficientPermissions'), 'x', 's')).toBeInstanceOf(CredentialsExpired)
  })

  it('carries the ErrorInfo reason ahead of the legacy reason and the status', () => {
    const body = {
      error: {
        code: 403,
        message: 'Google Tasks API has not been used in project 123456789012 before or it is disabled.',
        errors: [{ message: 'Access Not Configured.', domain: 'usageLimits', reason: 'accessNotConfigured' }],
        status: 'PERMISSION_DENIED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com' }],
      },
    }
    const err = classifyGoogleError(403, body, 'google-tasks tasklists.list', 's') as ProviderConfigError
    expect(err).toBeInstanceOf(ProviderConfigError)
    expect(err.reason).toBe('SERVICE_DISABLED')
    expect(err.message).toBe('google-tasks tasklists.list permission/config error (403): SERVICE_DISABLED')
  })

  it('a quota ErrorInfo outranks the PERMISSION_DENIED status of its 403', () => {
    const body = {
      error: {
        code: 403,
        status: 'PERMISSION_DENIED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'RATE_LIMIT_EXCEEDED', domain: 'googleapis.com' }],
      },
    }
    expect(classifyGoogleError(403, body, 'x', 's')).toBeInstanceOf(ProviderRateLimited)
  })

  it('a 400 naming an invalid API key → CredentialsExpired', () => {
    const body = {
      error: {
        code: 400,
        status: 'INVALID_ARGUMENT',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID', domain: 'googleapis.com' }],
      },
    }
    expect(classifyGoogleError(400, body, 'x', 's')).toMatchObject({ name: 'CredentialsExpired', status: 400, reason: 'API_KEY_INVALID' })
  })

  it('a 400 naming no credential, permission or quota reason stays a generic Error', () => {
    const err = classifyGoogleError(400, { error: { code: 400, status: 'INVALID_ARGUMENT' } }, 'x', 's')
    expect(err).not.toBeInstanceOf(CredentialsExpired)
    expect(err).not.toBeInstanceOf(ProviderConfigError)
    expect(err).not.toBeInstanceOf(ProviderRateLimited)
  })

  it('non-auth status (500) → generic Error, not a typed provider error', () => {
    const err = classifyGoogleError(500, 'boom', 'gmail send', 's')
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(CredentialsExpired)
    expect(err).not.toBeInstanceOf(ProviderConfigError)
    expect(err).not.toBeInstanceOf(ProviderRateLimited)
    expect(err.message).toContain('500')
  })
})

describe('googleErrorReason', () => {
  it('prefers errors[0].reason', () => {
    expect(googleErrorReason(envelope(403, 'PERMISSION_DENIED', 'accessNotConfigured'))).toBe('accessNotConfigured')
  })
  it('falls back to top-level error.status', () => {
    expect(googleErrorReason({ error: { code: 403, status: 'PERMISSION_DENIED' } })).toBe('PERMISSION_DENIED')
  })
  it('returns undefined for non-envelope bodies', () => {
    expect(googleErrorReason('forbidden')).toBeUndefined()
    expect(googleErrorReason(undefined)).toBeUndefined()
    expect(googleErrorReason({ nope: true })).toBeUndefined()
  })
})

describe('classifyGoogleReason', () => {
  it.each([
    ['accessNotConfigured', 'config'],
    ['insufficientPermissions', 'config'],
    ['PERMISSION_DENIED', 'config'],
    ['dailyLimitExceeded', 'quota'],
    ['rateLimitExceeded', 'quota'],
    ['authError', 'auth'],
    ['invalid_grant', 'auth'],
    ['unknownReason', undefined],
    // google.api.ErrorReason values of ErrorInfo (error_reason.proto)
    ['ACCESS_TOKEN_EXPIRED', 'auth'],
    ['API_KEY_INVALID', 'auth'],
    ['ACCOUNT_STATE_INVALID', 'auth'],
    ['CREDENTIALS_MISSING', 'auth'],
    ['SERVICE_DISABLED', 'config'],
    ['BILLING_DISABLED', 'config'],
    ['ACCESS_TOKEN_SCOPE_INSUFFICIENT', 'config'],
    ['API_KEY_SERVICE_BLOCKED', 'config'],
    ['IAM_PERMISSION_DENIED', 'config'],
    ['RATE_LIMIT_EXCEEDED', 'quota'],
    ['RESOURCE_QUOTA_EXCEEDED', 'quota'],
    ['CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION', undefined],
  ])('maps %s → %s', (reason, expected) => {
    expect(classifyGoogleReason(reason)).toBe(expected)
  })
})

describe('googleErrorClass', () => {
  it.each([
    [401, undefined, 'auth'],
    [403, undefined, 'config'],
    [429, undefined, 'quota'],
    [400, undefined, undefined],
    [500, 'boom', undefined],
    [403, envelope(403, 'PERMISSION_DENIED', 'dailyLimitExceeded'), 'quota'],
    [403, envelope(403, 'PERMISSION_DENIED', 'authError'), 'auth'],
    [401, envelope(401, 'PERMISSION_DENIED', 'insufficientPermissions'), 'auth'],
  ] as const)('HTTP %i with %j → %s', (status, body, expected) => {
    expect(googleErrorClass(status, body)).toBe(expected)
  })
})

describe('googleApiError (reads the Response body before classifying)', () => {
  it('a JSON 403 accessNotConfigured body → ProviderConfigError + reason', async () => {
    const res = new Response(JSON.stringify(envelope(403, 'PERMISSION_DENIED', 'accessNotConfigured')), { status: 403 })
    const err = (await googleApiError(res, 'gmail list_messages', 's')) as ProviderConfigError
    expect(err).toBeInstanceOf(ProviderConfigError)
    expect(err.reason).toBe('accessNotConfigured')
  })
  it('a JSON 403 dailyLimitExceeded body → ProviderRateLimited', async () => {
    const res = new Response(JSON.stringify(envelope(403, 'RESOURCE_EXHAUSTED', 'dailyLimitExceeded')), { status: 403 })
    expect(await googleApiError(res, 'x', 's')).toBeInstanceOf(ProviderRateLimited)
  })
  it('a non-JSON 403 body → bare 403 ProviderConfigError', async () => {
    const res = new Response('forbidden', { status: 403 })
    expect(await googleApiError(res, 'x', 's')).toBeInstanceOf(ProviderConfigError)
  })
})

describe('googleTestFailureReason', () => {
  it('401 → reconnect required', () => {
    expect(googleTestFailureReason(401, undefined, 'Gmail')).toMatch(/reconnect required/i)
  })
  it('config 403 → NOT reconnect; points at API/scopes', () => {
    const reason = googleTestFailureReason(403, envelope(403, 'PERMISSION_DENIED', 'accessNotConfigured'), 'Gmail')
    expect(reason).not.toMatch(/reconnect/i)
    expect(reason).toMatch(/API|scope/i)
  })
  it('quota 403 → retry later, NOT reconnect', () => {
    const reason = googleTestFailureReason(403, envelope(403, 'RESOURCE_EXHAUSTED', 'dailyLimitExceeded'), 'Gmail')
    expect(reason).not.toMatch(/reconnect/i)
    expect(reason).toMatch(/retry later/i)
  })
})

describe('Google Ads AuthenticationError codes', () => {
  it.each([
    ['OAUTH_TOKEN_EXPIRED', 'auth'],
    ['OAUTH_TOKEN_INVALID', 'auth'],
    ['OAUTH_TOKEN_REVOKED', 'auth'],
    ['OAUTH_TOKEN_DISABLED', 'auth'],
    ['GOOGLE_ACCOUNT_COOKIE_INVALID', 'auth'],
    ['GOOGLE_ACCOUNT_DELETED', 'auth'],
    ['GOOGLE_ACCOUNT_AUTHENTICATION_FAILED', 'auth'],
    ['CUSTOMER_NOT_FOUND', 'request'],
    ['CLIENT_CUSTOMER_ID_INVALID', 'request'],
    ['CLIENT_CUSTOMER_ID_IS_REQUIRED', 'request'],
    ['USER_ID_INVALID', 'request'],
    ['NOT_ADS_USER', 'config'],
    ['GOOGLE_ACCOUNT_USER_AND_ADS_USER_MISMATCH', 'config'],
    ['TWO_STEP_VERIFICATION_NOT_ENROLLED', 'config'],
    ['ADVANCED_PROTECTION_NOT_ENROLLED', 'config'],
    ['ORGANIZATION_NOT_APPROVED', 'config'],
    ['ORGANIZATION_NOT_RECOGNIZED', 'config'],
    ['DEVELOPER_TOKEN_INVALID', 'config'],
    ['OAUTH_TOKEN_HEADER_INVALID', 'config'],
    ['AUTHENTICATION_ERROR', undefined],
    ['customer_not_found', undefined],
    ['CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION', undefined],
    [undefined, undefined],
  ] as const)('maps %s → %s', (code, expected) => {
    expect(googleAdsErrorClass(code)).toBe(expected)
  })

  it('a named Google Ads code outranks the 401 and the UNAUTHENTICATED status it arrives with', () => {
    expect(googleErrorClass(401, adsFailure(401, 'UNAUTHENTICATED', 'authenticationError', 'CUSTOMER_NOT_FOUND'))).toBe('request')
    expect(googleErrorClass(401, adsFailure(401, 'UNAUTHENTICATED', 'authenticationError', 'NOT_ADS_USER'))).toBe('config')
    expect(googleErrorClass(401, adsFailure(401, 'UNAUTHENTICATED', 'authenticationError', 'OAUTH_TOKEN_REVOKED'))).toBe('auth')
    expect(googleErrorClass(401, adsFailure(401, 'UNAUTHENTICATED', 'authenticationError', 'AUTHENTICATION_ERROR'))).toBe('auth')
  })

  it('a request code → ProviderRequestError carrying its status, the code and every code listed', () => {
    const body = adsFailure(401, 'UNAUTHENTICATED', 'authenticationError', 'CUSTOMER_NOT_FOUND')
    const err = classifyGoogleError(401, body, 'google-ads reports.search', 's') as ProviderRequestError
    expect(err).toBeInstanceOf(ProviderRequestError)
    expect(err).toMatchObject({ status: 401, reason: 'CUSTOMER_NOT_FOUND', reasons: ['CUSTOMER_NOT_FOUND'], body })
    expect(err.message).toBe('google-ads reports.search refused the request (401): CUSTOMER_NOT_FOUND')
    expect(Object.isFrozen(err.reasons)).toBe(true)
  })

  it('a typed error lists no reasons when the body names no code', () => {
    expect(classifyGoogleError(401, undefined, 'x', 's')).toMatchObject({ name: 'CredentialsExpired', reasons: undefined })
    expect(classifyGoogleError(403, envelope(403, 'PERMISSION_DENIED', 'accessNotConfigured'), 'x', 's'))
      .toMatchObject({ name: 'ProviderConfigError', reason: 'accessNotConfigured', reasons: undefined })
  })

  it('a connection test that meets a request code does not ask for a reconnect', () => {
    const reason = googleTestFailureReason(401, adsFailure(401, 'UNAUTHENTICATED', 'authenticationError', 'CUSTOMER_NOT_FOUND'), 'Google Ads')
    expect(reason).toBe('Google Ads refused the request (401, CUSTOMER_NOT_FOUND) — check what it names')
    expect(reason).not.toMatch(/reconnect/i)
  })
})
