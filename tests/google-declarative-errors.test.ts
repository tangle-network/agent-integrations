// Google's declarative REST connectors used to throw CredentialsExpired for
// every 401 and 403 before reading the body, so a 403 SERVICE_DISABLED,
// ACCESS_TOKEN_SCOPE_INSUFFICIENT or quota sent the connection to reconnect,
// which cannot enable an API or refill a quota. With `errorModel: 'google'`
// the transport reads Google's error model (AIP-193) first. The fixtures are
// the shapes Google documents, indented as Google sends them; only the
// provider's fetch is fake.

import { afterEach, describe, expect, it, vi } from 'vitest'
import * as adapters from '../src/connectors/adapters/index.js'
import { executeRestRequest, type RestConnectorSpec } from '../src/connectors/adapters/declarative-rest.js'
import { geminiConnector } from '../src/connectors/adapters/gemini.js'
import { googleAnalyticsConnector } from '../src/connectors/adapters/google-analytics.js'
import { googleBigqueryConnector } from '../src/connectors/adapters/google-bigquery.js'
import { googleTasksConnector } from '../src/connectors/adapters/google-tasks.js'
import { youtubeDataConnector } from '../src/connectors/adapters/youtube-data.js'
import {
  type ConnectorAdapter,
  type ConnectorCredentials,
  type ConnectorInvocation,
  CredentialsExpired,
  ProviderConfigError,
  ProviderRateLimited,
  type ResolvedDataSource,
} from '../src/connectors/types.js'

const PROJECT_NUMBER = '123456789012'
const ACCESS_TOKEN = 'ya29.private-access-token'
const API_KEY = 'AIzaSyPrivateKeyValue0123456789abcdefg'

/**
 * An API its Cloud project has not enabled: 403 PERMISSION_DENIED with a Help
 * link and ErrorInfo SERVICE_DISABLED naming the project.
 * https://docs.cloud.google.com/service-health/docs/troubleshooting
 * ErrorInfo: https://github.com/googleapis/googleapis/blob/master/google/api/error_reason.proto
 */
function serviceDisabled(service: string, api: string) {
  return {
    error: {
      code: 403,
      message: `${api} has not been used in project ${PROJECT_NUMBER} before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/${service}/overview?project=${PROJECT_NUMBER} then retry. If you enabled this API recently, wait a few minutes for the action to propagate to our systems and retry.`,
      status: 'PERMISSION_DENIED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.Help',
          links: [
            {
              description: 'Google developers console API activation',
              url: `https://console.developers.google.com/apis/api/${service}/overview?project=${PROJECT_NUMBER}`,
            },
          ],
        },
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'SERVICE_DISABLED',
          domain: 'googleapis.com',
          metadata: { consumer: `projects/${PROJECT_NUMBER}`, service },
        },
      ],
    },
  }
}

/** A token without a scope the method needs: 403 PERMISSION_DENIED with
 *  ErrorInfo ACCESS_TOKEN_SCOPE_INSUFFICIENT (error_reason.proto). */
const scopeInsufficient = {
  error: {
    code: 403,
    message: 'Request had insufficient authentication scopes.',
    status: 'PERMISSION_DENIED',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT',
        domain: 'googleapis.com',
        metadata: {
          service: 'analyticsdata.googleapis.com',
          method: 'google.analytics.data.v1beta.BetaAnalyticsData.GetMetadata',
        },
      },
    ],
  },
}

/** A user without access to the GA4 property: the Data API's documented 403.
 *  https://developers.google.com/analytics/devguides/reporting/data/v1/errors */
const propertyPermissionDenied = {
  error: {
    code: 403,
    message: 'User does not have sufficient permissions for this property.',
    status: 'PERMISSION_DENIED',
  },
}

/** A project whose billing account is disabled: 403 with ErrorInfo
 *  BILLING_DISABLED (error_reason.proto). */
