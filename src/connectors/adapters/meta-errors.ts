/** What Meta's Graph API answers when it refuses, in our words.
 *
 * Meta answers most WhatsApp refusals with HTTP 400 and several with 403, so
 * only `error.code` says why. An account block (368, 131031) also arrives as
 * 403, and reconnecting cannot lift it. */
import { CredentialsExpired, ProviderRequestError } from '../types.js'

export type MetaFailureReason =
  | 'window_closed' | 'not_on_whatsapp' | 'not_allowed_recipient' | 'same_number'
  | 'too_many' | 'quality_limited' | 'not_delivered_by_meta' | 'person_opted_out'
  | 'template_unavailable' | 'template_invalid' | 'message_invalid' | 'media_failed'
  | 'payment_needed' | 'account_blocked' | 'access_lost' | 'name_not_approved'
  | 'number_not_registered' | 'unknown'

export interface MetaFailure {
  reason: MetaFailureReason
  /** failed: it did not go. retry: it did not go, try again later. uncertain: it may have gone. */
  result: 'failed' | 'retry' | 'uncertain'
}

/** `unknown` lists the codes Meta uses for its own faults, after which the message may have gone. */
const CODES: Readonly<Record<MetaFailureReason, readonly number[]>> = {
  window_closed: [131047],
  not_on_whatsapp: [131026],
  not_allowed_recipient: [131030],
  same_number: [131021],
  too_many: [4, 80007, 130429, 131056],
  quality_limited: [131048],
  not_delivered_by_meta: [130472, 131049],
  person_opted_out: [131050],
  template_unavailable: [132001, 132007, 132015, 132016],
  template_invalid: [132000, 132005, 132012],
  message_invalid: [100, 131008, 131009, 131051],
  media_failed: [131052, 131053],
  payment_needed: [131042],
  account_blocked: [368, 130497, 131031],
  access_lost: [3, 10, 190, ...Array.from({ length: 100 }, (_, i) => 200 + i), 131005],
  name_not_approved: [131037],
  number_not_registered: [133010],
  unknown: [1, 2, 131000, 131016, 131057, 133004],
}
const REASONS = new Map(Object.entries(CODES).flatMap(([reason, codes]) => codes.map(code => [code, reason as MetaFailureReason] as const)))

/** Read one refusal. `from: 'status'` is a `failed` delivery status, which is final whatever its code. */
export function metaFailure(input: { code?: number; httpStatus?: number; from: 'response' | 'status' }): MetaFailure {
  const { code, httpStatus, from } = input
  const reason = code === undefined ? undefined : REASONS.get(code)
  if (from === 'status') return { reason: reason ?? 'unknown', result: 'failed' }
  if (reason) return { reason, result: reason === 'too_many' ? 'retry' : reason === 'unknown' ? 'uncertain' : 'failed' }
  if (httpStatus === 429) return { reason: 'too_many', result: 'retry' }
  if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408) return { reason: 'unknown', result: 'failed' }
  return { reason: 'unknown', result: 'uncertain' }
}

/** `error.code` of a Graph answer, parsed or still text. */
export function metaErrorCode(body: unknown): number | undefined {
  let value = body
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return undefined }
  }
  const code = (value as { error?: { code?: unknown } } | null | undefined)?.error?.code
  return Number.isSafeInteger(code) ? code as number : undefined
}

/** The error a refused Graph call throws. It carries the status and only Meta's
 * code of the body, because the message excerpt can be cut before the code.
 * A 403 is a dead credential only when the code says so. */
export function metaRefusal(message: string, status: number, body: unknown, dataSourceId: string): CredentialsExpired | ProviderRequestError {
  const code = metaErrorCode(body)
  const init = { status, ...(code === undefined ? {} : { body: { error: { code } } }) }
  return status === 401 || code === 190
    ? new CredentialsExpired(message, dataSourceId, init)
    : new ProviderRequestError(message, dataSourceId, init)
}
