import { metaSha256 } from '../connectors/adapters/whatsapp-cloud.js'
import type { ConversationEventNormalizationResult, ConversationEventOptions, ProviderConversationEvent } from './index.js'

export type WhatsappContent =
  | { kind: 'text'; body: string }
  | {
      kind: 'image' | 'video' | 'audio' | 'voice' | 'document' | 'sticker'
      /** The caption. */
      body: string | null
      /** `sha256` is 64 lower-case hex characters. */
      media: { id: string; contentType: string | null; fileName: string | null; sha256: string | null }
    }
  /** A tap on a template's quick reply. `payload` is what the template was sent with. */
  | { kind: 'button'; body: string; payload: string | null }
  /** A tap on an interactive button or list row. */
  | { kind: 'choice'; body: string; choiceId: string }
  /** `emoji` is null when the person took the reaction back. */
  | { kind: 'reaction'; emoji: string | null; targetId: string }
  | { kind: 'location'; latitude: number; longitude: number; name: string | null; address: string | null }
  /** The first 10 cards, with up to 5 phones and emails each. */
  | { kind: 'contacts'; contacts: { name: string; phones: string[]; emails: string[] }[] }
  /** Any other type, or a known one with broken fields. The person still wrote and still needs an answer. */
  | { kind: 'unreadable'; providerType: string }

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\u0000-\u001f\u007f]/.test(v)
const invalid = (message: string): ConversationEventNormalizationResult => ({ ok: false, code: 'invalid_payload', message })

const words = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max && !v.includes('\0') ? v : null
const MEDIA_TYPES = ['image', 'video', 'audio', 'document', 'sticker'] as const

/** One message of any type, without fetching or interpreting it. */
function readContent(m: Record<string, unknown>): WhatsappContent {
  const type = typeof m.type === 'string' && /^[a-z_]{1,64}$/i.test(m.type) ? m.type : 'unknown'
  const unreadable: WhatsappContent = { kind: 'unreadable', providerType: type }
  if (type === 'contacts') {
    if (!Array.isArray(m.contacts)) return unreadable
    const list = (value: unknown, key: string, max: number) => (Array.isArray(value) ? value : [])
      .flatMap(item => record(item) ? words(item[key], max) ?? [] : []).slice(0, 5)
    const contacts = m.contacts.filter(record).slice(0, 10).map(card => {
      const name = record(card.name) ? card.name : {}
      return { name: words(name.formatted_name, 256) ?? '', phones: list(card.phones, 'phone', 64), emails: list(card.emails, 'email', 320) }
    }).filter(card => card.name || card.phones.length || card.emails.length)
    return contacts.length ? { kind: 'contacts', contacts } : unreadable
  }
  const part = m[type]
  if (!record(part)) return unreadable
  const media = MEDIA_TYPES.find(kind => kind === type)
  if (media) {
    const blank = part.caption === undefined || (typeof part.caption === 'string' && !part.caption.trim())
    const body = blank ? null : words(part.caption, 1024)
    if (!id(part.id) || (!blank && body === null)) return unreadable
    return { kind: media === 'audio' && part.voice === true ? 'voice' : media, body, media: {
      id: part.id, contentType: id(part.mime_type) ? part.mime_type : null,
      fileName: id(part.filename) ? part.filename : null, sha256: metaSha256(part.sha256),
    } }
  }
  if (type === 'text') {
    const body = words(part.body, 4096)
    return body === null ? unreadable : { kind: 'text', body }
  }
  if (type === 'button') {
    const body = words(part.text, 4096)
    return body === null ? unreadable : { kind: 'button', body, payload: words(part.payload, 1024) }
  }
  if (type === 'interactive') {
    const choice = part.type === 'button_reply' || part.type === 'list_reply' ? part[part.type] : undefined
    const body = record(choice) ? words(choice.title, 4096) : null
    return record(choice) && id(choice.id) && body !== null ? { kind: 'choice', body, choiceId: choice.id } : unreadable
  }
  if (type === 'reaction') {
    const emoji = part.emoji === undefined || part.emoji === '' ? null : words(part.emoji, 64)
    return id(part.message_id) && (emoji !== null || !part.emoji) ? { kind: 'reaction', emoji, targetId: part.message_id } : unreadable
  }
  if (type === 'location') {
    const { latitude, longitude } = part
    if (typeof latitude !== 'number' || typeof longitude !== 'number' || !(Math.abs(latitude) <= 90) || !(Math.abs(longitude) <= 180)) return unreadable
    return { kind: 'location', latitude, longitude, name: words(part.name, 1024), address: words(part.address, 1024) }
  }
  return unreadable
}

