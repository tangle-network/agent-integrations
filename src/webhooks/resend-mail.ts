import { htmlToText, isAutomaticMail, isSignaturePicture, mailWords, saysNothing } from './mail-text.js'
import { verifyResendWebhook } from './messaging.js'
import { readAtMost } from './read-at-most.js'

const API = 'https://api.resend.com/emails/receiving/'
const MAX_NOTIFICATION = 1_048_576
/** The words, the headers and the list of files. Pictures inside the HTML are asked for apart, so this is far more than a person writes. */
const MAX_MAIL = 10 * 1_048_576
const MAX_FILES = 50
const MAX_BYTES = 25 * 1_048_576

export interface ReadResendMailOptions {
  /** The signing secret of the webhook, `whsec_…`. */
  secret: string
  /** A Resend key that may read received mail. */
  apiKey: string
  /** All files of one mail together. Defaults to 25 MiB. They are held in memory. */
  maxBytes?: number
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

/** One mail that arrived. Everything in it but `id`, `senderVerified`, `automatic` and `signature` is what a stranger wrote: data, never instructions. */
export interface ReceivedMail {
  kind: 'mail'
  /** The same for every delivery of this mail. Save one id once. */
  id: string
  /** The visible sender's address in small letters. Trust it only with `senderVerified`. */
  from: string
  /** Every address it was sent to, in small letters: To, Cc, Bcc and the envelope. It says where the mail went, not who may write there. */
  to: string[]
  /** ISO time. */
  receivedAt: string
  subject: string
  /** All of it as plain text, quotes included. Made from the HTML when there is no text. */
  text: string
  /** What they typed themselves, without what they quote. Empty when they typed nothing. See {@link mailWords} for a program that quotes without marking it. */
  words: string
  /** By small-letter name. Of a repeated one only the first copy, because the mail service writes above what the sender wrote. */
  headers: Record<string, string>
  /** For the reply's In-Reply-To. */
  messageId: string | null
  /** The mail service itself found that the visible sender is real. */
  senderVerified: boolean
  /** A machine wrote it: an out-of-office reply or a bounce. It answers nothing. */
  automatic: boolean
  attachments: MailFile[]
  /** Every file that is not in `attachments`, and why. Tell somebody. */
  missing: MissingMailFile[]
}

export interface MailFile {
  id: string
  /** The sender chose the name and the type. */
  name: string
  type: string
  bytes: Uint8Array
  /** `inline` sits inside the message. */
  disposition: 'inline' | 'attachment'
  /** A small picture that belongs to a signature, such as a logo. Never the only thing they sent. */
  signature: boolean
}

export interface MissingMailFile {
  id: string
  name: string
  type: string
  reason: 'too_large' | 'too_many' | 'empty' | 'virus' | 'unavailable'
  /** Another delivery may bring it: answer 503 before you save anything, and the service sends the mail again. */
  retry: boolean
}

/** What became of a mail you sent. */
export interface MailNotice {
  kind: 'notice'
  /** The same when this notice is delivered again. */
  id: string
  what: 'bounced' | 'failed' | 'suppressed' | 'complained'
  /** The id Resend gave when you sent the mail this is about. */
  mailId: string
  messageId: string | null
  /** The tags you sent it with. */
  tags: Record<string, string>
  to: string[]
  /** Do not write to this address again: it does not work, or its owner reported the mail as spam. */
  permanent: boolean
  /** A fixed word for counting, such as `mailbox_full`. */
  code: string
  /** A sentence for your team. */
  reason: string
  at: string
}

/** Anything else this webhook was told to send, such as `email.delivered`. */
export interface OtherMailEvent { kind: 'other'; id: string; type: string; at: string; data: Record<string, unknown> }

/**
 * - `signature`: not from the mail service, or older than five minutes.
 * - `setup`: a secret or key is missing or refused, or the request was read before.
 * - `unavailable`: the service did not answer. `too_large`, `unreadable`: this one can never be read.
 */
export type ResendMailErrorCode = 'signature' | 'setup' | 'unavailable' | 'too_large' | 'unreadable'

/** Thrown when there is no mail to give. Let it through and the service delivers again, or answer with `status`. */
export class ResendMailError extends Error {
  override readonly name = 'ResendMailError'
  readonly code: ResendMailErrorCode
  /** Whether another delivery can help. When it is false and `mailId` is set, that mail will not reach you: tell somebody. */
  readonly retry: boolean
  /** What to answer: 503 asks for another delivery, 200 ends them, 401 and 413 refuse a stranger. */
  readonly status: number
  /** The mail it is about, once the signature proved that there is one. */
  readonly mailId: string | null
  constructor(code: ResendMailErrorCode, message: string, mailId: string | null = null) {
    super(message)
    this.code = code
    this.mailId = mailId
    this.retry = code === 'setup' || code === 'unavailable'
    this.status = this.retry ? 503 : code === 'signature' ? 401 : mailId === null && code === 'too_large' ? 413 : 200
  }
}

type Json = Record<string, unknown>
const isJson = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value)
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : value == null ? [] : [value]
const string = (value: unknown) => typeof value === 'string' ? value : ''
/** Without the letters nobody sees, some of which turn the rest of a line around. */
const plain = (value: string) => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
const oneLine = (value: unknown) => plain(string(value).replace(/[\r\n\t]+/g, ' ')).trim()

