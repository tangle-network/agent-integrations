import { mailAddress, parseResendMail } from '../webhooks/resend-mail.js'
import type { ConversationEvent, ConversationEventNormalizationResult, ProviderConversationEvent } from './index.js'

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
const invalid = (message: string): ConversationEventNormalizationResult => ({ ok: false, code: 'invalid_payload', message })

/** The host adds the provider-read email after verifying the notification. It is read by the rules of `readResendMail`, which an app of its own should call instead: it also fetches the mail and its files. */
export function normalizeResendConversation(input: ProviderConversationEvent): ConversationEventNormalizationResult {
  const payload = input.payload
  if (input.type !== 'resend.email.received' || !record(payload) || payload.type !== 'email.received'
    || !record(payload.data) || !record(payload.received)) return invalid('Resend requires a hydrated received-email notification')
  const received = payload.received, mail = parseResendMail(received)
  if (!mail || mail.id !== payload.data.email_id || !mailAddress(mail.from) || !mail.receivedAt
    || !Array.isArray(received.to) || received.to.length < 1 || received.to.length > 50
    || (received.cc !== undefined && (!Array.isArray(received.cc) || received.cc.length > 50))
    || (received.text != null && typeof received.text !== 'string')) {
    return invalid('Resend email identity, sender, recipient, body or time is invalid')
  }
  // The mailboxes a reply can come from. The envelope can name one that was only forwarded to.
  const recipients = [...received.to, ...((received.cc ?? []) as unknown[])].map(entry => mailAddress(entry))
  if (recipients.some(item => !item)) return invalid('Resend recipient address is invalid')
  if (Array.isArray(received.attachments) && (received.attachments.length > 50 || mail.files?.length !== received.attachments.length)) {
    return invalid('Resend attachments require provider ids')
  }
  const event: ConversationEvent = {
    version: 1, provider: 'resend', eventType: input.type, operation: 'created',
    eventId: mail.id, conversationId: mail.id, parentEventIds: [],
    sender: { id: mail.from, address: mail.from, displayName: null, verificationStatus: mail.senderVerified ? 'verified' : 'unverified' },
    destinations: recipients.map(destination => ({ kind: 'mailbox', id: destination, address: destination, displayName: null })),
    subject: typeof received.subject === 'string' ? mail.subject.slice(0, 998) : null,
    text: mail.text || typeof received.text === 'string' ? mail.text : null,
    html: null,
    attachments: (mail.files ?? []).map(({ id, name, type, size }) => ({ id, name, contentType: type, size, contentBase64: null, url: null })),
    occurredAt: Date.parse(mail.receivedAt), transport: 'email', automatic: mail.automatic,
    historyOnly: !mail.text && typeof received.text !== 'string' || recipients.length !== 1,
  }
  return { ok: true, event }
}
