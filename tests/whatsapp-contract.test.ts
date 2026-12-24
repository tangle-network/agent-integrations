/** The examples of the WhatsApp contract shared with Hub and its apps, sections 1 and 2. */
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { whatsappConnector } from '../src/connectors/adapters/whatsapp.js'
import { whatsappBusiness } from '../src/connectors/adapters/whatsapp-business.js'
import type { ConnectorAdapter, ResolvedDataSource } from '../src/connectors/types.js'
import { buildMessagingReply, buildMetaWhatsappSend, isTemplateValue, normalizeConversationEvent, type MetaWhatsappSend } from '../src/conversation-events/index.js'
import { downloadMetaMedia, META_GRAPH_URL, META_GRAPH_VERSION, metaFailure } from '../src/webhooks/index.js'

afterEach(() => vi.unstubAllGlobals())

const TO = '+12025550118'
const adapters: Record<MetaWhatsappSend['provider'], ConnectorAdapter> = {
  whatsapp: whatsappConnector,
  'whatsapp-business': whatsappBusiness({ clientId: 'client', clientSecret: 'secret' }),
}
const providers = ['whatsapp', 'whatsapp-business'] as const
const source = (kind: MetaWhatsappSend['provider']): ResolvedDataSource => ({
  id: 'src_1', projectId: 'p', publishedAgentId: null, kind, label: 'WhatsApp', consistencyModel: 'advisory', scopes: [], status: 'active',
  metadata: { wabaId: '900100', phoneNumberId: '100200300' },
  credentials: kind === 'whatsapp' ? { kind: 'api-key', apiKey: 'test-token' } : { kind: 'oauth2', accessToken: 'test-token' },
})
function meta(...answers: Array<Response | (() => Response)>) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fake = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init })
    const answer = answers[Math.min(calls.length, answers.length) - 1]!
    return typeof answer === 'function' ? answer() : answer
  })
  vi.stubGlobal('fetch', fake)
  return { calls, fake: fake as unknown as typeof fetch, body: (i = 0) => JSON.parse(String(calls[i]!.init.body)) as Record<string, unknown> }
}
const sent = () => Response.json({ messages: [{ id: 'wamid.OUT1' }] })
/** Plan with the builder, then run the planned action, as Hub does. */
function send(input: MetaWhatsappSend) {
  const plan = buildMetaWhatsappSend(input)
  if (!plan.ok) throw new Error(plan.message)
  return adapters[input.provider].executeMutation!({ source: source(input.provider), capabilityName: plan.reply.action.slice(input.provider.length + 1),
    args: plan.reply.input, idempotencyKey: plan.reply.idempotencyKey })
}
const base = (provider: MetaWhatsappSend['provider']) => ({ provider, phoneNumberId: '100200300', to: TO, operationId: 'op-1' })
const templateContent = {
  kind: 'template' as const, name: 'job_question_waiting', language: 'en',
  parameters: [{ name: 'first_name', value: 'Mia' }, { name: 'topic', value: 'door hardware, RFI 14' }, { name: 'job_name', value: 'Harbor Hall' }],
  button: { payload: 'tap_01HZX' },
}

describe('one Graph version', () => {
  it('is v26.0 in every WhatsApp address', () => {
    expect(META_GRAPH_VERSION).toBe('v26.0')
    expect(META_GRAPH_URL).toBe('https://graph.facebook.com/v26.0')
    expect(whatsappConnector.rest!.baseUrl).toBe(META_GRAPH_URL)
    expect(adapters['whatsapp-business'].manifest.auth).toMatchObject({ authorizationUrl: 'https://www.facebook.com/v26.0/dialog/oauth', tokenUrl: `${META_GRAPH_URL}/oauth/access_token` })
  })
})

