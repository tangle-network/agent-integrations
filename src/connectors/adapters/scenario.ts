import { retryAfterMs } from '../../http/response-json.js'
import { McpHttpClient } from '../../mcp.js'
import {
  CredentialsExpired,
  InvalidCapabilityArgument,
  ProviderConfigError,
  ProviderRateLimited,
  ProviderRequestError,
  type ConnectorAdapter,
  type ResolvedDataSource,
} from '../types.js'

const modalities = ['image', 'video', 'audio', '3d']

// The project comes from the credential. Never expose the provider's dynamic
// dispatcher or forward a caller-supplied tool name, project, URL or prompt.
export const scenarioConnector: ConnectorAdapter = {
  manifest: {
    kind: 'scenario',
    displayName: 'Scenario',
    description: 'Browse the image, video, audio and 3D models available to your Scenario project and inspect their inputs over MCP. This connection cannot run models or modify assets.',
    auth: { kind: 'api-key', hint: 'Enter the Scenario project API key and secret together as KEY:SECRET.' },
    category: 'other',
    defaultConsistencyModel: 'authoritative',
    capabilities: [
      {
        name: 'models.list',
        class: 'read',
        description: 'List models available to this project. Pass the previous nextPaginationToken as page_token to continue.',
        parameters: {
          type: 'object',
          properties: {
            modality: { type: 'string', enum: modalities },
            page_token: { type: 'string', minLength: 1 },
          },
          additionalProperties: false,
        },
      },
      {
        name: 'models.schema',
        class: 'read',
        description: 'Inspect the accepted inputs, defaults and constraints for a model from models.list.',
        parameters: {
          type: 'object',
          properties: { model_id: { type: 'string', minLength: 1 } },
          required: ['model_id'],
          additionalProperties: false,
        },
      },
    ],
  },
  async test(source) {
    await read(source, 'models_list', { limit: 1 })
    return { ok: true }
  },
  async executeRead({ source, capabilityName, args }) {
    if (capabilityName === 'models.list') {
      const { modality, page_token } = args
      if (Object.keys(args).some(key => key !== 'modality' && key !== 'page_token')
        || (modality !== undefined && (typeof modality !== 'string' || !modalities.includes(modality)))
        || (page_token !== undefined && (typeof page_token !== 'string' || !page_token.trim()))) {
        throw new InvalidCapabilityArgument('Pass only a model modality or a page token.', 'models.list')
      }
      return read(source, 'models_list', {
        ...(modality ? { filters: { modality } } : {}),
        ...(page_token ? { page_token } : {}),
      })
    }
    if (capabilityName !== 'models.schema' || Object.keys(args).length !== 1
      || typeof args.model_id !== 'string' || !args.model_id.trim()) {
      throw new InvalidCapabilityArgument('Choose one model ID from models.list.', 'model_id')
    }
    return read(source, 'model_schema_get', { model_id: args.model_id })
  },
}

async function read(source: ResolvedDataSource, tool: 'models_list' | 'model_schema_get', args: Record<string, unknown>) {
  const { credentials, id } = source
  if (credentials.kind !== 'api-key' || !/^[^:\s]+:[^:\s]+$/.test(credentials.apiKey)) {
    throw new CredentialsExpired('Enter the Scenario project key and secret as KEY:SECRET.', id)
  }
  // One handshake per invocation. Session ids and Basic credentials must never
  // survive a credential rotation or escape into another connection.
  const signal = AbortSignal.timeout(20_000)
  let response: Response | undefined
  const client = new McpHttpClient({
    url: 'https://mcp.scenario.com/mcp',
    headers: { Authorization: `Basic ${Buffer.from(credentials.apiKey).toString('base64')}` },
    fetchImpl: async (url, init) => {
      response = await fetch(url, { ...init, redirect: 'error', signal })
      return response
    },
  })
  try {
    const result = await client.callTool(tool, { ...args, response_format: 'json' })
    if (!result.isError && (result.structured != null || result.content.length > 0)) {
      return { data: result.structured ?? result.content, fetchedAt: Date.now() }
    }
  } catch {
    // Never forward provider bodies, session ids or JSON-RPC errors to callers.
    const status = response?.status
    if (status === 401) throw new CredentialsExpired('Scenario rejected the project key.', id, { status })
    if (status === 403) throw new ProviderConfigError('Scenario denied model access for this project.', id, { status })
    if (status === 429) throw new ProviderRateLimited('Scenario rate limit reached.', id, {
      status, retryAfterMs: retryAfterMs(response!.headers.get('retry-after')),
    })
    if (status && status >= 400) throw new ProviderRequestError('Scenario refused the model lookup.', id, { status })
  }
  throw new ProviderRequestError('Scenario did not return model information.', id, { status: 502 })
}
