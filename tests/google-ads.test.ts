import { afterEach, describe, expect, it, vi } from 'vitest'
import { createConnectorAdapterProvider } from '../src/adapter-provider.js'
import { googleAdsConnector } from '../src/connectors/adapters/google-ads.js'
import type { IntegrationConnection } from '../src/core-types.js'
import {
  type ConnectorInvocation,
  CredentialsExpired,
  ProviderConfigError,
  ProviderRequestError,
  type ResolvedDataSource,
} from '../src/connectors/types.js'

const source: ResolvedDataSource = {
  id: 'ads-connection', projectId: 'project', publishedAgentId: null,
  kind: 'google-ads', label: 'Ads', consistencyModel: 'cache',
  scopes: ['https://www.googleapis.com/auth/adwords'], metadata: {},
  credentials: { kind: 'oauth2', accessToken: 'private-oauth-token' }, status: 'active',
}
const campaignArgs = {
  customerId: '1234567890', name: 'Trial', totalAmountMicros: '100000000',
  startDateTime: '2026-10-05 00:00:00', endDateTime: '2026-10-08 23:59:59',
  containsEuPoliticalAdvertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
}
function invocation(capabilityName: string, args: Record<string, unknown>): ConnectorInvocation {
  return { source, capabilityName, args, idempotencyKey: 'one-logical-request' }
}
function transport(data: unknown, status = 200) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(data), {
    status, headers: { 'content-type': 'application/json' },
  }))
}
afterEach(() => vi.restoreAllMocks())

/**
 * Google Ads' error envelope: the status, then a GoogleAdsFailure listing one
 * error per code, each with its own message and the request id.
 * https://developers.google.com/google-ads/api/docs/best-practices/understand-api-errors
 * Codes: https://developers.google.com/google-ads/api/reference/rpc/v25/AuthenticationErrorEnum.AuthenticationError
 * and https://developers.google.com/google-ads/api/reference/rpc/v25/AuthorizationErrorEnum.AuthorizationError
 */
function adsFailure(code: number, status: string, errorCodes: Record<string, string>[], message = 'Request is missing required authentication credential.') {
  return {
    error: {
      code, message, status,
      details: [{
        '@type': 'type.googleapis.com/google.ads.googleads.v25.errors.GoogleAdsFailure',
        errors: errorCodes.map((errorCode) => ({ errorCode, message: `Google's text for ${Object.values(errorCode)[0]}.` })),
        requestId: 'gAdsReq0123456789',
      }],
    },
  }
}

/** The error a read throws. */
async function refusal(capabilityName: string, args: Record<string, unknown>): Promise<Error> {
  const outcome = await googleAdsConnector.executeRead!(invocation(capabilityName, args)).then(() => undefined, (error: unknown) => error)
  if (!(outcome instanceof Error)) throw new Error('the read was not refused')
  return outcome
}

