import { type ConnectorInvocation, type CapabilityReadResult, InvalidCapabilityArgument } from '../types.js'
import { metaRefusal } from './meta-errors.js'

/** The one Graph version every WhatsApp call uses. Its end date: https://developers.facebook.com/docs/graph-api/changelog/versions/ */
export const META_GRAPH_VERSION = 'v26.0'
export const META_GRAPH_URL = `https://graph.facebook.com/${META_GRAPH_VERSION}`

export interface MetaNumber {
  phoneNumberId: string
  /** As Meta prints it, for example "+1 202-555-0100". */
  displayPhoneNumber: string
  verifiedName: string | null
  nameStatus: 'APPROVED' | 'AVAILABLE_WITHOUT_REVIEW' | 'PENDING_REVIEW' | 'DECLINED' | 'EXPIRED' | 'NONE' | 'UNKNOWN'
  quality: 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN'
}

export interface MetaTemplate {
  id: string
  name: string
  language: string
  /** Meta's word in upper case: APPROVED, PENDING, REJECTED, PAUSED, DISABLED. UNKNOWN when it sent none. */
  status: string
  /** Meta's word in upper case: UTILITY, MARKETING, AUTHENTICATION. UNKNOWN when it sent none. */
  category: string
  /** Body text with its variables, for example "Hello {{first_name}}". */
  body: string
  /** Body variables in order of appearance. */
  parameterNames: string[]
  /** Button titles. */
  buttons: string[]
}

const NAME_STATUSES: readonly MetaNumber['nameStatus'][] = ['APPROVED', 'AVAILABLE_WITHOUT_REVIEW', 'PENDING_REVIEW', 'DECLINED', 'EXPIRED', 'NONE']
const QUALITIES: readonly MetaNumber['quality'][] = ['GREEN', 'YELLOW', 'RED']
const MAX_TEMPLATES = 500

const graphIdSchema = { type: 'string' as const, pattern: '^[0-9]{1,64}$' }

export const whatsappNumbersCapability = {
  name: 'numbers.list', class: 'read' as const,
  description: 'List the Meta phone numbers owned by one WhatsApp Business Account. A successful read does not prove webhook or delivery readiness.',
  parameters: { type: 'object' as const, properties: { wabaId: graphIdSchema }, required: ['wabaId'] },
}

export const whatsappWebhookStatusCapability = { ...whatsappNumbersCapability, name: 'webhooks.status', description: 'Read apps subscribed to the owned WhatsApp Business Account and their callback overrides.' }

export const whatsappNumberCapability = {
  name: 'numbers.get', class: 'read' as const,
  description: 'Read one WhatsApp number: its display number, verified name, name review status and quality.',
  parameters: { type: 'object' as const, properties: { phoneNumberId: graphIdSchema }, required: ['phoneNumberId'] },
}

export const whatsappTemplatesCapability = {
  name: 'templates.list', class: 'read' as const,
  description: `Read message templates with their status, category, body, variables and buttons. Reads every page up to ${MAX_TEMPLATES} templates.`,
  parameters: { type: 'object' as const, properties: {
    wabaId: graphIdSchema,
    name: { type: 'string' as const, description: 'Only the template with exactly this name.' },
    language: { type: 'string' as const, description: 'Only this language code, e.g. en.' },
  }, required: ['wabaId'] },
}

/** The four account reads both WhatsApp connectors answer the same way. */
export const whatsappCloudReads = [whatsappNumbersCapability, whatsappWebhookStatusCapability, whatsappNumberCapability, whatsappTemplatesCapability]

/** Arguments shared by the sends that start a message. */
export const whatsappCallbackDataSchema = { type: 'string' as const, maxLength: 256,
  description: 'Your own reference, up to 256 characters. Meta returns it on delivery statuses as biz_opaque_callback_data.' }
export const whatsappRecipientSchema = { type: 'string' as const, pattern: '^\\+?[1-9][0-9]{6,14}$',
  description: 'Recipient number with its country code, e.g. +12025550118. Always sent to Meta with the plus.' }

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** The number with its plus, or null. Without the plus Meta adds the sender's own country code. */
export function metaRecipient(value: unknown): string | null {
  return typeof value === 'string' && /^\+?[1-9][0-9]{6,14}$/.test(value) ? `+${value.replace('+', '')}` : null
}

/** 64 lower-case hex characters from Meta's hex or base64 SHA-256, or null. */
export function metaSha256(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (/^[a-f0-9]{64}$/i.test(value)) return value.toLowerCase()
  return /^[A-Za-z0-9+/]{43}=?$/.test(value) ? Buffer.from(value, 'base64').toString('hex') : null
}

/** Check what every send shares and return its arguments with the recipient's plus. */
export function whatsappSendArgs(inv: ConnectorInvocation): Record<string, unknown> & { to: string } {
  const { callbackData, components } = inv.args
  const refuse = (field: string, rule: string) => new InvalidCapabilityArgument(`${inv.source.kind} ${inv.capabilityName}: ${field} ${rule}`, field)
  const to = metaRecipient(inv.args.to)
  if (!to) throw refuse('to', 'must be a phone number with its country code, 7 to 15 digits')
  if (callbackData !== undefined && (typeof callbackData !== 'string' || !callbackData || callbackData.length > 256)) throw refuse('callbackData', 'must be 1 to 256 characters')
  if (components !== undefined && !Array.isArray(components)) throw refuse('components', 'must be the array of Meta template components')
  return { ...inv.args, to }
}