/** Only a current individual customer message is executable. Media is retained as
 * a descriptor, never fetched or relabeled as understood text by this adapter. */
export function normalizeMetaWhatsappConversation(input: ProviderConversationEvent, options: ConversationEventOptions = {}): ConversationEventNormalizationResult {
  const { provider, payload: p } = input
  if ((provider !== 'whatsapp' && provider !== 'whatsapp-business') || input.type !== `${provider}.message.received`)
    return { ok: false, code: 'unsupported_event', message: 'Not an incoming Meta WhatsApp message' }
  if (!record(p) || !/^\d{1,64}$/.test(String(p.wabaId)) || !/^\d{1,64}$/.test(String(p.phoneNumberId)) || !record(p.message)) return invalid('Missing Meta account and number binding')
  const m = p.message
  if (!id(m.id) || typeof m.from !== 'string' || !/^[1-9]\d{6,14}$/.test(m.from)
    || m.group_id !== undefined || m.recipient_type === 'group'
    || typeof m.timestamp !== 'string' || !/^\d{1,12}$/.test(m.timestamp)) return invalid('Incoming message requires an individual sender, identity and timestamp')
  const occurredAt = Number(m.timestamp) * 1000
  if (!Number.isSafeInteger(occurredAt) || occurredAt <= 0) return invalid('Invalid message timestamp')
  let text = ''
  const attachments = []
  const content = options.whatsappContent ? readContent(m) : undefined
  if (content) {
    if ('body' in content) text = content.body ?? ''
    if ('media' in content) attachments.push({ id: content.media.id, name: content.media.fileName,
      contentType: content.media.contentType, size: null, contentBase64: null, url: null })
  } else if (m.type === 'text') {
    if (!record(m.text) || typeof m.text.body !== 'string' || !m.text.body.trim() || m.text.body.length > 4096 || m.text.body.includes('\0')) return invalid('Invalid WhatsApp text')
    text = m.text.body
  } else if (typeof m.type === 'string' && ['image','video','audio','document','sticker'].includes(m.type)) {
    const media = m[m.type]
    if (!record(media) || !id(media.id) || (media.mime_type !== undefined && !id(media.mime_type))
      || (media.filename !== undefined && !id(media.filename))
      || (media.caption !== undefined && (typeof media.caption !== 'string' || media.caption.length > 1024))) return invalid('Invalid WhatsApp media')
    attachments.push({ id: media.id, name: typeof media.filename === 'string' ? media.filename : null,
      contentType: typeof media.mime_type === 'string' ? media.mime_type : null, size: null, contentBase64: null, url: null })
    text = typeof media.caption === 'string' ? media.caption : ''
  } else return { ok: false, code: 'unsupported_event', message: 'This WhatsApp message type is not supported' }
  return { ok: true, event: {
    version: 1, provider, eventType: input.type, operation: 'created', eventId: m.id,
    conversationId: `${p.phoneNumberId}:${m.from}`, parentEventIds: content && record(m.context) && id(m.context.id) ? [m.context.id] : [],
    sender: { id: m.from, address: `+${m.from}`, displayName: null },
    destinations: [{ kind: 'chat', id: String(p.phoneNumberId), address: null, displayName: null }],
    subject: null, text, html: null, attachments, occurredAt, transport: 'whatsapp', isGroup: false, historyOnly: false,
    ...(content ? { content } : {}),
  } }
}