describe('Google Ads provider contract', () => {
  it('discovers accounts with protected OAuth, then reads paginated metrics through a manager', async () => {
    const fetch = transport({ resourceNames: ['customers/1234567890'] })
    expect((await googleAdsConnector.executeRead!(invocation('customers.listAccessible', {}))).data)
      .toEqual({ resourceNames: ['customers/1234567890'] })
    expect(String(fetch.mock.calls[0]![0])).toBe('https://googleads.googleapis.com/v25/customers:listAccessibleCustomers')
    expect(fetch.mock.calls[0]![1]?.headers).toMatchObject({ authorization: 'Bearer private-oauth-token' })
    expect(fetch.mock.calls[0]![1]?.headers).not.toHaveProperty('developer-token')
    fetch.mockResolvedValue(new Response(JSON.stringify({ results: [], nextPageToken: 'next' })))
    const query = 'SELECT campaign.id, metrics.cost_micros, metrics.conversions FROM campaign WHERE segments.date DURING LAST_7_DAYS'
    const result = await googleAdsConnector.executeRead!(invocation('reports.search', {
      customerId: '1234567890', loginCustomerId: '9988776655', query, pageToken: 'previous',
    }))
    expect(result.data).toEqual({ results: [], nextPageToken: 'next' })
    expect(fetch.mock.calls[1]![1]?.headers).toMatchObject({ 'login-customer-id': '9988776655' })
    expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toEqual({ query, pageToken: 'previous' })
  })

  it('creates a paused campaign and hard total budget atomically, ignoring injected daily-budget or status fields', async () => {
    const fetch = transport({ mutateOperationResponses: [{ campaignResult: { resourceName: 'customers/1234567890/campaigns/42' } }] })
    const result = await googleAdsConnector.executeMutation!(invocation('campaigns.createSearch', {
      ...campaignArgs, amountMicros: '9999999999', status: 'ENABLED', partialFailure: true,
    }))
    expect(result.status).toBe('committed')
    const body = JSON.parse(String(fetch.mock.calls[0]![1]?.body))
    expect(body.partialFailure).toBe(false)
    expect(body.mutateOperations).toHaveLength(2)
    expect(body.mutateOperations[0].campaignBudgetOperation.create).toEqual({
      resourceName: 'customers/1234567890/campaignBudgets/-1', name: 'Trial',
      totalAmountMicros: '100000000', period: 'CUSTOM_PERIOD', explicitlyShared: false, deliveryMethod: 'STANDARD',
    })
    expect(body.mutateOperations[1].campaignOperation.create).toMatchObject({
      campaignBudget: 'customers/1234567890/campaignBudgets/-1', status: 'PAUSED',
      advertisingChannelType: 'SEARCH', manualCpc: {},
      startDateTime: campaignArgs.startDateTime, endDateTime: campaignArgs.endDateTime,
      geoTargetTypeSetting: { positiveGeoTargetType: 'PRESENCE', negativeGeoTargetType: 'PRESENCE' },
    })
    expect(fetch.mock.calls[0]![1]?.headers).not.toHaveProperty('login-customer-id')
  })

  it.each(['totalAmountMicros', 'startDateTime', 'endDateTime'])('rejects missing %s before the provider request', async (missing) => {
    const fetch = transport({})
    const args: Record<string, unknown> = { ...campaignArgs }
    delete args[missing]
    await expect(googleAdsConnector.executeMutation!(invocation('campaigns.createSearch', args))).rejects.toThrow(`missing required argument: ${missing}`)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    ['adGroups.create', { campaignId: '42', name: 'Intent', cpcBidMicros: '1500000' }, 'adGroupOperation', { campaign: 'customers/1234567890/campaigns/42', cpcBidMicros: '1500000' }],
    ['keywords.create', { adGroupId: '43', text: 'sales agent', matchType: 'EXACT', negative: true }, 'adGroupCriterionOperation', { adGroup: 'customers/1234567890/adGroups/43', negative: true, keyword: { text: 'sales agent', matchType: 'EXACT' } }],
    ['campaigns.addLocation', { campaignId: '42', geoTargetConstantId: '2840' }, 'campaignCriterionOperation', { location: { geoTargetConstant: 'geoTargetConstants/2840' } }],
    ['campaigns.addLanguage', { campaignId: '42', languageConstantId: '1000' }, 'campaignCriterionOperation', { language: { languageConstant: 'languageConstants/1000' } }],
  ])('renders %s through the same native mutation envelope', async (name, args, operation, expected) => {
    const fetch = transport({})
    await googleAdsConnector.executeMutation!(invocation(name, { customerId: '1234567890', ...args, validateOnly: true }))
    const body = JSON.parse(String(fetch.mock.calls[0]![1]?.body))
    expect(body).toMatchObject({ validateOnly: true, partialFailure: false })
    expect(body.mutateOperations[0][operation].create).toMatchObject(expected)
  })

  it('preserves creative text and URLs, then launches or pauses using only the status mask', async () => {
    const fetch = transport({})
    const headlines = [{ text: 'Sell more' }, { text: 'Run your pipeline' }, { text: 'Know your next step' }]
    const descriptions = [{ text: 'Work with a GTM operator.' }, { text: 'Measure real outcomes.' }]
    await googleAdsConnector.executeMutation!(invocation('ads.createResponsiveSearch', {
      customerId: '1234567890', adGroupId: '43', headlines, descriptions, finalUrls: ['https://example.com/?utm_source=google'],
    }))
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body)).mutateOperations[0].adGroupAdOperation.create.ad)
      .toEqual({ finalUrls: ['https://example.com/?utm_source=google'], responsiveSearchAd: { headlines, descriptions } })
    for (const status of ['ENABLED', 'PAUSED']) {
      await googleAdsConnector.executeMutation!(invocation(status === 'ENABLED' ? 'campaigns.enable' : 'campaigns.pause', { customerId: '1234567890', campaignId: '42', status: 'REMOVED' }))
      expect(JSON.parse(String(fetch.mock.lastCall![1]?.body)).mutateOperations)
        .toEqual([{ campaignOperation: { update: { resourceName: 'customers/1234567890/campaigns/42', status }, updateMask: 'status' } }])
    }
  })

  it('pauses one creative without replacing its campaign or increasing the original budget', async () => {
    const fetch = transport({})
    await googleAdsConnector.executeMutation!(invocation('ads.pause', {
      customerId: '1234567890', adGroupId: '43', adId: '44', status: 'REMOVED',
    }))
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body)).mutateOperations).toEqual([
      { adGroupAdOperation: { update: { resourceName: 'customers/1234567890/adGroupAds/43~44', status: 'PAUSED' }, updateMask: 'status' } },
    ])
  })

  it('preserves Cloud-project access denial and distinguishes expired OAuth without leaking credentials', async () => {
    const fetch = transport(adsFailure(403, 'PERMISSION_DENIED', [
      { authorizationError: 'CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION' },
    ], 'The caller does not have permission private-oauth-token'), 403)
    const denied = await refusal('customers.listAccessible', {})
    expect(denied).toBeInstanceOf(ProviderConfigError)
    expect(denied).toMatchObject({ status: 403, reason: 'CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION' })
    expect(denied.message).toBe('google-ads customers.listAccessible permission/config error (403): CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION')
    expect(JSON.stringify((denied as ProviderConfigError).body)).toContain('[REDACTED]')
    expect(JSON.stringify((denied as ProviderConfigError).body)).not.toContain('private-oauth-token')
    fetch.mockResolvedValue(new Response('{}', { status: 401 }))
    await expect(googleAdsConnector.executeRead!(invocation('customers.listAccessible', {}))).rejects.toBeInstanceOf(CredentialsExpired)
  })

  describe('a 401 is a dead token only when Google Ads says so', () => {
    const search = { customerId: '3930537808', query: 'SELECT customer.id FROM customer' }

    it('reads CUSTOMER_NOT_FOUND as the request naming a customer the login cannot reach, not as an expired credential', async () => {
      transport(adsFailure(401, 'UNAUTHENTICATED', [{ authenticationError: 'CUSTOMER_NOT_FOUND' }]), 401)

      const error = await refusal('reports.search', search)

      expect(error).toBeInstanceOf(ProviderRequestError)
      expect(error).not.toBeInstanceOf(CredentialsExpired)
      expect(error).toMatchObject({ status: 401, reason: 'CUSTOMER_NOT_FOUND', reasons: ['CUSTOMER_NOT_FOUND'] })
      expect(error.message).toBe('google-ads reports.search refused the request (401): CUSTOMER_NOT_FOUND')
    })

    it.each([
      'NOT_ADS_USER',
      'GOOGLE_ACCOUNT_USER_AND_ADS_USER_MISMATCH',
      'TWO_STEP_VERIFICATION_NOT_ENROLLED',
      'ORGANIZATION_NOT_APPROVED',
    ])('reads %s as the login or project to fix, with the token alive', async (code) => {
      transport(adsFailure(401, 'UNAUTHENTICATED', [{ authenticationError: code }]), 401)

      const error = await refusal('reports.search', search)

      expect(error).toBeInstanceOf(ProviderConfigError)
      expect(error).toMatchObject({ status: 401, reason: code, reasons: [code] })
    })

    it.each(['OAUTH_TOKEN_EXPIRED', 'OAUTH_TOKEN_REVOKED', 'GOOGLE_ACCOUNT_DELETED'])(
      'reads %s as a dead credential',
      async (code) => {
        transport(adsFailure(401, 'UNAUTHENTICATED', [{ authenticationError: code }]), 401)

        const error = await refusal('reports.search', search)

        expect(error).toBeInstanceOf(CredentialsExpired)
        expect(error).toMatchObject({ status: 401, reason: code, reasons: [code] })
      },
    )

    it('reads a 401 whose ErrorInfo names an expired access token, or that names nothing, as a dead credential', async () => {
      const fetch = transport({
        error: {
          code: 401,
          message: 'Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.',
          status: 'UNAUTHENTICATED',
          details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'ACCESS_TOKEN_EXPIRED', domain: 'googleapis.com' }],
        },
      }, 401)
      expect(await refusal('reports.search', search)).toMatchObject({ name: 'CredentialsExpired', reason: 'ACCESS_TOKEN_EXPIRED' })

      fetch.mockImplementation(async () => new Response(
        JSON.stringify({ error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      ))
      expect(await refusal('reports.search', search)).toMatchObject({ name: 'CredentialsExpired', reason: 'UNAUTHENTICATED' })
    })

    it('takes the Google Ads code wherever the failure lists it', async () => {
      transport(adsFailure(401, 'UNAUTHENTICATED', [
        { requestError: 'UNKNOWN_REQUEST_ERROR' },
        { authenticationError: 'CUSTOMER_NOT_FOUND' },
      ]), 401)

      const error = await refusal('reports.search', search)

      expect(error).toBeInstanceOf(ProviderRequestError)
      expect(error).toMatchObject({ reason: 'UNKNOWN_REQUEST_ERROR', reasons: ['UNKNOWN_REQUEST_ERROR', 'CUSTOMER_NOT_FOUND'] })
    })

    it('lists every code of a 403, so a host finds CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION listed second', async () => {
      transport(adsFailure(403, 'PERMISSION_DENIED', [
        { authorizationError: 'USER_PERMISSION_DENIED' },
        { authorizationError: 'CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION' },
      ]), 403)

      const error = await refusal('reports.search', search)

      expect(error).toBeInstanceOf(ProviderConfigError)
      expect(error).toMatchObject({
        status: 403,
        reason: 'USER_PERMISSION_DENIED',
        reasons: ['USER_PERMISSION_DENIED', 'CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION'],
      })
    })
  })

  // The connection test reads listAccessibleCustomers, the call a login
  // without Google Ads access is refused on. Its verdict is what a host
  // stores, so a refusal that names the login, the platform's organization
  // or the request must not ask the owner to reconnect a token that works.
  describe('a connection test asks a reconnect only for a dead token', () => {
    const connection: IntegrationConnection = {
      id: source.id, owner: { type: 'user', id: 'owner-1' }, providerId: 'first-party',
      connectorId: 'google-ads', status: 'active', grantedScopes: source.scopes,
      createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
    }
    const testConnection = () => createConnectorAdapterProvider({
      adapters: [googleAdsConnector], resolveDataSource: async () => source,
    }).testConnection!(connection)

    it.each([
      'NOT_ADS_USER',
      'GOOGLE_ACCOUNT_USER_AND_ADS_USER_MISMATCH',
      'TWO_STEP_VERIFICATION_NOT_ENROLLED',
      'ADVANCED_PROTECTION_NOT_ENROLLED',
      'ORGANIZATION_NOT_APPROVED',
      'ORGANIZATION_NOT_RECOGNIZED',
      'CUSTOMER_NOT_FOUND',
    ])('reports a 401 naming %s as a provider failure, not reconnect_required', async (code) => {
      transport(adsFailure(401, 'UNAUTHENTICATED', [{ authenticationError: code }]), 401)

      expect(await testConnection()).toBe('provider_failure')
      await expect(googleAdsConnector.test(source)).rejects.toMatchObject({ status: 401, reason: code })
    })

    it.each(['OAUTH_TOKEN_EXPIRED', 'OAUTH_TOKEN_REVOKED', 'UNAUTHENTICATED'])(
      'reports a 401 naming %s as reconnect_required',
      async (code) => {
        transport(code === 'UNAUTHENTICATED'
          ? { error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } }
          : adsFailure(401, 'UNAUTHENTICATED', [{ authenticationError: code }]), 401)

        expect(await testConnection()).toBe('reconnect_required')
        await expect(googleAdsConnector.test(source)).rejects.toThrow(CredentialsExpired)
      },
    )
  })

  it('advertises launching as a scoped write without claiming upstream idempotency', async () => {
    const provider = createConnectorAdapterProvider({ adapters: [googleAdsConnector], resolveDataSource: async () => source })
    const [connector] = await provider.listConnectors()
    expect(connector?.actions.find(a => a.id === 'campaigns.enable')).toMatchObject({
      risk: 'destructive', requiredScopes: ['https://www.googleapis.com/auth/adwords'],
    })
    expect(googleAdsConnector.manifest.capabilities.filter(c => c.class === 'mutation').every(c => c.cas === 'none')).toBe(true)
  })
})
