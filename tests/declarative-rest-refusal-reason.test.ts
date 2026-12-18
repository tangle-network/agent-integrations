// A refused declarative REST call quotes only the first 300 characters of the
// provider's body in its message. Google puts its machine codes after the
// message, so a Google Ads refusal's CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION
// was cut off and the host could only read a generic PERMISSION_DENIED. These
// fixtures are the shapes Google documents, indented as Google sends them;
// only the provider's fetch is fake. The connector is Google Ads' own spec
// without its error model, as every declarative connector without one throws;
// google-ads.test.ts covers the typed errors its error model raises.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { declarativeRestConnector } from '../src/connectors/adapters/declarative-rest.js'
import { googleAdsConnector } from '../src/connectors/adapters/google-ads.js'
import { googleErrorCodes, type RestProviderRefusal } from '../src/connectors/index.js'
import type { ConnectorInvocation, ResolvedDataSource } from '../src/connectors/types.js'

/** Google Ads' spec as it stood before it read Google's error model. */
const modellessConnector = declarativeRestConnector({
  ...googleAdsConnector.rest!,
  errorModel: undefined,
  credentialsExpiredStatuses: [401],
})

const TEST_ACCESS_MESSAGE =
  'The Google Cloud project has Test access only and cannot be used to access production accounts.'
const REQUEST_ID = 'Xq3bT0sZ9rPaLmNo1Kd2Vw'

/**
 * Google Ads' answer when a Cloud project with Test access calls a production
 * account (v25 and later; v24 and earlier answer ACTION_NOT_PERMITTED): 403
 * PERMISSION_DENIED whose GoogleAdsFailure detail names AuthorizationError
 * CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION.
 * Envelope: https://developers.google.com/google-ads/api/docs/best-practices/understand-api-errors
 * Code and message: https://developers.google.com/google-ads/api/docs/get-started/common-errors
 * Enum: https://developers.google.com/google-ads/api/reference/rpc/v25/AuthorizationErrorEnum.AuthorizationError
 */
const cloudProjectNotApproved = {
  error: {
    code: 403,
    message: 'The caller does not have permission',
    status: 'PERMISSION_DENIED',
    details: [
      {
        '@type': 'type.googleapis.com/google.ads.googleads.v25.errors.GoogleAdsFailure',
        errors: [
          {
            errorCode: { authorizationError: 'CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION' },
            message: TEST_ACCESS_MESSAGE,
          },
        ],
        requestId: REQUEST_ID,
      },
    ],
  },
}

/**
 * Google's answer to a call on an API its Cloud project has not enabled: 403
 * PERMISSION_DENIED with a Help link and ErrorInfo reason SERVICE_DISABLED,
 * its metadata naming the project.
 * https://docs.cloud.google.com/service-health/docs/troubleshooting
 * ErrorInfo: https://google.aip.dev/193
 */
const SERVICE_DISABLED_PROJECT = '123456789012'
const serviceDisabled = {
  error: {
    code: 403,
    message: `Google Ads API has not been used in project ${SERVICE_DISABLED_PROJECT} before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/googleads.googleapis.com/overview?project=${SERVICE_DISABLED_PROJECT} then retry. If you enabled this API recently, wait a few minutes for the action to propagate to our systems and retry.`,
    status: 'PERMISSION_DENIED',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.Help',
        links: [
          {
            description: 'Google developers console API activation',
            url: `https://console.developers.google.com/apis/api/googleads.googleapis.com/overview?project=${SERVICE_DISABLED_PROJECT}`,
          },
        ],
      },
      {
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: 'SERVICE_DISABLED',
        domain: 'googleapis.com',
        metadata: {
          consumer: `projects/${SERVICE_DISABLED_PROJECT}`,
          service: 'googleads.googleapis.com',
        },
      },
    ],
  },
}

/**
 * Google Ads' documented example of a failure with two errors: a required
 * field missing and a string too short, each with the field path it names.
 * https://developers.google.com/google-ads/api/docs/best-practices/understand-api-errors
 */