describe.each(providers)('%s sends', provider => {
  it('sends text without quoting anything', async () => {
    const graph = meta(sent)
    await send({ ...base(provider), callbackData: 'lmsg_abc', content: { kind: 'text', text: 'Westgrove Builders: is the tile on site?' } })
    expect(graph.calls[0]!.url).toBe('https://graph.facebook.com/v26.0/100200300/messages')
    expect(graph.body()).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: '+12025550118',
      type: 'text', text: { body: 'Westgrove Builders: is the tile on site?' }, biz_opaque_callback_data: 'lmsg_abc' })
  })

  it('sends a template with named values and its button', async () => {
    const graph = meta(sent)
    await send({ ...base(provider), callbackData: 'lmsg_abd', content: templateContent })
    expect(graph.body()).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: '+12025550118', type: 'template',
      template: { name: 'job_question_waiting', language: { code: 'en' }, components: [
        { type: 'body', parameters: [
          { type: 'text', parameter_name: 'first_name', text: 'Mia' },
          { type: 'text', parameter_name: 'topic', text: 'door hardware, RFI 14' },
          { type: 'text', parameter_name: 'job_name', text: 'Harbor Hall' }] },
        { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: 'tap_01HZX' }] }] },
      biz_opaque_callback_data: 'lmsg_abd' })
  })

  it('omits the callback field when there is none', async () => {
    const graph = meta(sent)
    await send({ ...base(provider), content: { kind: 'text', text: 'Hi' } })
    expect(graph.body()).not.toHaveProperty('biz_opaque_callback_data')
  })

  it('answers a tap by quoting it, with the plus on the number', async () => {
    const graph = meta(sent)
    const plan = buildMessagingReply({ provider, type: `${provider}.message.received`, payload: { wabaId: '900100', phoneNumberId: '100200300',
      message: { id: 'wamid.IN1', from: '12025550118', timestamp: '1798048800', type: 'button', button: { text: 'Show question', payload: 'tap_01HZX' } } } }, 'This request is closed.', 'op-2')
    if (!plan.ok) throw new Error(plan.message)
    expect(plan.reply.input.to).toBe('+12025550118')
    await adapters[provider].executeMutation!({ source: source(provider), capabilityName: 'messages.reply', args: { ...plan.reply.input, callbackData: 'lmsg_abe' }, idempotencyKey: 'op-2' })
    expect(graph.body()).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: '+12025550118', type: 'text',
      text: { body: 'This request is closed.' }, context: { message_id: 'wamid.IN1' }, biz_opaque_callback_data: 'lmsg_abe' })
  })
})

const recipientSends: Array<[MetaWhatsappSend['provider'], string, Record<string, unknown>]> = [
  ['whatsapp', 'messages.send', { text: 'Hi' }],
  ['whatsapp', 'messages.reply', { text: 'Hi', replyToMessageId: 'wamid.IN1' }],
  ['whatsapp', 'template.send', { templateName: 'hello', language: 'en' }],
  ['whatsapp', 'media.send', { type: 'image', media: 'https://assets.example.test/a.png' }],
  ['whatsapp', 'messages.react', { messageId: 'wamid.IN1', emoji: '👍' }],
  ['whatsapp-business', 'messages.reply', { text: 'Hi', replyToMessageId: 'wamid.IN1' }],
  ['whatsapp-business', 'send_text_message', { body: 'Hi' }],
  ['whatsapp-business', 'send_template_message', { template: 'hello', language: 'en' }],
]
describe.each(recipientSends)('%s %s recipient', (provider, capabilityName, args) => {
  const run = (to: unknown, extra: Record<string, unknown> = {}) => adapters[provider].executeMutation!({
    source: source(provider), capabilityName, idempotencyKey: 'k', args: { ...args, phoneNumberId: '100200300', to, ...extra } })

  it.each(['12025550118', '+12025550118'])('always reaches Meta with the plus (%s)', async to => {
    const graph = meta(sent)
    await run(to)
    expect(graph.body().to).toBe('+12025550118')
  })
  it.each(['', '+', '++12025550118', '02025550118', '202-555-0118', '123456', '1234567890123456', 12025550118, undefined])('refuses %s before any request', async to => {
    const graph = meta(sent)
    await expect(run(to)).rejects.toMatchObject({ name: 'InvalidCapabilityArgument', field: 'to' })
    expect(graph.calls).toHaveLength(0)
  })
  it('refuses a sender that is not this connection, or no Meta ID at all', async () => {
    const graph = meta(sent)
    await expect(run(TO, { phoneNumberId: provider === 'whatsapp' ? 'not-an-id' : '999' })).rejects.toThrow(/phoneNumberId/)
    expect(graph.calls).toHaveLength(0)
  })
})