const billingDisabled = {
  error: {
    code: 403,
    message: `This API method requires billing to be enabled. Please enable billing on project #${PROJECT_NUMBER} by visiting https://console.developers.google.com/billing/enable?project=${PROJECT_NUMBER} then retry.`,
    status: 'PERMISSION_DENIED',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: 'BILLING_DISABLED',
        domain: 'googleapis.com',
        metadata: { consumer: `projects/${PROJECT_NUMBER}`, service: 'bigquery.googleapis.com' },
      },
    ],
  },
}

/** A YouTube project out of daily quota: 403 with the legacy reason
 *  `quotaExceeded`. https://developers.google.com/youtube/data/reference/rest/v3/errors */
const youtubeQuotaExceeded = {
  error: {
    code: 403,
    message: 'The request cannot be completed because you have exceeded your quota.',
    errors: [
      {
        message: 'The request cannot be completed because you have exceeded your quota.',
        domain: 'youtube.quota',
        reason: 'quotaExceeded',
      },
    ],
  },
}

/** A rate quota answered with HTTP 403 RATE_LIMIT_EXCEEDED, as Compute Engine
 *  does (https://docs.cloud.google.com/docs/quotas/troubleshoot), with the
 *  status 403 maps to and the ErrorInfo error_reason.proto documents. */
const rateLimitAt403 = {
  error: {
    code: 403,
    message: `Quota exceeded for quota metric 'Queries' and limit 'Queries per minute' of service 'bigquery.googleapis.com' for consumer 'project_number:${PROJECT_NUMBER}'.`,
    status: 'PERMISSION_DENIED',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: 'RATE_LIMIT_EXCEEDED',
        domain: 'googleapis.com',
        metadata: {
          consumer: `projects/${PROJECT_NUMBER}`,
          service: 'bigquery.googleapis.com',
          quota_metric: 'bigquery.googleapis.com/quota/query/usage',
          quota_limit: 'QueryUsagePerMinutePerProject',
        },
      },
    ],
  },
}

/** A rate quota at 429 RESOURCE_EXHAUSTED with ErrorInfo RATE_LIMIT_EXCEEDED. */
const rateLimitAt429 = { error: { ...rateLimitAt403.error, code: 429, status: 'RESOURCE_EXHAUSTED' } }

/** An expired access token: 401 UNAUTHENTICATED with ErrorInfo
 *  ACCESS_TOKEN_EXPIRED (error_reason.proto). */
const accessTokenExpired = {
  error: {
    code: 401,
    message: 'Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.',
    status: 'UNAUTHENTICATED',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: 'ACCESS_TOKEN_EXPIRED',
        domain: 'googleapis.com',
        metadata: { service: 'tasks.googleapis.com', method: 'google.tasks.v1.TasksService.ListTaskLists' },
      },
    ],
  },
}

/** Google's legacy 401 for a rejected token.
 *  https://developers.google.com/workspace/gmail/api/guides/handle-errors */
const legacyInvalidCredentials = {
  error: {
    errors: [
      {
        domain: 'global',
        reason: 'authError',
        message: 'Invalid Credentials',
        locationType: 'header',
        location: 'Authorization',
      },
    ],
    code: 401,
    message: 'Invalid Credentials',
  },
}

/** An API key that is malformed, unknown or expired: 400 INVALID_ARGUMENT
 *  with ErrorInfo API_KEY_INVALID (error_reason.proto). */
const apiKeyInvalid = {
  error: {
    code: 400,
    message: 'API key not valid. Please pass a valid API key.',
    status: 'INVALID_ARGUMENT',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: 'API_KEY_INVALID',
        domain: 'googleapis.com',
        metadata: { service: 'generativelanguage.googleapis.com' },
      },
      {
        '@type': 'type.googleapis.com/google.rpc.LocalizedMessage',
        locale: 'en-US',
        message: 'API key not valid. Please pass a valid API key.',
      },
    ],
  },
}

/** A malformed request: 400 INVALID_ARGUMENT, the Data API's documented
 *  answer to a bad parameter. */