const invalidArgument = {
  error: {
    code: 400,
    message: 'The request was invalid.',
    status: 'INVALID_ARGUMENT',
    details: [
      {
        '@type': 'type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure',
        errors: [
          {
            errorCode: { fieldError: 'REQUIRED' },
            message: 'The required field was not present.',
            location: { fieldPathElements: [{ fieldName: 'operations', index: 0 }, { fieldName: 'create' }, { fieldName: 'campaign' }] },
          },
          {
            errorCode: { stringLengthError: 'TOO_SHORT' },
            message: 'The provided string is too short.',
            trigger: { stringValue: '' },
            location: { fieldPathElements: [{ fieldName: 'operations', index: 0 }, { fieldName: 'create' }, { fieldName: 'headlines', index: 0 }, { fieldName: 'text' }] },
          },
        ],
        requestId: REQUEST_ID,
      },
    ],
  },
}

const source: ResolvedDataSource = {
  id: 'ads-connection', projectId: 'project', publishedAgentId: null,
  kind: 'google-ads', label: 'Ads', consistencyModel: 'cache',
  scopes: ['https://www.googleapis.com/auth/adwords'], metadata: {},
  credentials: { kind: 'oauth2', accessToken: 'private-oauth-token' }, status: 'active',
}

function invocation(credentials = source.credentials): ConnectorInvocation {
  return { source: { ...source, credentials }, capabilityName: 'customers.listAccessible', args: {}, idempotencyKey: 'one-logical-request' }
}

/** Google Ads answers every call with `body` at `status`, as Google sends it. */
function googleAnswers(status: number, body: unknown) {
  const text = typeof body === 'string' ? body : JSON.stringify(body, null, 2)
  vi.stubGlobal('fetch', async () => new Response(text, { status, headers: { 'content-type': 'application/json' } }))
}

async function refusal(credentials = source.credentials): Promise<RestProviderRefusal> {
  const outcome = await modellessConnector.executeRead!(invocation(credentials)).then(
    () => undefined,
    (error: unknown) => error,
  )
  if (!(outcome instanceof Error)) throw new Error('the read was not refused')
  return outcome
}

afterEach(() => vi.unstubAllGlobals())

