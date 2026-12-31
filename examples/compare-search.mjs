// Compare retrieval on the same questions. See docs/host-search-and-phone.md.
import { readFileSync } from 'node:fs'
import {
  buildTangleSearchRequest, parseTangleSearchResult, ProviderProtocolError, TangleSearchClient,
} from '@tangle-network/agent-integrations/tangle-search'

const [mode = '--plan', ...extra] = process.argv.slice(2)
if (extra.length || !['--plan', '--replay', '--run'].includes(mode)) {
  throw new Error('node examples/compare-search.mjs [--plan|--replay|--run] < questions.json')
}
const { providers, cases } = JSON.parse(readFileSync(0, 'utf8'))
if (!Array.isArray(providers) || providers.length < 2 || new Set(providers).size !== providers.length ||
    providers.some(p => typeof p !== 'string' || !p) || !Array.isArray(cases) || !cases.length) {
  throw new Error('Supply distinct provider IDs and at least one question.')
}

// Validate the entire plan before the first billable request.
const top = 5
const plan = cases.flatMap(({ query, domain, responses }, i) => {
  if (typeof domain !== 'string' || !/^[a-z0-9-]+(?:[.][a-z0-9-]+)+$/i.test(domain)) {
    throw new Error('Use a source domain without a URL scheme or path.')
  }
  if (mode === '--run' && responses !== undefined) throw new Error('Use --replay for saved responses.')
  return providers.map(provider => ({
    request: buildTangleSearchRequest({ query, provider, maxResults: top }),
    row: { question: i + 1, provider, domain: domain.toLowerCase(), mode: mode.slice(2) },
    responses,
  }))
})

if (mode === '--plan') {
  console.log(JSON.stringify({ providers, questions: cases.length, requestsIfRun: plan.length, top }))
  process.exit(0)
}
const key = process.env.TANGLE_API_KEY
if (mode === '--run' && !key) throw new Error('Set TANGLE_API_KEY to run searches.')
const client = mode === '--run' ? new TangleSearchClient({ apiKey: key }) : null

for (const { request, row, responses } of plan) {
  try {
    const result = client
      ? await client.search({ query: request.query, provider: row.provider, maxResults: top })
      : parseTangleSearchResult(responses?.[row.provider], request)
    const index = result.data.slice(0, top).findIndex(hit => {
      const host = new URL(hit.url).hostname
      return host === row.domain || host.endsWith('.' + row.domain)
    })
    console.log(JSON.stringify({
      ...row, id: result.id, billedCost: result.usage.billed_cost,
      outcome: index < 0 ? 'miss' : 'hit', rank: index < 0 ? null : index + 1,
    }))
  } catch (error) {
    const reason = error instanceof ProviderProtocolError ? error.code : 'request_failed'
    console.log(JSON.stringify({ ...row, outcome: 'unavailable', reason, billedCost: null }))
    process.exitCode = 1
  }
}