const invalidArgument = {
  error: {
    code: 400,
    message: 'Invalid property ID: properties/abc. A numeric Property ID is required.',
    status: 'INVALID_ARGUMENT',
  },
}

const notFound = {
  error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' },
}

function oauthSource(kind: string): ResolvedDataSource {
  return {
    id: `${kind}-connection`, projectId: 'project', publishedAgentId: null,
    kind, label: kind, consistencyModel: 'authoritative', scopes: [], metadata: {},
    credentials: { kind: 'oauth2', accessToken: ACCESS_TOKEN }, status: 'active',
  }
}

function invocation(
  source: ResolvedDataSource,
  capabilityName: string,
  args: Record<string, unknown> = {},
): ConnectorInvocation {
  return { source, capabilityName, args, idempotencyKey: 'one-logical-request' }
}

/** Google answers every call with `body` at `status`, as Google sends it. */
function googleAnswers(status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = JSON.stringify(body, null, 2)
  vi.stubGlobal('fetch', async () => new Response(text, { status, headers: { 'content-type': 'application/json', ...headers } }))
}

async function thrown(call: () => Promise<unknown>): Promise<Error> {
  const outcome = await call().then(() => undefined, (error: unknown) => error)
  if (!(outcome instanceof Error)) throw new Error('the call was not refused')
  return outcome
}

afterEach(() => vi.unstubAllGlobals())

