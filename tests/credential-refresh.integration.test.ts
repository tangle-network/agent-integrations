import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import {
  InMemoryConnectionStore,
  InMemoryIntegrationSecretStore,
  IntegrationHub,
  createConnectionCredentialResolver,
  createCredentialBackedAdapterProvider,
  refreshAccessToken,
  runIntegrationHealthcheck,
  tiktok,
  twitter,
  type ConnectorAdapter,
  type IntegrationConnection,
  type IntegrationSecretStore,
} from '../src/index'

const hour = 3_600_000
const start = Date.parse('2026-05-05T00:00:00.000Z')
const owner = { type: 'user' as const, id: 'user_1' }
const secretRef = { provider: 'vault', id: 'notes' }

/** A token endpoint that accepts each refresh token once, like providers that rotate them. */
let validRefreshToken: string
let issued: number
let outage: number | undefined
let beforeRefusal: () => Promise<void>
let tokenUrl: string
const server = createServer(async (request, response) => {
  let body = ''
  for await (const chunk of request) body += chunk
  const answer = (status: number, json: unknown) =>
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json))
  if (outage) return answer(outage, { error: 'temporarily_unavailable' })
  if (new URLSearchParams(body).get('refresh_token') !== validRefreshToken) {
    await beforeRefusal()
    return answer(400, { error: 'invalid_grant' })
  }
  issued += 1
  validRefreshToken = `refresh-${issued}`
  answer(200, { access_token: `access-${issued}`, refresh_token: validRefreshToken, expires_in: 3600 })
})

let clock: number
let secrets: InMemoryIntegrationSecretStore
let connections: InMemoryConnectionStore
let usedTokens: string[]
const now = () => new Date(clock)
const notes: ConnectorAdapter = {
  manifest: {
    kind: 'notes',
    displayName: 'Notes',
    description: 'Read notes.',
    auth: { kind: 'none' },
    category: 'doc',
    defaultConsistencyModel: 'authoritative',
    capabilities: [{ name: 'notes.search', class: 'read', description: 'Search.', parameters: {} }],
  },
  async executeRead({ source }) {
    usedTokens.push(source.credentials.kind === 'oauth2' ? source.credentials.accessToken : '')
    return { data: [], fetchedAt: clock }
  },
  async test() {
    return { ok: true }
  },
  async refreshToken(credentials) {
    if (credentials.kind !== 'oauth2') throw new Error('unexpected credentials')
    const tokens = await refreshAccessToken({
      tokenUrl,
      clientId: 'client',
      clientSecret: 'secret',
      refreshToken: credentials.refreshToken!,
    })
    return {
      kind: 'oauth2',
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: clock + tokens.expiresIn! * 1000,
    }
  },
}

beforeAll(async () => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  tokenUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/token`
})
afterAll(() => { server.close() })
afterEach(() => { vi.unstubAllGlobals() })
beforeEach(async () => {
  clock = start
  issued = 0
  validRefreshToken = 'refresh-0'
  outage = undefined
  beforeRefusal = async () => {}
  usedTokens = []
  secrets = new InMemoryIntegrationSecretStore()
  connections = new InMemoryConnectionStore()
  // What a completed sign-in stores: the connection carries the access token's own expiry.
  secrets.put(secretRef, { kind: 'oauth2', accessToken: 'access-0', refreshToken: 'refresh-0', expiresAt: start + hour })
  await connections.put({
    id: 'conn', owner, providerId: 'first-party', connectorId: 'notes', status: 'active', grantedScopes: [], secretRef,
    createdAt: new Date(start).toISOString(), updatedAt: new Date(start).toISOString(),
    expiresAt: new Date(start + hour).toISOString(),
  })
})

const stored = async () => (await connections.get('conn')) as IntegrationConnection

it('keeps a connection usable after its access token expires, and through an outage of the token endpoint', async () => {
  const hub = new IntegrationHub({
    providers: [createCredentialBackedAdapterProvider({ adapters: [notes], secrets, connections, now })],
    store: connections,
    capabilitySecret: 'secret',
    now,
  })
  const { token } = await hub.issueCapability({
    subject: { type: 'sandbox', id: 'sandbox_1' },
    connectionId: 'conn',
    scopes: [],
    allowedActions: ['notes.search'],
    ttlMs: 24 * hour,
  })
  const search = () => hub.invokeWithCapability(token, { action: 'notes.search', input: {} })

  await search()
  clock += 2 * hour
  outage = 503
  await expect(search()).rejects.toThrow('503')
  expect((await stored()).status).toBe('active')
  outage = undefined
  await search()
  clock += 2 * hour
  expect((await runIntegrationHealthcheck({ connection: await stored(), now })).checks[0]).toMatchObject({
    id: 'connection-active',
    status: 'healthy',
  })
  await search()
  expect(usedTokens).toEqual(['access-0', 'access-1', 'access-2'])

  // A refused refresh token is final until the person connects again.
  clock += 2 * hour
  validRefreshToken = 'revoked-by-provider'
  await expect(search()).rejects.toThrow('invalid_grant')
  expect((await stored()).status).toBe('expired')
  await expect(search()).rejects.toMatchObject({ code: 'connection_not_active' })
})

it('uses the tokens another process stored when that process redeemed the refresh token first', async () => {
  clock += 2 * hour
  let markSaved!: () => void
  const saved = new Promise<void>((resolve) => { markSaved = resolve })
  // The refusal reaches the slower process after the faster one stored its tokens.
  beforeRefusal = () => saved
  // Each process has its own store client over the same storage.
  const processStore = (): IntegrationSecretStore => ({
    get: (ref) => secrets.get(ref),
    put: (ref, credentials) => { secrets.put(ref, credentials); markSaved() },
    delete: (ref) => secrets.delete(ref),
  })
  const connection = await stored()
  const resolved = await Promise.all([1, 2].map(() => createConnectionCredentialResolver({
    secrets: processStore(), connections, adapters: [notes], now,
  })(connection)))

  expect(resolved.map(({ credentials }) => credentials)).toMatchObject([{ accessToken: 'access-1' }, { accessToken: 'access-1' }])
  expect(secrets.get(secretRef)).toMatchObject({ refreshToken: 'refresh-1' })
  expect((await stored()).status).toBe('active')
})

// These two send their own token request instead of calling refreshAccessToken.
it.each([
  tiktok({ clientId: 'client', clientSecret: 'secret' }),
  twitter({ clientId: 'client', clientSecret: 'secret' }),
])('keeps a $manifest.kind connection through an outage of its token endpoint, and ends it on a refusal', async (adapter) => {
  const send = fetch
  vi.stubGlobal('fetch', (_providerUrl: string, init: RequestInit) => send(tokenUrl, init))
  await connections.put({ ...await stored(), connectorId: adapter.manifest.kind })
  const resolve = createConnectionCredentialResolver({ secrets, connections, adapters: [adapter], now })
  clock += 2 * hour

  outage = 503
  await expect(resolve(await stored())).rejects.toThrow('503')
  expect((await stored()).status).toBe('active')

  outage = undefined
  validRefreshToken = 'revoked-by-provider'
  await expect(resolve(await stored())).rejects.toThrow('invalid_grant')
  expect((await stored()).status).toBe('expired')
})
