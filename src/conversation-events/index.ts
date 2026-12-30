import {
  normalizeConversationEvent as normalizeExistingConversationEvent,
  type ConversationEvent as ExistingConversationEvent,
  type ConversationEventNormalizationResult as ExistingNormalizationResult,
} from './core.js'
import { normalizeMetaWhatsappConversation, type WhatsappContent } from './whatsapp.js'
import { normalizeLinqWhatsappConversation } from './linq-whatsapp.js'
import { normalizeMobileConversation } from './mobile.js'
import { normalizeResendConversation } from './resend.js'
import { normalizeTelegramConversation } from './telegram.js'

export * from './core.js'
export { buildMessagingReply, buildMessagingMediaReply, type ConversationReply, type ConversationMediaReplyDescriptor } from './reply.js'
export { buildMetaWhatsappSend, isTemplateValue, type MetaWhatsappSend } from './whatsapp-send.js'
export type { WhatsappContent } from './whatsapp.js'
export { listConversationChannels, conversationEndpointOptions, type ConversationChannel, type ConversationEndpointOption } from './channels.js'
export { conversationPresenceCapabilities, buildConversationReaction, buildConversationTyping, buildConversationReadReceipt,
  type ConversationReaction, type ConversationPresenceCapabilities, type ConversationPresenceAction } from './presence.js'

/** Additive provider vocabulary. Neither sender identity nor group membership is authority. */
export interface ConversationEvent extends Omit<ExistingConversationEvent, 'provider'> {
  provider: ExistingConversationEvent['provider'] | 'inkbox' | 'linq' | 'contiguity' | 'linq-whatsapp' | 'resend' | 'sendblue' | 'twilio-sms' | 'telegram' | 'whatsapp' | 'whatsapp-business'
  /** Actual inbound protocol. Linq reports this per message, not per chat. */
  transport?: 'email' | 'imessage' | 'sms' | 'rcs' | 'whatsapp' | 'telegram'
  isGroup?: boolean
  /** Historical or incomplete input is not a new automatic command. */
  historyOnly?: boolean
  /** Email only: a machine wrote it, such as an out-of-office reply. */
  automatic?: boolean
  /** What a WhatsApp message holds beyond its text. Only with `whatsappContent`. */
  content?: WhatsappContent
}
export interface ConversationEventOptions {
  /** Read every WhatsApp message type into `content` and put the quoted message ID in `parentEventIds`.
   * Without it, types other than text and files stay `unsupported_event`. */
  whatsappContent?: boolean
}
export type ConversationEventNormalizationResult =
  | { ok: true; event: ConversationEvent }
  | Exclude<ExistingNormalizationResult, { ok: true }>

export function normalizeConversationEvent(value: unknown, options?: ConversationEventOptions): ConversationEventNormalizationResult {
  if (value && typeof value === 'object' && 'provider' in value
    && ['inkbox', 'linq', 'contiguity', 'linq-whatsapp', 'resend', 'sendblue', 'twilio-sms', 'telegram', 'whatsapp', 'whatsapp-business'].includes(String(value.provider))) {
    if (!('type' in value) || typeof value.type !== 'string' || !('payload' in value)) {
      return { ok: false, code: 'invalid_payload', message: 'Provider event requires type and payload' }
    }
    if (value.provider === 'whatsapp' || value.provider === 'whatsapp-business') return normalizeMetaWhatsappConversation({ provider: value.provider, type: value.type, payload: value.payload }, options)
    if (value.provider === 'telegram') return normalizeTelegramConversation({ provider: value.provider, type: value.type, payload: value.payload })
    if (value.provider === 'linq-whatsapp') return normalizeLinqWhatsappConversation({ provider: value.provider, type: value.type, payload: value.payload })
    if (value.provider === 'resend') return normalizeResendConversation({ provider: value.provider, type: value.type, payload: value.payload })
    return normalizeMobileConversation({ provider: String(value.provider), type: value.type, payload: value.payload })
  }
  return normalizeExistingConversationEvent(value)
}