function accessToken(inv: ConnectorInvocation): string {
  const creds = inv.source.credentials
  const token = 'accessToken' in creds ? creds.accessToken : 'apiKey' in creds ? creds.apiKey : undefined
  if (typeof token !== 'string' || !token) throw new Error('Meta connection credential is unavailable')
  return token
}

/** Meta's ID from the arguments. An OAuth connection may read only the account and number it was connected with. */
function boundId(inv: ConnectorInvocation, key: 'wabaId' | 'phoneNumberId', label: string): string {
  const value = inv.args[key]
  if (typeof value !== 'string' || !/^[0-9]{1,64}$/.test(value)) throw new Error(`Meta ${label} requires a ${key === 'wabaId' ? 'WABA ID' : 'phone number ID'}`)
  if (inv.source.kind === 'whatsapp-business' && inv.source.metadata[key] !== value) throw new Error(`${key === 'wabaId' ? 'WABA ID' : 'Phone number ID'} does not match this OAuth connection`)
  return value
}

async function graphRead(inv: ConnectorInvocation, path: string, label: string): Promise<unknown> {
  const response = await fetch(`${META_GRAPH_URL}/${path}`, {
    headers: { authorization: `Bearer ${accessToken(inv)}`, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw metaRefusal(`Meta ${label} failed (HTTP ${response.status})`, response.status, await response.text().catch(() => ''), inv.source.id)
  return response.json()
}

/** Answer one of `whatsappCloudReads`, or undefined for another capability. */
export async function readWhatsappCloud(inv: ConnectorInvocation): Promise<CapabilityReadResult | undefined> {
  switch (inv.capabilityName) {
    case 'numbers.list': {
      const wabaId = boundId(inv, 'wabaId', 'number inventory')
      return { data: await graphRead(inv, `${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name,code_verification_status&limit=100`, 'number inventory'), fetchedAt: Date.now() }
    }
    case 'webhooks.status': {
      const wabaId = boundId(inv, 'wabaId', 'number inventory')
      return { data: await graphRead(inv, `${wabaId}/subscribed_apps`, 'number inventory'), fetchedAt: Date.now() }
    }
    case 'numbers.get': return { data: await readNumber(inv), fetchedAt: Date.now() }
    case 'templates.list': return { data: await readTemplates(inv), fetchedAt: Date.now() }
    default: return undefined
  }
}

async function readNumber(inv: ConnectorInvocation): Promise<MetaNumber> {
  const phoneNumberId = boundId(inv, 'phoneNumberId', 'number read')
  const row = await graphRead(inv, `${phoneNumberId}?fields=id,display_phone_number,verified_name,name_status,quality_rating`, 'number read')
  if (!record(row) || row.id !== phoneNumberId || typeof row.display_phone_number !== 'string') throw new Error('Meta returned an unreadable phone number')
  return {
    phoneNumberId,
    displayPhoneNumber: row.display_phone_number,
    verifiedName: typeof row.verified_name === 'string' && row.verified_name ? row.verified_name : null,
    nameStatus: NAME_STATUSES.find(status => status === row.name_status) ?? 'UNKNOWN',
    quality: QUALITIES.find(quality => quality === row.quality_rating) ?? 'UNKNOWN',
  }
}

async function readTemplates(inv: ConnectorInvocation): Promise<MetaTemplate[]> {
  const wabaId = boundId(inv, 'wabaId', 'template read')
  const { name, language } = inv.args
  for (const [field, value] of Object.entries({ name, language })) {
    if (value !== undefined && (typeof value !== 'string' || !value)) throw new InvalidCapabilityArgument(`${inv.source.kind} templates.list: ${field} must be a non-empty string`, field)
  }
  const query = new URLSearchParams({ fields: 'id,name,status,category,language,components', limit: '100' })
  if (typeof name === 'string') query.set('name', name)
  if (typeof language === 'string') query.set('language', language)
  const rows: unknown[] = []
  for (;;) {
    const page = await graphRead(inv, `${wabaId}/message_templates?${query}`, 'template read')
    if (!record(page) || !Array.isArray(page.data)) throw new Error('Meta returned an unreadable template list')
    rows.push(...page.data)
    const paging = record(page.paging) ? page.paging : {}
    if (!paging.next || rows.length >= MAX_TEMPLATES) break
    // Follow the cursor on our own address: `next` is a whole URL and can carry the token.
    const after = record(paging.cursors) ? paging.cursors.after : undefined
    if (typeof after !== 'string' || !after || after === query.get('after')) throw new Error('Meta returned an unreadable template page')
    query.set('after', after)
  }
  // Meta's own name filter is not relied on for an exact match.
  return rows.slice(0, MAX_TEMPLATES).map(readTemplate)
    .filter(row => (name === undefined || row.name === name) && (language === undefined || row.language === language))
}

function readTemplate(row: unknown): MetaTemplate {
  if (!record(row) || typeof row.id !== 'string' || typeof row.name !== 'string' || typeof row.language !== 'string') throw new Error('Meta returned an unreadable template')
  const components = Array.isArray(row.components) ? row.components.filter(record) : []
  const component = (type: string) => components.find(part => String(part.type).toUpperCase() === type)
  const text = component('BODY')?.text
  const body = typeof text === 'string' ? text : ''
  const buttons = component('BUTTONS')?.buttons
  const word = (value: unknown) => typeof value === 'string' && value ? value.toUpperCase() : 'UNKNOWN'
  return {
    id: row.id, name: row.name, language: row.language, status: word(row.status), category: word(row.category), body,
    parameterNames: [...new Set([...body.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)].map(match => match[1]!))],
    buttons: (Array.isArray(buttons) ? buttons : []).flatMap(button => record(button) && typeof button.text === 'string' ? [button.text] : []),
  }
}