describe('template refusals', () => {
  const template = (change: Partial<typeof templateContent>) => buildMetaWhatsappSend({ ...base('whatsapp'), content: { ...templateContent, ...change } })
  const value = (text: string) => template({ parameters: [{ name: 'topic', value: text }] }).ok

  it.each(['', '   ', 'a\nb', 'a\r\nb', 'a\tb', 'a     b', 'a\u2028b', 'x'.repeat(201)])('refuses the value %j', text => expect(value(text)).toBe(false))
  it.each(['a    b', 'x'.repeat(200), 'Año "nuevo", 50%'])('accepts the value %j', text => expect(value(text)).toBe(true))
  it('refuses a bad name, language, payload or set of values', () => {
    const one = { name: 'topic', value: 'x' }
    expect(template({ name: 'Job Question' }).ok).toBe(false)
    expect(template({ language: 'english' }).ok).toBe(false)
    expect(template({ language: 'en_US' }).ok).toBe(true)
    expect(template({ button: { payload: 'x'.repeat(129) } }).ok).toBe(false)
    expect(template({ button: { payload: 'x'.repeat(128) } }).ok).toBe(true)
    expect(template({ parameters: [one, one] }).ok).toBe(false)
    expect(template({ parameters: Array.from({ length: 11 }, (_, i) => ({ ...one, name: `v_${i}` })) }).ok).toBe(false)
    expect(template({ parameters: Array.from({ length: 10 }, (_, i) => ({ ...one, name: `v_${i}` })) }).ok).toBe(true)
  })
  it('refuses a send that is not for a real number, line or operation', () => {
    const text = (change: Partial<MetaWhatsappSend>) => buildMetaWhatsappSend({ ...base('whatsapp'), content: { kind: 'text', text: 'Hi' }, ...change }).ok
    expect(text({})).toBe(true)
    expect(text({ to: 'Mia' })).toBe(false)
    expect(text({ phoneNumberId: 'abc' })).toBe(false)
    expect(text({ operationId: '' })).toBe(false)
    expect(text({ callbackData: 'x'.repeat(257) })).toBe(false)
    expect(text({ content: { kind: 'text', text: 'x'.repeat(4097) } })).toBe(false)
    expect(text({ provider: 'telegram' as never })).toBe(false)
  })
  it.each([['whatsapp', 'template.send', 'templateName'], ['whatsapp-business', 'send_template_message', 'template']] as const)('%s refuses values that are not Meta\'s array', async (provider, capabilityName, nameKey) => {
    const graph = meta(sent)
    const run = (args: Record<string, unknown>) => adapters[provider].executeMutation!({ source: source(provider), capabilityName, idempotencyKey: 'k', args: { phoneNumberId: '100200300', to: TO, [nameKey]: 'hello', language: 'en', ...args } })
    await expect(run({ components: { body: { parameters: [] } } })).rejects.toMatchObject({ field: 'components' })
    await expect(run({ callbackData: 'x'.repeat(257) })).rejects.toMatchObject({ field: 'callbackData' })
    if (provider === 'whatsapp') await expect(run({ parameters: ['Mia'] })).rejects.toMatchObject({ field: 'parameters' })
    expect(graph.calls).toHaveLength(0)
  })
})