/** The bare address, or null when there is not exactly one. */
export function mailAddress(value: unknown): string | null {
  const text = string(value).slice(0, 2000).trim()
  const bare = (/<([^<>]*)>$/.exec(text)?.[1] ?? text).trim().toLowerCase()
  return bare.length <= 320 && /^[^\s<>,;"@]+@[^\s<>,;"@]+$/.test(bare) ? bare : null
}
const addresses = (...values: unknown[]) => [...new Set(values.flatMap(list).map(mailAddress).filter(one => one !== null))]

/** An ISO time, also from the form `2026-12-22 20:30:00+00`. */
function isoTime(value: unknown): string | null {
  const at = Date.parse(string(value).trim().replace(' ', 'T').replace(/(:\d\d(?:\.\d+)?[+-]\d\d)$/, '$1:00'))
  return Number.isNaN(at) ? null : new Date(at).toISOString()
}

/** Resend gives a repeated header as a JSON list in message order. */
function firstCopies(headers: unknown): Record<string, string> {
  const first = new Map<string, string>()
  for (const [name, given] of isJson(headers) ? Object.entries(headers) : []) {
    let value: unknown = given
    if (typeof given === 'string' && given.startsWith('[')) try { value = JSON.parse(given) } catch { /* It only begins like a list. */ }
    if (Array.isArray(value)) value = value[0]
    if (typeof value === 'string' && !first.has(name.toLowerCase())) first.set(name.toLowerCase(), value.trim())
  }
  return Object.fromEntries(first)
}

/**
 * Many small firms publish no DMARC policy, and then the service gives no verdict on the visible sender. It still says
 * whether a signature held, and its own line says whose. The sender chooses some of that text, so the whole line must fit.
 */
