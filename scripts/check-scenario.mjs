// Offline contract check against the built package. Every HTTP request is
// pinned to the local protocol peer. No provider account, key or model call.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createConnectorAdapterProvider, scenarioConnector } from '../dist/index.js'

const calls = []
const sessions = new Map()
const peer = createServer(async (req, res) => {
  const auth = req.headers.authorization
  if (auth === basic('expired')) return res.writeHead(401).end()
  if (auth === basic('limited')) return res.writeHead(429, { 'retry-after': '11' }).end()
  if (auth === basic('forbidden')) return res.writeHead(403).end()
  if (auth === basic('redirect')) return res.writeHead(307, { location: '/other' }).end()
  if (req.url !== '/mcp' || req.method !== 'POST' || ![basic('one'), basic('two')].includes(auth)) {
    return res.writeHead(400).end()
  }
  let data = ''
  for await (const chunk of req) data += chunk
  const { id, method, params } = JSON.parse(data)
  const reply = result => res.writeHead(200, { 'content-type': 'application/json' })
    .end(JSON.stringify({ id, jsonrpc: '2.0', result }))
  if (method === 'initialize') {
    const session = randomUUID()
    sessions.set(session, auth)
    res.setHeader('mcp-session-id', session)
    return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} } })
  }
  const session = req.headers['mcp-session-id']
  if (sessions.get(session) !== auth) return res.writeHead(403).end()
  if (method === 'notifications/initialized') return res.writeHead(202).end()
  if (method !== 'tools/call') return res.writeHead(400).end()
  sessions.delete(session)
  calls.push(params)
  if (params.arguments.model_id === 'missing') return reply({ isError: true, content: [{ type: 'text', text: auth }] })
  return reply({ structuredContent: { project: auth === basic('one') ? 'one' : 'two', tool: params.name } })
})
function basic(id) { return 'Basic ' + Buffer.from(id + ':local-only').toString('base64') }

peer.listen(0, '127.0.0.1')
await once(peer, 'listening')
const transport = globalThis.fetch
globalThis.fetch = async (url, init) => {
  assert.equal(url, 'https://mcp.scenario.com/mcp')
  assert.equal(init.redirect, 'error')
  return transport('http://127.0.0.1:' + peer.address().port + '/mcp', init)
}

try {
  const vault = new Map()
  const provider = createConnectorAdapterProvider({
    adapters: [scenarioConnector],
    async persistConnection({ connection, credentials }) {
      vault.set(connection.id, credentials)
      return { ...connection, secretRef: { id: connection.id } }
    },
    resolveDataSource: connection => ({
      id: connection.id, projectId: connection.owner.id, publishedAgentId: null,
      kind: 'scenario', label: 'Scenario', scopes: [], status: 'active',
      metadata: {}, consistencyModel: 'authoritative', credentials: vault.get(connection.id),
    }),
  })
  const connect = id => provider.connectApiKey({
    connectorId: 'scenario', owner: { type: 'user', id }, apiKey: id + ':local-only',
  })
  for (const [id, code] of Object.entries({
    expired: 'credential_invalid', limited: 'credential_rate_limited', forbidden: 'provider_failure', redirect: 'provider_failure',
  })) await assert.rejects(connect(id), { code })
  assert.equal(vault.size, 0)
  const [one, two] = await Promise.all([connect('one'), connect('two')])
  assert.equal(vault.size, 2)
  assert.ok(!JSON.stringify([one, two]).includes('local-only'))
  assert.deepEqual(calls.splice(0), Array(2).fill({ name: 'models_list', arguments: { limit: 1, response_format: 'json' } }))
  const invoke = (connection, action, input) => provider.invokeAction(connection, { connectionId: connection.id, action, input })
  const [list, schema] = await Promise.all([
    invoke(one, 'models.list', { modality: 'video', page_token: 'next' }),
    invoke(two, 'models.schema', { model_id: 'model_example' }),
  ])
  assert.deepEqual(list.output, { project: 'one', tool: 'models_list' })
  assert.deepEqual(schema.output, { project: 'two', tool: 'model_schema_get' })
  assert.deepEqual(calls.find(call => call.name === 'models_list').arguments,
    { filters: { modality: 'video' }, page_token: 'next', response_format: 'json' })
  assert.deepEqual(calls.find(call => call.name === 'model_schema_get').arguments,
    { model_id: 'model_example', response_format: 'json' })
  await assert.rejects(invoke(one, 'model_run', {}), { code: 'action_not_found' })
  await assert.rejects(invoke(one, 'models.list', { project_id: 'two' }), { reason: 'invalid_argument' })
  await assert.rejects(invoke(one, 'models.schema', { model_id: 'x', name: 'model_run' }), { reason: 'invalid_argument' })
  assert.equal(calls.length, 2)
  await assert.rejects(invoke(one, 'models.schema', { model_id: 'missing' }), {
    status: 502, message: 'Scenario did not return model information.',
  })
  assert.equal(sessions.size, 0)
  console.log('Scenario MCP: project isolation, reads, invalid scope, health, refusal redaction and redirects checked on loopback.')
} finally {
  globalThis.fetch = transport
  peer.close()
}