describe('a Google declarative connector reads the refusal before blaming the credential', () => {
  const tasks = oauthSource('google-tasks')
  const listLists = () => googleTasksConnector.executeRead!(invocation(tasks, 'tasklists.list'))

  it('names SERVICE_DISABLED as a config refusal, not an expired credential', async () => {
    googleAnswers(403, serviceDisabled('tasks.googleapis.com', 'Google Tasks API'))

    const error = await thrown(listLists)

    expect(error).toBeInstanceOf(ProviderConfigError)
    expect(error).not.toBeInstanceOf(CredentialsExpired)
    expect(error).toMatchObject({ status: 403, reason: 'SERVICE_DISABLED', dataSourceId: tasks.id })
    expect(error.message).toBe('google-tasks tasklists.list permission/config error (403): SERVICE_DISABLED')
    expect(error.message).not.toContain(PROJECT_NUMBER)
  })

  it('names ACCESS_TOKEN_SCOPE_INSUFFICIENT ahead of the PERMISSION_DENIED it arrives with', async () => {
    googleAnswers(403, scopeInsufficient)

    const error = await thrown(() => googleAnalyticsConnector.executeRead!(
      invocation(oauthSource('google-analytics'), 'properties.metadata.get', { propertyId: '123456' }),
    ))

    expect(error).toBeInstanceOf(ProviderConfigError)
    expect(error).toMatchObject({ status: 403, reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' })
  })

  it('keeps a bare PERMISSION_DENIED a config refusal', async () => {
    googleAnswers(403, propertyPermissionDenied)

    const error = await thrown(() => googleAnalyticsConnector.executeRead!(
      invocation(oauthSource('google-analytics'), 'properties.metadata.get', { propertyId: '123456' }),
    ))

    expect(error).toBeInstanceOf(ProviderConfigError)
    expect(error).toMatchObject({ status: 403, reason: 'PERMISSION_DENIED' })
  })

  it('names BILLING_DISABLED as a config refusal', async () => {
    googleAnswers(403, billingDisabled)

    const error = await thrown(() => executeRestRequest(
      googleBigqueryConnector.rest!,
      { method: 'GET', path: '/projects' },
      invocation(oauthSource('google-bigquery'), 'projects.list'),
    ))

    expect(error).toBeInstanceOf(ProviderConfigError)
    expect(error).toMatchObject({ status: 403, reason: 'BILLING_DISABLED' })
  })

  it('reads a 403 quotaExceeded as a rate limit', async () => {
    googleAnswers(403, youtubeQuotaExceeded)

    const error = await thrown(() => youtubeDataConnector.executeRead!(
      invocation(oauthSource('youtube'), 'channels.resolve', { handle: '@GoogleDevelopers' }),
    ))

    expect(error).toBeInstanceOf(ProviderRateLimited)
    expect(error).toMatchObject({ status: 403, reason: 'quotaExceeded' })
    expect(error.message).toContain('rate limit')
  })

  it('reads a 403 RATE_LIMIT_EXCEEDED as a rate limit, though its status says PERMISSION_DENIED', async () => {
    googleAnswers(403, rateLimitAt403)

    const error = await thrown(listLists)

    expect(error).toBeInstanceOf(ProviderRateLimited)
    expect(error).toMatchObject({ status: 403, reason: 'RATE_LIMIT_EXCEEDED' })
  })

  it('still reads a 429 as a rate limit with its Retry-After', async () => {
    googleAnswers(429, rateLimitAt429, { 'retry-after': '30' })

    const error = await thrown(listLists)

    expect(error).toBeInstanceOf(ProviderRateLimited)
    expect(error).toMatchObject({ status: 429, retryAfterMs: 30_000 })
  })

  it('throws CredentialsExpired for an expired token, with its reason', async () => {
    googleAnswers(401, accessTokenExpired)

    const error = await thrown(listLists)

    expect(error).toBeInstanceOf(CredentialsExpired)
    expect(error).toMatchObject({ status: 401, reason: 'ACCESS_TOKEN_EXPIRED', dataSourceId: tasks.id })
    expect(error.message).not.toContain(ACCESS_TOKEN)
  })

  it('throws CredentialsExpired for the legacy 401 authError', async () => {
    googleAnswers(401, legacyInvalidCredentials)

    const error = await thrown(listLists)

    expect(error).toBeInstanceOf(CredentialsExpired)
    expect(error).toMatchObject({ status: 401, reason: 'authError' })
  })

  it('throws CredentialsExpired for an invalid API key, which Google answers with 400', async () => {
    googleAnswers(400, apiKeyInvalid)
    const source: ResolvedDataSource = {
      ...oauthSource('gemini'),
      credentials: { kind: 'api-key', apiKey: API_KEY },
    }

    const error = await thrown(() => geminiConnector.executeRead!(invocation(source, 'models.list')))

    expect(error).toBeInstanceOf(CredentialsExpired)
    expect(error).toMatchObject({ status: 400, reason: 'API_KEY_INVALID' })
    expect(JSON.stringify([error.message, (error as CredentialsExpired).reason])).not.toContain(API_KEY)
  })

  it('leaves any other refusal as it was: the status and an excerpt of the body', async () => {
    for (const [status, body] of [[400, invalidArgument], [404, notFound]] as const) {
      googleAnswers(status, body)

      const error = await thrown(() => googleAnalyticsConnector.executeRead!(
        invocation(oauthSource('google-analytics'), 'properties.metadata.get', { propertyId: '123456' }),
      ))

      expect(error).not.toBeInstanceOf(CredentialsExpired)
      expect(error).not.toBeInstanceOf(ProviderConfigError)
      expect(error).not.toBeInstanceOf(ProviderRateLimited)
      expect(error.message).toMatch(new RegExp(`^google-analytics GET /v1beta/properties/123456/metadata HTTP ${status}: \\{`))
      expect(error).not.toHaveProperty('reason')
    }
  })

  it('refuses a mutation the same way, so the write is not reported as committed', async () => {
    googleAnswers(403, serviceDisabled('tasks.googleapis.com', 'Google Tasks API'))

    const error = await thrown(() => googleTasksConnector.executeMutation!(
      invocation(tasks, 'tasks.create', { tasklistId: 'list-1', title: 'Call back' }),
    ))

    expect(error).toBeInstanceOf(ProviderConfigError)
    expect(error).toMatchObject({ status: 403, reason: 'SERVICE_DISABLED' })
  })

  it('hands a connection test its typed refusal instead of text read for a status', async () => {
    googleAnswers(403, serviceDisabled('tasks.googleapis.com', 'Google Tasks API'))
    const disabled = await thrown(() => googleTasksConnector.test!(tasks))
    expect(disabled).toBeInstanceOf(ProviderConfigError)
    expect(disabled).toMatchObject({ status: 403, reason: 'SERVICE_DISABLED' })
    expect(disabled.message).toBe('google-tasks test permission/config error (403): SERVICE_DISABLED')

    googleAnswers(401, accessTokenExpired)
    const expired = await thrown(() => googleTasksConnector.test!(tasks))
    expect(expired).toBeInstanceOf(CredentialsExpired)
    expect(expired).toMatchObject({ status: 401, reason: 'ACCESS_TOKEN_EXPIRED' })
  })
})

/** A declarative connector whose requests go to a Google API host. */
function googleHostSpec(adapter: ConnectorAdapter): adapter is ConnectorAdapter & { rest: RestConnectorSpec } {
  const spec = adapter.rest
  if (!spec) return false
  const bases = [spec.baseUrl, ...spec.capabilities.map((op) => op.request.baseUrl)]
    .map((base) => (typeof base === 'object' ? base?.fallback : base))
  return bases.some((base) => typeof base === 'string' && /^https:\/\/[^/]*\.googleapis\.com(?:[/:]|$)/.test(base))
}

const googleSpecs = Object.values(adapters as Record<string, unknown>)
  .filter((value): value is ConnectorAdapter => typeof value === 'object' && value !== null && 'manifest' in value)
  .filter(googleHostSpec)
  .map((adapter) => adapter.rest)

function credentialsFor(spec: RestConnectorSpec): ConnectorCredentials {
  return spec.auth.kind === 'api-key' ? { kind: 'api-key', apiKey: API_KEY } : { kind: 'oauth2', accessToken: ACCESS_TOKEN }
}

/** One request through `spec`'s own transport settings. The probe names its
 *  host, since Vertex AI's base URL is a `{location}` template. */
function probe(spec: RestConnectorSpec) {
  return executeRestRequest(
    spec,
    { method: 'GET', path: 'probe', baseUrl: 'https://probe.googleapis.com/v1' },
    invocation({ ...oauthSource(spec.kind), credentials: credentialsFor(spec) }, 'probe'),
  )
}

describe('every Google declarative connector', () => {
  it('is found: all seventeen, Google Ads among them, on Google\'s error model', () => {
    expect(googleSpecs.map((spec) => spec.kind).sort()).toEqual([
      'firebase', 'gemini', 'google-ads', 'google-analytics', 'google-bigquery', 'google-cloud-storage',
      'google-contacts', 'google-gemini', 'google-meet', 'google-my-business', 'google-search',
      'google-search-console', 'google-slides', 'google-tasks', 'google-vertexai', 'googlechat', 'youtube',
    ])
    expect(googleSpecs.filter((spec) => spec.errorModel !== 'google').map((spec) => spec.kind)).toEqual([])
  })

  it.each(googleSpecs.map((spec) => [spec.kind, spec] as const))(
    '%s never reads a 403 SERVICE_DISABLED as an expired credential',
    async (_kind, spec) => {
      googleAnswers(403, serviceDisabled('probe.googleapis.com', 'Probe API'))

      const error = await thrown(() => probe(spec))

      expect(error).not.toBeInstanceOf(CredentialsExpired)
      expect(error).toHaveProperty('reason', 'SERVICE_DISABLED')
      expect(error).toBeInstanceOf(ProviderConfigError)
    },
  )

  it.each(googleSpecs.map((spec) => [spec.kind, spec] as const))(
    '%s reads a 401 as an expired credential',
    async (_kind, spec) => {
      googleAnswers(401, accessTokenExpired)

      expect(await thrown(() => probe(spec))).toBeInstanceOf(CredentialsExpired)
    },
  )
})