describe.each(providers)('%s reads', provider => {
  const read = (capabilityName: string, args: Record<string, unknown>) => adapters[provider].executeRead!({ source: source(provider), capabilityName, args, idempotencyKey: 'r' })

  it('reads the number', async () => {
    const graph = meta(Response.json({ id: '100200300', display_phone_number: '+1 202-555-0100', verified_name: 'Example Name, Inc.', name_status: 'APPROVED', quality_rating: 'GREEN' }))
    expect((await read('numbers.get', { phoneNumberId: '100200300' })).data).toEqual({ phoneNumberId: '100200300', displayPhoneNumber: '+1 202-555-0100',
      verifiedName: 'Example Name, Inc.', nameStatus: 'APPROVED', quality: 'GREEN' })
    expect(graph.calls[0]!.url).toBe('https://graph.facebook.com/v26.0/100200300?fields=id,display_phone_number,verified_name,name_status,quality_rating')
  })
  it('reads values Meta adds later as UNKNOWN', async () => {
    meta(Response.json({ id: '100200300', display_phone_number: '+1 202-555-0100', name_status: 'SOMETHING_NEW', quality_rating: 'NA' }))
    expect((await read('numbers.get', { phoneNumberId: '100200300' })).data).toMatchObject({ verifiedName: null, nameStatus: 'UNKNOWN', quality: 'UNKNOWN' })
  })
  it('refuses an answer about another number', async () => {
    meta(Response.json({ id: '5', display_phone_number: '+1 202-555-0101' }))
    await expect(read('numbers.get', { phoneNumberId: '100200300' })).rejects.toThrow(/unreadable/)
  })

  const row = (change: Record<string, unknown> = {}) => ({ id: '900', name: 'job_question_waiting', language: 'en', status: 'approved', category: 'Utility', components: [
    { type: 'BODY', text: 'Hello {{first_name}}, about {{topic}} on {{ job_name }}. {{first_name}}?' }, { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Show question' }] }], ...change })
  it('reads every template page on our own address and keeps exact matches', async () => {
    const graph = meta(
      Response.json({ data: [row(), row({ id: '901', name: 'job_question_waiting_2' }), row({ id: '902', language: 'es' })], paging: { cursors: { after: 'CUR' }, next: 'https://elsewhere.example.test/?access_token=x' } }),
      Response.json({ data: [row({ id: '903', status: undefined, category: 'NEW_KIND', components: undefined })] }))
    expect((await read('templates.list', { wabaId: '900100', name: 'job_question_waiting', language: 'en' })).data).toEqual([
      { id: '900', name: 'job_question_waiting', language: 'en', status: 'APPROVED', category: 'UTILITY',
        body: 'Hello {{first_name}}, about {{topic}} on {{ job_name }}. {{first_name}}?', parameterNames: ['first_name', 'topic', 'job_name'], buttons: ['Show question'] },
      { id: '903', name: 'job_question_waiting', language: 'en', status: 'UNKNOWN', category: 'NEW_KIND', body: '', parameterNames: [], buttons: [] }])
    const urls = graph.calls.map(call => new URL(call.url))
    expect(urls.map(url => url.origin + url.pathname)).toEqual(Array(2).fill('https://graph.facebook.com/v26.0/900100/message_templates'))
    expect(urls[0]!.searchParams.get('fields')).toBe('id,name,status,category,language,components')
    expect(urls[0]!.searchParams.get('name')).toBe('job_question_waiting')
    expect(urls[1]!.searchParams.get('after')).toBe('CUR')
  })
  it('stops at 500 templates', async () => {
    let page = 0
    const graph = meta(() => Response.json({ data: Array.from({ length: 100 }, (_, i) => row({ id: `${page}_${i}` })), paging: { cursors: { after: `c${++page}` }, next: 'https://graph.facebook.com/next' } }))
    expect((await read('templates.list', { wabaId: '900100' })).data).toHaveLength(500)
    expect(graph.calls).toHaveLength(5)
  })
  it('declares both reads', () => {
    expect(adapters[provider].manifest.capabilities.filter(c => c.class === 'read').map(c => c.name)).toEqual(expect.arrayContaining(['numbers.get', 'templates.list']))
  })
})
it('an OAuth connection reads only its own account and number', async () => {
  const graph = meta(sent)
  const read = (capabilityName: string, args: Record<string, unknown>) => adapters['whatsapp-business'].executeRead!({ source: source('whatsapp-business'), capabilityName, args, idempotencyKey: 'r' })
  await expect(read('numbers.get', { phoneNumberId: '7' })).rejects.toThrow(/does not match/)
  await expect(read('templates.list', { wabaId: '7' })).rejects.toThrow(/does not match/)
  expect(graph.calls).toHaveLength(0)
})

describe('Meta refusals', () => {
  it.each([
    [131047, 'window_closed', 'failed'], [131026, 'not_on_whatsapp', 'failed'], [131030, 'not_allowed_recipient', 'failed'], [131021, 'same_number', 'failed'],
    [4, 'too_many', 'retry'], [80007, 'too_many', 'retry'], [130429, 'too_many', 'retry'], [131056, 'too_many', 'retry'], [131048, 'quality_limited', 'failed'],
    [130472, 'not_delivered_by_meta', 'failed'], [131049, 'not_delivered_by_meta', 'failed'], [131050, 'person_opted_out', 'failed'],
    [132001, 'template_unavailable', 'failed'], [132007, 'template_unavailable', 'failed'], [132015, 'template_unavailable', 'failed'], [132016, 'template_unavailable', 'failed'],
    [132000, 'template_invalid', 'failed'], [132005, 'template_invalid', 'failed'], [132012, 'template_invalid', 'failed'],
    [100, 'message_invalid', 'failed'], [131008, 'message_invalid', 'failed'], [131009, 'message_invalid', 'failed'], [131051, 'message_invalid', 'failed'],
    [131052, 'media_failed', 'failed'], [131053, 'media_failed', 'failed'], [131042, 'payment_needed', 'failed'],
    [368, 'account_blocked', 'failed'], [130497, 'account_blocked', 'failed'], [131031, 'account_blocked', 'failed'],
    [3, 'access_lost', 'failed'], [10, 'access_lost', 'failed'], [190, 'access_lost', 'failed'], [200, 'access_lost', 'failed'], [299, 'access_lost', 'failed'], [131005, 'access_lost', 'failed'],
    [131037, 'name_not_approved', 'failed'], [133010, 'number_not_registered', 'failed'],
    [1, 'unknown', 'uncertain'], [2, 'unknown', 'uncertain'], [131000, 'unknown', 'uncertain'], [131016, 'unknown', 'uncertain'], [131057, 'unknown', 'uncertain'], [133004, 'unknown', 'uncertain'],
  ] as const)('reads code %i as %s, %s', (code, reason, result) => {
    // A 500 shows that a code in the table wins over the HTTP status.
    expect(metaFailure({ code, httpStatus: 500, from: 'response' })).toEqual({ reason, result })
    expect(metaFailure({ code, from: 'status' })).toEqual({ reason, result: 'failed' })
  })
  it.each([[429, 'too_many', 'retry'], [400, 'unknown', 'failed'], [499, 'unknown', 'failed'], [408, 'unknown', 'uncertain'], [500, 'unknown', 'uncertain'], [undefined, 'unknown', 'uncertain']] as const)(
    'reads HTTP %s without a known code as %s, %s', (httpStatus, reason, result) => {
      expect(metaFailure({ httpStatus, from: 'response' })).toEqual({ reason, result })
      expect(metaFailure({ code: 300, httpStatus, from: 'response' })).toEqual({ reason, result })
    })

  describe.each(providers)('%s keeps the code on a refused send', provider => {
    const refuse = (status: number, code?: number) => {
      // The code sits after a long message, past the excerpt kept in the error text.
      meta(Response.json({ error: { message: `(#${code}) ${'x'.repeat(400)}`, type: 'OAuthException', ...(code === undefined ? {} : { code }) } }, { status }))
      return expect(send({ ...base(provider), content: { kind: 'text', text: 'Hi' } })).rejects
    }
    it('for a closed window', () => refuse(400, 131047).toMatchObject({ name: 'ProviderRequestError', status: 400, body: { error: { code: 131047 } } }))
    it('for a blocked account, which reconnecting cannot fix', () => refuse(403, 131031).toMatchObject({ name: 'ProviderRequestError', status: 403, body: { error: { code: 131031 } } }))
    it('for a dead token', () => refuse(400, 190).toMatchObject({ name: 'CredentialsExpired', status: 400, body: { error: { code: 190 } } }))
    it('and the status when there is no code', () => refuse(500).toMatchObject({ name: 'ProviderRequestError', status: 500 }))
  })
})

describe('incoming WhatsApp content', () => {
  const message = (change: Record<string, unknown>) => ({ provider: 'whatsapp', type: 'whatsapp.message.received', payload: { wabaId: '900100', phoneNumberId: '100200300',
    message: { id: 'wamid.IN2', from: '12025550118', timestamp: '1798048800', ...change } } })
  const read = (change: Record<string, unknown>) => {
    const result = normalizeConversationEvent(message(change), { whatsappContent: true })
    if (!result.ok) throw new Error(result.message)
    return result.event
  }
  const tap = { type: 'button', button: { text: 'Show question', payload: 'tap_01HZX' }, context: { from: '12025550100', id: 'wamid.OUT1' } }

  it('reads a tap on a template button', () => {
    expect(read(tap)).toEqual({
      version: 1, provider: 'whatsapp', eventType: 'whatsapp.message.received', operation: 'created',
      eventId: 'wamid.IN2', conversationId: '100200300:12025550118', parentEventIds: ['wamid.OUT1'],
      sender: { id: '12025550118', address: '+12025550118', displayName: null },
      destinations: [{ kind: 'chat', id: '100200300', address: null, displayName: null }],
      subject: null, text: 'Show question', html: null, attachments: [], occurredAt: 1798048800000,
      transport: 'whatsapp', isGroup: false, historyOnly: false,
      content: { kind: 'button', body: 'Show question', payload: 'tap_01HZX' },
    })
  })

  it('changes nothing for callers that do not ask', () => {
    for (const change of [tap, { type: 'reaction', reaction: { message_id: 'wamid.OUT1', emoji: '👍' } }, { type: 'location', location: { latitude: 1, longitude: 2 } }]) {
      expect(normalizeConversationEvent(message(change))).toMatchObject({ ok: false, code: 'unsupported_event' })
    }
    const text = normalizeConversationEvent(message({ type: 'text', text: { body: 'Yes' }, context: { id: 'wamid.OUT1' } }))
    expect(text).toMatchObject({ ok: true, event: { text: 'Yes', parentEventIds: [] } })
    expect(text.ok && 'content' in text.event).toBe(false)
    expect(normalizeConversationEvent(message({ type: 'image', image: { id: 'm1', caption: 5 } }))).toMatchObject({ ok: false, code: 'invalid_payload' })
  })

  const digest = createHash('sha256').update('photo')
  const hex = digest.copy().digest('hex'), base64 = digest.digest('base64')
  it.each([
    ['text', { type: 'text', text: { body: 'Yes' } }, { kind: 'text', body: 'Yes' }, 'Yes'],
    ['photo and caption', { type: 'image', image: { id: 'm1', mime_type: 'image/jpeg', sha256: base64, caption: 'Lobby floor' } }, { kind: 'image', body: 'Lobby floor', media: { id: 'm1', contentType: 'image/jpeg', fileName: null, sha256: hex } }, 'Lobby floor'],
    ['PDF', { type: 'document', document: { id: 'm2', mime_type: 'application/pdf', filename: 'plan.pdf', sha256: hex.toUpperCase() } }, { kind: 'document', body: null, media: { id: 'm2', contentType: 'application/pdf', fileName: 'plan.pdf', sha256: hex } }, ''],
    ['voice note', { type: 'audio', audio: { id: 'm3', mime_type: 'audio/ogg; codecs=opus', voice: true } }, { kind: 'voice', body: null, media: { id: 'm3', contentType: 'audio/ogg; codecs=opus', fileName: null, sha256: null } }, ''],
    ['photo with a blank caption', { type: 'image', image: { id: 'm5', caption: ' ' } }, { kind: 'image', body: null, media: { id: 'm5', contentType: null, fileName: null, sha256: null } }, ''],
    ['audio file', { type: 'audio', audio: { id: 'm4', voice: false } }, { kind: 'audio', body: null, media: { id: 'm4', contentType: null, fileName: null, sha256: null } }, ''],
    ['list choice', { type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'row-2', title: 'Grout' } } }, { kind: 'choice', body: 'Grout', choiceId: 'row-2' }, 'Grout'],
    ['button choice', { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'yes', title: 'Yes' } } }, { kind: 'choice', body: 'Yes', choiceId: 'yes' }, 'Yes'],
    ['reaction', { type: 'reaction', reaction: { message_id: 'wamid.OUT1', emoji: '👍' } }, { kind: 'reaction', emoji: '👍', targetId: 'wamid.OUT1' }, ''],
    ['removed reaction', { type: 'reaction', reaction: { message_id: 'wamid.OUT1' } }, { kind: 'reaction', emoji: null, targetId: 'wamid.OUT1' }, ''],
    ['location', { type: 'location', location: { latitude: 38.9, longitude: -77.03, name: 'Harbor Hall' } }, { kind: 'location', latitude: 38.9, longitude: -77.03, name: 'Harbor Hall', address: null }, ''],
    ['contact card', { type: 'contacts', contacts: [{ name: { formatted_name: 'Example Person' }, phones: Array.from({ length: 6 }, () => ({ phone: '+1 202-555-0119' })), emails: [{ email: 'person@example.test' }] }] },
      { kind: 'contacts', contacts: [{ name: 'Example Person', phones: Array(5).fill('+1 202-555-0119'), emails: ['person@example.test'] }] }, ''],
    ['unsupported', { type: 'unsupported', errors: [{ code: 131051 }] }, { kind: 'unreadable', providerType: 'unsupported' }, ''],
    ['a form answer', { type: 'interactive', interactive: { type: 'nfm_reply', nfm_reply: {} } }, { kind: 'unreadable', providerType: 'interactive' }, ''],
    ['no type', {}, { kind: 'unreadable', providerType: 'unknown' }, ''],
    ['text over the limit', { type: 'text', text: { body: 'x'.repeat(4097) } }, { kind: 'unreadable', providerType: 'text' }, ''],
    ['a file without its ID', { type: 'image', image: { caption: 'Look' } }, { kind: 'unreadable', providerType: 'image' }, ''],
    ['a location off the map', { type: 'location', location: { latitude: 'north', longitude: 2 } }, { kind: 'unreadable', providerType: 'location' }, ''],
    ['an empty contact card', { type: 'contacts', contacts: [{}] }, { kind: 'unreadable', providerType: 'contacts' }, ''],
  ])('reads %s', (_name, change, content, text) => {
    const event = read(change)
    expect(event.content).toEqual(content)
    expect(event.text).toBe(text)
    expect(event.parentEventIds).toEqual([])
    expect(event.attachments).toHaveLength('media' in content ? 1 : 0)
  })
  it('keeps at most 10 contacts', () => {
    const event = read({ type: 'contacts', contacts: Array.from({ length: 12 }, () => ({ name: { formatted_name: 'Example Person' } })) })
    expect(event.content).toMatchObject({ contacts: { length: 10 } })
  })
  it('still refuses groups and messages without a sender, a time or a binding', () => {
    for (const change of [{ ...tap, group_id: 'g' }, { ...tap, from: 'x' }, { ...tap, timestamp: undefined }, { ...tap, id: '' }]) {
      expect(normalizeConversationEvent(message(change), { whatsappContent: true })).toMatchObject({ ok: false, code: 'invalid_payload' })
    }
  })
})