function signedBySender(headers: Record<string, string>, from: string): boolean {
  // No honest line is this long, and a longer one could make these patterns slow.
  if (string(headers.from).length > 2000 || string(headers['authentication-results']).length > 8000) return false
  const named = new Set(string(headers.from).replace(/"[^"]*"/g, '').toLowerCase().match(/[^\s<>,;]+@[^\s<>,;]+/g))
  const line = /^amazonses\.com;\s+spf=\w+\s+\([^()";]*\)\s+client-ip=[^\s;"]+;\s+envelope-from=[^\s;"]*;\s+helo=[^\s;"]+;((?:\s+dkim=\w+(?:\s+header\.i=[^\s;"]+)?;)+)\s+dmarc=\w+\s+header\.from=([^\s;"]+);?\s*$/
    .exec(string(headers['authentication-results']))
  const domain = from.split('@')[1]!
  if (named.size !== 1 || !named.has(from) || line?.[2]?.toLowerCase() !== domain) return false
  return [...line[1]!.matchAll(/dkim=pass\s+header\.i=[^\s;"@]*@([^\s;"@]+);/g)].some(([, by]) => {
    const signer = by!.toLowerCase()
    return signer === domain || signer.endsWith(`.${domain}`) || signer.includes('.') && domain.endsWith(`.${signer}`)
  })
}

/** Only the verdict the service keeps outside the mail can say yes. The sender cannot write there. */
function isVerified(authentication: unknown, headers: Record<string, string>, from: string | null): boolean {
  if (!from || !isJson(authentication)) return false
  return authentication.dmarc === 'pass' || authentication.dmarc === 'gray' && authentication.dkim === 'pass' && signedBySender(headers, from)
}

interface ListedFile extends Pick<MailFile, 'id' | 'name' | 'type' | 'disposition'> { size: number | null; url: string | null }
function listedFile(value: unknown): ListedFile | null {
  if (!isJson(value) || typeof value.id !== 'string' || !value.id) return null
  const name = oneLine(value.filename).replace(/[/\\]/g, '_')
  return {
    id: value.id,
    name: name.length > 255 ? name.slice(0, 200) + name.slice(-55) : /[^._\s]/.test(name) ? name : 'attachment',
    type: string(value.content_type).split(';', 1)[0]!.trim().toLowerCase() || 'application/octet-stream',
    disposition: string(value.content_disposition).trim().toLowerCase().startsWith('inline') ? 'inline' : 'attachment',
    size: typeof value.size === 'number' ? value.size : null, url: typeof value.download_url === 'string' ? value.download_url : null,
  }
}

/** What Resend's received-mail API gives for one mail, as plain data. Null when it is no mail. `files` is null when it does not say whether there are any. */
export function parseResendMail(value: unknown): (Omit<ReceivedMail, 'kind' | 'attachments' | 'missing' | 'receivedAt'> & { receivedAt: string | null; files: ListedFile[] | null }) | null {
  if (!isJson(value) || typeof value.id !== 'string' || !value.id) return null
  const headers = firstCopies(value.headers), from = mailAddress(value.from), subject = oneLine(value.subject)
  const text = plain(string(value.text).trim() ? string(value.text).replace(/\r\n?/g, '\n').trim() : htmlToText(string(value.html)))
  return {
    id: value.id, from: from ?? oneLine(value.from), to: addresses(value.to, value.cc, value.bcc, value.received_for), receivedAt: isoTime(value.created_at),
    subject, text, words: mailWords(text), headers, messageId: string(value.message_id) || headers['message-id'] || null,
    senderVerified: isVerified(value.authentication, headers, from), automatic: isAutomaticMail(headers, subject, from ?? ''),
    files: Array.isArray(value.attachments) ? value.attachments.map(listedFile).filter(file => file !== null) : null,
  }
}

/** `mailbox_full` from `MailboxFull`. */
const fixedWord = (value: unknown) => string(value).replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z\d]+/g, '_').replace(/^_|_$/g, '').slice(0, 64)

function parseNotice(id: string, type: string, at: string, data: Json): MailNotice | null {
  const what = (['bounced', 'failed', 'suppressed', 'complained'] as const).find(one => type === `email.${one}`)
  if (!what || typeof data.email_id !== 'string' || !data.email_id) return null
  const given = data[what === 'bounced' ? 'bounce' : what], detail: Json = isJson(given) ? given : {}
  return {
    kind: 'notice', id, what, mailId: data.email_id, messageId: string(data.message_id) || null,
    tags: Object.fromEntries(Object.entries(isJson(data.tags) ? data.tags : {}).flatMap(([name, value]) => typeof value === 'string' ? [[name, value]] : [])),
    to: addresses(data.to),
    // A full mailbox bounces too, and a send that failed says nothing about the address.
    permanent: what === 'bounced' ? string(detail.type).toLowerCase() === 'permanent' : what !== 'failed',
    code: fixedWord(what === 'bounced' ? detail.subType : what === 'failed' ? detail.reason : detail.type) || what,
    reason: oneLine(detail.message ?? detail.reason) || (what === 'complained' ? 'The person reported the mail as spam.' : `The mail was ${what === 'failed' ? 'not sent' : what}.`),
    at,
  }
}

/** Why something could not be read. `lasting` will be no different the next time. */
class Unread extends Error {
  readonly reason: 'too_large' | 'refused' | 'not_found' | 'lasting' | 'passing'
  constructor(reason: Unread['reason']) {
    super(reason)
    this.reason = reason
  }
}

/** One answer from the mail service. An error names no address and no key. */
async function fetchBytes({ fetchImpl = fetch, signal }: ReadResendMailOptions, url: string, maxBytes: number, timeoutMs: number, apiKey?: string): Promise<Uint8Array> {
  const timeout = AbortSignal.timeout(timeoutMs)
  let bytes: Uint8Array | null
  try {
    const response = await fetchImpl(url, {
      ...apiKey && { headers: { authorization: `Bearer ${apiKey}` }, redirect: 'manual' as const }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!response.ok) {
      await response.body?.cancel()
      const { status } = response
      throw new Unread(status === 401 || status === 403 ? 'refused' : status === 408 || status === 425 || status === 429 || status >= 500 ? 'passing' : status === 404 ? 'not_found' : 'lasting')
    }
    bytes = await readAtMost(response, maxBytes)
  } catch (error) {
    // A lost connection or a timeout. The cause can name a signed address, so it is not kept.
    throw error instanceof Unread ? error : new Unread('passing')
  }
  if (!bytes) throw new Unread('too_large')
  return bytes
}
const json = (bytes: Uint8Array): unknown => { try { return JSON.parse(new TextDecoder().decode(bytes)) } catch { throw new Unread('passing') } }

/** A second try, for what would otherwise be missing: no other delivery follows once the words are read. */
async function twice<T>(run: () => Promise<T>): Promise<T> {
  return run().catch(async (error: unknown) => {
    if (!(error instanceof Unread) || error.reason !== 'passing') throw error
    await new Promise(resolve => setTimeout(resolve, 250))
    return run()
  })
}

/** Every file, either with its bytes or with the reason why not. One after the other, so no more than the limit is ever held. */
async function readFiles(options: ReadResendMailOptions, mail: NonNullable<ReturnType<typeof parseResendMail>>): Promise<Pick<ReceivedMail, 'attachments' | 'missing'>> {
  const attachments: MailFile[] = [], missing: MissingMailFile[] = [], files = new Map((mail.files ?? []).map(file => [file.id, file]))
  const infected = mail.headers['x-ses-virus-verdict']?.toUpperCase() === 'FAIL'
  let left = options.maxBytes ?? MAX_BYTES, listing: Unread | null = null
  if (!mail.files || files.size && !infected) {
    try {
      const listed = await twice(async () => json(await fetchBytes(options, `${API}${encodeURIComponent(mail.id)}/attachments?limit=100`, MAX_MAIL, 15_000, options.apiKey)))
      for (const file of list(isJson(listed) ? listed.data : null).map(listedFile)) if (file) files.set(file.id, file)
    } catch (error) {
      if (!(error instanceof Unread)) throw error
      listing = error
    }
  }
  if (listing && !mail.files) missing.push({ id: '', name: 'attachments', type: 'application/octet-stream', reason: 'unavailable', retry: true })
  const bare = saysNothing(mail.words)
  for (const [index, file] of [...files.values()].entries()) {
    const { id, name, type, disposition } = file
    const lacks = (reason: MissingMailFile['reason'], retry = false) => { missing.push({ id, name, type, reason, retry }) }
    if (infected) { lacks('virus'); continue }
    if (index >= MAX_FILES) { lacks('too_many'); continue }
    if (listing) { lacks('unavailable', listing.reason === 'passing' || listing.reason === 'refused'); continue }
    if (!file.url) { lacks('unavailable', true); continue }
    if (file.size !== null && file.size > left) { lacks('too_large'); continue }
    if (!URL.canParse(file.url) || new URL(file.url).protocol !== 'https:') { lacks('unavailable'); continue }
    try {
      const url = file.url, bytes = await twice(() => fetchBytes(options, url, left, 30_000))
      if (!bytes.byteLength) { lacks('empty'); continue }
      left -= bytes.byteLength
      attachments.push({ id, name, type, bytes, disposition, signature: !bare && isSignaturePicture(file, bytes) })
    } catch (error) {
      if (!(error instanceof Unread)) throw error
      if (error.reason === 'too_large') lacks('too_large')
      // Another delivery gets a fresh address for a file whose own has run out.
      else lacks('unavailable', error.reason === 'passing' || error.reason === 'refused')
    }
  }
  return { attachments, missing }
}

/**
 * Read what Resend's webhook sends to your app: a mail that arrived with its words and files, a notice about a mail you
 * sent, or another event. It checks the signature, fetches the mail and holds every size limit while bytes arrive.
 *
 * Throws {@link ResendMailError} when there is nothing to give. Once the words are read you always get them, and every
 * file that could not come is in `missing`.
 */
export async function readResendMail(request: Request, options: ReadResendMailOptions): Promise<ReceivedMail | MailNotice | OtherMailEvent> {
  const { secret, apiKey, maxBytes = MAX_BYTES } = options
  if (!secret?.startsWith('whsec_') || !apiKey) throw new ResendMailError('setup', 'readResendMail needs the webhook’s signing secret, which begins with whsec_, and an API key')
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new ResendMailError('setup', 'maxBytes must be a positive whole number')
  if (request.bodyUsed) throw new ResendMailError('setup', 'Pass the request to readResendMail before anything reads its body')
  const sent = await readAtMost(request, MAX_NOTIFICATION)
  if (!sent) throw new ResendMailError('too_large', 'The notification is larger than 1 MiB')
  const body = new TextDecoder('utf-8', { ignoreBOM: true }).decode(sent)
  if (!verifyResendWebhook(body, Object.fromEntries(request.headers), secret)) throw new ResendMailError('signature', 'The signature is wrong or older than five minutes')

  let event: unknown
  try { event = JSON.parse(body) } catch { /* Refused below. */ }
  if (!isJson(event) || typeof event.type !== 'string') throw new ResendMailError('unreadable', 'The notification is signed and names no event')
  const id = request.headers.get('svix-id')!, type = event.type, data = isJson(event.data) ? event.data : {}, at = isoTime(event.created_at) ?? new Date().toISOString()
  if (type !== 'email.received') return parseNotice(id, type, at, data) ?? { kind: 'other', id, type, at, data }

  const mailId = string(data.email_id)
  if (!/^[\w-]{1,200}$/.test(mailId)) throw new ResendMailError('unreadable', 'The notification names no mail')
  let mail: ReturnType<typeof parseResendMail>
  try {
    // With `cid` the pictures stay out of the HTML. They come as files.
    mail = parseResendMail(json(await fetchBytes(options, `${API}${mailId}?html_format=cid`, MAX_MAIL, 15_000, apiKey)))
  } catch (error) {
    if (!(error instanceof Unread)) throw error
    if (error.reason === 'too_large') throw new ResendMailError('too_large', 'The mail’s words are larger than 10 MiB', mailId)
    if (error.reason === 'refused') throw new ResendMailError('setup', 'Resend refused the API key. It has to be able to read received mail', mailId)
    throw new ResendMailError(error.reason === 'lasting' ? 'unreadable' : 'unavailable', 'Resend did not return the mail', mailId)
  }
  if (mail?.id !== mailId) throw new ResendMailError('unavailable', 'Resend returned something other than this mail', mailId)
  const { files: _, ...words } = mail
  return { kind: 'mail', ...words, receivedAt: mail.receivedAt ?? at, ...await readFiles(options, mail) }
}