describe('a refused declarative REST call names the provider\'s machine codes', () => {
  it('carries CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION, which the 300-character excerpt cuts off', async () => {
    googleAnswers(403, cloudProjectNotApproved)

    const error = await refusal()

    expect(error.message).toMatch(/^google-ads GET \/v25\/customers:listAccessibleCustomers HTTP 403: \{/)
    expect(error.message).toContain('PERMISSION_DENIED')
    expect(error.message).not.toContain('CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION')
    expect(error.reason).toBe('CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION')
    expect(error.reasons).toEqual(['CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION'])
    expect(Object.isFrozen(error.reasons)).toBe(true)
  })

  it('carries ErrorInfo SERVICE_DISABLED without the project it names', async () => {
    googleAnswers(403, serviceDisabled)

    const error = await refusal()

    expect(error.reason).toBe('SERVICE_DISABLED')
    expect(error.reasons).toEqual(['SERVICE_DISABLED'])
    expect(JSON.stringify([error.reason, error.reasons])).not.toContain(SERVICE_DISABLED_PROJECT)
  })

  it('carries every code of a failure with several errors, in order, and none of their messages, triggers, paths or request id', async () => {
    googleAnswers(400, invalidArgument)

    const error = await refusal()

    expect(error.reason).toBe('REQUIRED')
    expect(error.reasons).toEqual(['REQUIRED', 'TOO_SHORT'])
    expect(JSON.stringify([error.reason, error.reasons])).not.toMatch(
      new RegExp(`${REQUEST_ID}|present|too short|operations|headlines|INVALID_ARGUMENT`),
    )
  })

  it('adds no reason when the body names no Google code', async () => {
    for (const body of [
      { error: { code: 403, message: 'The caller does not have permission', status: 'PERMISSION_DENIED' } },
      { message: 'Forbidden' },
      'upstream refused',
      '',
    ]) {
      googleAnswers(403, body)

      const error = await refusal()

      expect(error.message).toMatch(/^google-ads GET \/v25\/customers:listAccessibleCustomers HTTP 403: /)
      expect(error).not.toHaveProperty('reason')
      expect(error).not.toHaveProperty('reasons')
    }
  })

  it('never takes a credential the provider echoes for a code', async () => {
    const codeShapedToken = 'ADS_ACCESS_TOKEN_0001'
    googleAnswers(403, {
      error: {
        code: 403,
        message: 'denied',
        status: 'PERMISSION_DENIED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: codeShapedToken, domain: 'googleapis.com' }],
      },
    })

    const error = await refusal({ kind: 'oauth2', accessToken: codeShapedToken })

    expect(error).not.toHaveProperty('reason')
    expect(error.message).not.toContain(codeShapedToken)
  })
})

describe('googleErrorCodes', () => {
  it('reads ErrorInfo reasons and Google Ads error codes in the order the body names them', () => {
    expect(googleErrorCodes(cloudProjectNotApproved)).toEqual(['CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION'])
    expect(googleErrorCodes(serviceDisabled)).toEqual(['SERVICE_DISABLED'])
    expect(googleErrorCodes(invalidArgument)).toEqual(['REQUIRED', 'TOO_SHORT'])
  })

  it('keeps each code once, at most five, and only code-shaped values', () => {
    const errors = [
      'REQUIRED', 'REQUIRED', 'owner@example.com', 'Service disabled', 'x'.repeat(10), 'A'.repeat(65),
      'TOO_SHORT', 'TOO_LONG', 'INVALID_CUSTOMER_ID', 'RESOURCE_EXHAUSTED', 'USER_PERMISSION_DENIED',
    ].map((value) => ({ errorCode: { fieldError: value }, message: value }))

    expect(googleErrorCodes({
      error: {
        details: [{ '@type': 'type.googleapis.com/google.ads.googleads.v25.errors.GoogleAdsFailure', errors }],
      },
    })).toEqual(['REQUIRED', 'TOO_SHORT', 'TOO_LONG', 'INVALID_CUSTOMER_ID', 'RESOURCE_EXHAUSTED'])
  })

  it('keeps only codes AIP-193 allows: a leading letter, no trailing underscore, at most 63 characters', () => {
    const reasons = [
      '123456789012', '1234', '9_SERVICE_DISABLED', '_SERVICE_DISABLED', 'SERVICE_DISABLED_', 'A',
      `A${'B'.repeat(63)}`, `A${'B'.repeat(62)}`, 'AB', 'SERVICE_DISABLED', 'QUOTA_V2',
    ]

    expect(googleErrorCodes({
      error: {
        details: reasons.map((reason) => ({ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'googleapis.com' })),
      },
    })).toEqual([`A${'B'.repeat(62)}`, 'AB', 'SERVICE_DISABLED', 'QUOTA_V2'])
  })

  it('takes no all-digit id for a code, as a project number or customer id is', () => {
    expect(googleErrorCodes({
      error: {
        details: [
          { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: '123456789012', domain: 'googleapis.com' },
          { '@type': 'type.googleapis.com/google.ads.googleads.v25.errors.GoogleAdsFailure', errors: [{ errorCode: { customerId: '1234567890' } }] },
        ],
      },
    })).toEqual([])
  })

  it('reads only the ErrorInfo and GoogleAdsFailure detail types', () => {
    expect(googleErrorCodes({
      error: {
        details: [
          { '@type': 'type.googleapis.com/google.rpc.Help', reason: 'HELP_REASON' },
          { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', reason: 'QUOTA_REASON' },
          { reason: 'UNTYPED_REASON' },
          { '@type': 'type.googleapis.com/google.ads.googleads.v25.errors.SomethingElse', errors: [{ errorCode: { fieldError: 'REQUIRED' } }] },
          { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' },
        ],
      },
    })).toEqual(['ACCESS_TOKEN_SCOPE_INSUFFICIENT'])
  })

  it.each([
    undefined, null, 'text', [], { error: 'denied' }, { error: { details: 'none' } }, { error: { details: [null, 7] } },
    { error: { code: 403, errors: [{ reason: 'accessNotConfigured' }], status: 'PERMISSION_DENIED' } },
  ])('reads nothing from %j', (body) => {
    expect(googleErrorCodes(body)).toEqual([])
  })
})