describe('downloadMetaMedia', () => {
  const bytes = new Uint8Array([0, 255, 1, 254, 128])
  const hash = createHash('sha256').update(bytes)
  const hex = hash.copy().digest('hex'), base64 = hash.digest('base64')
  const FILE = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1'
  const about = (change: Record<string, unknown> = {}) => Response.json({ url: FILE, mime_type: 'image/jpeg', sha256: base64, file_size: bytes.length, ...change })
  const file = () => new Response(bytes)
  const get = (fetchImpl: typeof fetch, change: { maxBytes?: number; expectedSha256?: string; signal?: AbortSignal } = {}) =>
    downloadMetaMedia({ mediaId: '555', phoneNumberId: '100200300', accessToken: 'test-token', maxBytes: 100, fetchImpl, ...change })

  it.each([['base64', base64], ['hex', hex], ['upper-case hex', hex.toUpperCase()]])('returns the checked bytes with a %s digest', async (_name, sha256) => {
    const graph = meta(about({ sha256 }), file())
    expect(await get(graph.fake, { expectedSha256: hex })).toEqual({ bytes, contentType: 'image/jpeg', size: 5, sha256: hex })
    expect(graph.calls.map(call => call.url)).toEqual(['https://graph.facebook.com/v26.0/555?phone_number_id=100200300', FILE])
    for (const { init } of graph.calls) expect(init).toMatchObject({ redirect: 'error', headers: { authorization: 'Bearer test-token' } })
  })
  it('refuses a large file from its reported size without fetching it', async () => {
    const graph = meta(about({ file_size: 101 }), file())
    await expect(get(graph.fake)).rejects.toMatchObject({ name: 'MetaMediaError', code: 'too_large' })
    expect(graph.calls).toHaveLength(1)
  })
  it('stops reading a file that is larger than reported', async () => {
    let pulls = 0
    const endless = new Response(new ReadableStream({ pull(controller) { pulls++; controller.enqueue(new Uint8Array(40)) } }))
    await expect(get(meta(about({ file_size: undefined }), endless).fake)).rejects.toMatchObject({ code: 'too_large' })
    expect(pulls).toBeLessThan(6)
  })
  it.each([
    ['size', about({ file_size: 4 }), undefined],
    ['digest from Meta', about({ sha256: 'a'.repeat(64) }), undefined],
    ['unreadable digest', about({ sha256: 'nonsense' }), undefined],
    ['digest from the message', about(), 'b'.repeat(64)],
  ])('refuses a wrong %s', async (_name, first, expectedSha256) => {
    await expect(get(meta(first, file()).fake, { expectedSha256 })).rejects.toMatchObject({ code: 'mismatch' })
  })
  it.each(['http://lookaside.fbsbx.com/x', 'https://fbsbx.com.example.test/x', 'https://evilfbsbx.com/x', 'https://a:b@lookaside.fbsbx.com/x', 'https://lookaside.fbsbx.com:8443/x', 'nonsense', undefined])(
    'never sends the token to %s', async url => {
      const graph = meta(about({ url }), file())
      await expect(get(graph.fake)).rejects.toMatchObject({ code: 'unavailable' })
      expect(graph.calls).toHaveLength(1)
    })
  it.each([[401, undefined, 'access_lost'], [403, undefined, 'access_lost'], [400, 190, 'access_lost'], [400, 10, 'access_lost'], [400, 100, 'not_found'], [404, undefined, 'not_found'],
    [429, undefined, 'unavailable'], [400, 80007, 'unavailable'], [500, undefined, 'unavailable']] as const)('reads HTTP %s with code %s as %s', async (status, code, expected) => {
    const refused = () => Response.json({ error: { code } }, { status })
    await expect(get(meta(refused).fake)).rejects.toMatchObject({ code: expected })
    await expect(get(meta(about(), refused()).fake)).rejects.toMatchObject({ code: expected })
  })
  it('reports a lost connection without naming the address or the token', async () => {
    const error = await get((async () => { throw new TypeError(`fetch failed: ${FILE} test-token`) }) as typeof fetch).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'unavailable' })
    expect(String(error)).not.toMatch(/fbsbx|test-token/)
  })
})

/** Hub refuses a send with a value Meta would not take, before it is queued. */
it('says which template values Meta takes', () => {
  expect(['door hardware, RFI 14', 'a    b', 'x'.repeat(200)].map(isTemplateValue)).toEqual([true, true, true])
  expect(['', '  ', 'two\nlines', 'a\tb', 'a     b', 'x'.repeat(201), 'a\u2028b', 4].map(isTemplateValue)).toEqual(Array(8).fill(false))
})
