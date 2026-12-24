import { metaRecipient } from '../connectors/adapters/whatsapp-cloud.js'
import { fail, validOperationId, type buildMessagingReply } from './reply.js'

export interface MetaWhatsappSend {
  provider: 'whatsapp' | 'whatsapp-business'
  phoneNumberId: string
  /** With its country code, for example +12025550118. */
  to: string
  /** Pass unchanged on every retry. Becomes the idempotency key. */
  operationId: string
  /** Your own reference, up to 256 characters. Meta returns it on delivery statuses. */
  callbackData?: string
  content:
    | { kind: 'text'; text: string }
    | {
        kind: 'template'
        name: string
        language: string
        /** The body's named variables, at most 10. */
        parameters: { name: string; value: string }[]
        /** What comes back when the person taps the template's one quick reply. */
        button?: { payload: string }
      }
}

const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !value.includes('\0')
/** Whether Meta takes this as a template value: 1 to 200 characters on one line, without a tab or more than four spaces in a row.
 * Exported so a host can refuse a value before it plans the send. */
export const isTemplateValue = (value: unknown): value is string =>
  text(value, 200) && !/[\u0000-\u001f\u007f\u0085\u2028\u2029]| {5}/.test(value)

/**
 * Plan a WhatsApp message that starts from us. It quotes nothing, so it needs
 * no earlier message. Like `buildMessagingReply` this is routing, not
 * permission: the host checks consent, the line and the connection first.
 */
export function buildMetaWhatsappSend(input: MetaWhatsappSend): ReturnType<typeof buildMessagingReply> {
  const { provider, phoneNumberId, operationId, callbackData, content } = input
  if (provider !== 'whatsapp' && provider !== 'whatsapp-business') {
    return { ok: false, code: 'unsupported_provider', message: 'This send is only for a Meta WhatsApp number' }
  }
  if (typeof phoneNumberId !== 'string' || !/^[0-9]{1,64}$/.test(phoneNumberId)) return fail('WhatsApp send requires the Meta phone number ID')
  const to = metaRecipient(input.to)
  if (!to) return fail('WhatsApp send requires a phone number with its country code')
  if (!validOperationId(operationId)) return fail('A stable operation id is required')
  if (callbackData !== undefined && !text(callbackData, 256)) return fail('callbackData must be 1 to 256 characters')
  const business = provider === 'whatsapp-business'
  const plan = (action: string, args: Record<string, unknown>) => ({ ok: true as const, reply: {
    action: `${provider}.${action}`, idempotencyKey: operationId,
    input: { phoneNumberId, to, ...args, ...(callbackData === undefined ? {} : { callbackData }) },
  } })

  if (content.kind === 'text') {
    if (!text(content.text, 4096)) return fail('WhatsApp text must be 1 to 4096 characters')
    return business ? plan('send_text_message', { body: content.text }) : plan('messages.send', { text: content.text })
  }

  const { name, language, parameters, button } = content
  if (!/^[a-z0-9_]{1,512}$/.test(name) || !/^[A-Za-z]{2,3}(?:_[A-Za-z]{2,4})?$/.test(language)) {
    return fail('WhatsApp template requires its name and language code')
  }
  if (parameters.length > 10 || new Set(parameters.map(item => item.name)).size !== parameters.length) {
    return fail('A WhatsApp template takes at most 10 different values')
  }
  for (const item of parameters) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(item.name)) return fail('A WhatsApp template value needs its variable name')
    if (!isTemplateValue(item.value)) {
      return fail(`Template value ${item.name} must be 1 to 200 characters on one line, without a tab or more than four spaces in a row`)
    }
  }
  if (button && !text(button.payload, 128)) return fail('A template button payload must be 1 to 128 characters')
  const components = [
    ...(parameters.length
      ? [{ type: 'body', parameters: parameters.map(item => ({ type: 'text', parameter_name: item.name, text: item.value })) }]
      : []),
    ...(button ? [{ type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: button.payload }] }] : []),
  ]
  return business
    ? plan('send_template_message', { template: name, language, components })
    : plan('template.send', { templateName: name, language, components })
}
