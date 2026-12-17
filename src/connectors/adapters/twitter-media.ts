/**
 * X media upload: copy an image or video from a public https URL into X and
 * return the media id a post attaches.
 *
 * The declarative REST runtime sends one JSON request per call, and X's v2
 * upload is a multipart conversation (docs.x.com, "Chunked media upload"):
 *
 *   POST /2/media/upload/initialize        JSON {media_type, total_bytes, media_category} -> data.id
 *   POST /2/media/upload/{id}/append       multipart {segment_index, media} per segment (<= 8 MB)
 *   POST /2/media/upload/{id}/finalize     -> data.processing_info when X still has to process it
 *   GET  /2/media/upload?command=STATUS&media_id={id}  until processing_info.state is succeeded
 *
 * The caller passes a URL, never bytes, so a request (and the approval that
 * holds it) stays small. The source is streamed segment by segment, so a
 * 512 MB video never sits in memory whole. An optional sha256 pins the exact
 * bytes: a mismatch stops before FINALIZE and the media never becomes usable.
 */

import { createHash } from 'node:crypto'
import { CredentialsExpired, ProviderRateLimited, type ConnectorCredentials } from '../types.js'
import { IntegrationRuntimeError } from '../../errors.js'
import { retryAfterMs } from '../../http/response-json.js'
import { assertPublicHttpTarget } from './public-http-target.js'

export const X_MEDIA_UPLOAD_URL = 'https://api.x.com/2/media/upload'

export type XMediaCategory = 'tweet_image' | 'tweet_gif' | 'tweet_video'

/** Per-category byte limits for a post on a standard account (docs.x.com media best practices). */
export const X_MEDIA_LIMITS: Record<XMediaCategory, number> = {
  tweet_image: 5 * 1024 * 1024,
  tweet_gif: 15 * 1024 * 1024,
  tweet_video: 512 * 1024 * 1024,
}

const TYPE_CATEGORY: Record<string, XMediaCategory> = {
  'image/jpeg': 'tweet_image',
  'image/png': 'tweet_image',
  'image/webp': 'tweet_image',
  'image/gif': 'tweet_gif',
  'video/mp4': 'tweet_video',
  'video/quicktime': 'tweet_video',
}

const EXTENSION_TYPE: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
}

/** Segments well under X's 8 MB cap keep each APPEND request short. */
export const X_MEDIA_SEGMENT_BYTES = 4 * 1024 * 1024
const MAX_REDIRECTS = 3
const SOURCE_HEADERS_MS = 30_000
const SOURCE_TRANSFER_MS = 30 * 60_000
const DEFAULT_PROCESSING_WAIT_MS = 90_000

export interface XMediaUploadInput {
  /** Public https URL of the file. */
  url: string
  /** Lower-case hex SHA-256 the downloaded bytes must match. */
  sha256?: string
  /** Overrides the category inferred from the file type (e.g. a GIF sent as tweet_image). */
  mediaCategory?: XMediaCategory
}

export interface XMediaUploadResult {
  mediaId: string
  mediaKey: string | null
  mediaType: string
  mediaCategory: XMediaCategory
  bytes: number
  sha256: string
  sourceUrl: string
  /** succeeded: attach it now. pending / in_progress: poll media.status before posting. */
  state: 'succeeded' | 'pending' | 'in_progress'
  checkAfterSecs: number | null
}

export interface XMediaUploadOptions {
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  /** How long to wait for X to finish processing a video before returning its pending state. */
  processingWaitMs?: number
  /** Connection id reported on credential and rate-limit errors. */
  sourceId?: string
}

export async function uploadXMedia(
  input: XMediaUploadInput,
  credentials: ConnectorCredentials,
  options: XMediaUploadOptions = {},
): Promise<XMediaUploadResult> {
  const doFetch = options.fetch ?? fetch
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const sourceId = options.sourceId ?? 'unknown'
  const token = bearerToken(credentials)
  const pin = input.sha256 === undefined ? undefined : sha256Pin(input.sha256)
  if (input.mediaCategory !== undefined && !(input.mediaCategory in X_MEDIA_LIMITS)) {
    invalid('media_category must be tweet_image, tweet_gif or tweet_video')
  }

  const source = await openSource(input.url, doFetch)
  const mediaType = source.mediaType
  const mediaCategory = input.mediaCategory ?? TYPE_CATEGORY[mediaType]
  const limit = X_MEDIA_LIMITS[mediaCategory]
  if (source.bytes > limit) {
    await source.body.cancel().catch(() => {})
    invalid(`the file is ${source.bytes} bytes; X takes ${mediaCategory} up to ${limit} bytes`)
  }

  const x = (path: string, init: RequestInit, step: string) => xJson(doFetch, `${X_MEDIA_UPLOAD_URL}${path}`, token, init, step, sourceId)

  let started: Record<string, unknown>
  try {
    started = await x('/initialize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ media_type: mediaType, total_bytes: source.bytes, media_category: mediaCategory }),
    }, 'initialize')
  } catch (error) {
    await source.body.cancel().catch(() => {})
    throw error
  }
  const mediaId = digitsId(dataOf(started).id, 'initialize')

  const hash = createHash('sha256')
  let received = 0
  let segmentIndex = 0
  const reader = source.body.getReader()
  let pending: Uint8Array[] = []
  let pendingBytes = 0
  const flush = async () => {
    if (pendingBytes === 0) return
    const segment = new Uint8Array(pendingBytes)
    let offset = 0
    for (const part of pending) { segment.set(part, offset); offset += part.byteLength }
    pending = []
    pendingBytes = 0
    const form = new FormData()
    form.append('segment_index', String(segmentIndex))
    form.append('media', new Blob([segment], { type: 'application/octet-stream' }), `segment-${segmentIndex}`)
    await x(`/${mediaId}/append`, { method: 'POST', body: form }, `append segment ${segmentIndex}`)
    segmentIndex += 1
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > source.bytes) invalid(`the source sent more than its declared ${source.bytes} bytes`)
      hash.update(value)
      let rest = value
      while (rest.byteLength > 0) {
        const take = Math.min(rest.byteLength, X_MEDIA_SEGMENT_BYTES - pendingBytes)
        pending.push(rest.subarray(0, take))
        pendingBytes += take
        rest = rest.subarray(take)
        if (pendingBytes === X_MEDIA_SEGMENT_BYTES) await flush()
      }
    }
    await flush()
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  if (received !== source.bytes) invalid(`the source sent ${received} of its declared ${source.bytes} bytes`)
  const sha256 = hash.digest('hex')
  if (pin !== undefined && pin !== sha256) {
    invalid(`the file's sha256 is ${sha256}, not the pinned ${pin}; nothing was finalized`)
  }

  const finalized = dataOf(await x(`/${mediaId}/finalize`, { method: 'POST' }, 'finalize'))
  let processing = processingOf(finalized)
  const deadline = Date.now() + (options.processingWaitMs ?? DEFAULT_PROCESSING_WAIT_MS)
  while (processing && processing.state !== 'succeeded') {
    if (processing.state === 'failed') {
      throw new IntegrationRuntimeError({
        code: 'provider_error',
        message: `X could not process media ${mediaId}${processing.error ? `: ${processing.error}` : ''}`,
      })
    }
    const waitMs = Math.max(1, processing.checkAfterSecs ?? 2) * 1000
    if (Date.now() + waitMs > deadline) break
    await sleep(waitMs)
    processing = processingOf(dataOf(await x(`?command=STATUS&media_id=${mediaId}`, { method: 'GET' }, 'status')))
  }

  const mediaKey = typeof finalized.media_key === 'string' ? finalized.media_key : null
  return {
    mediaId,
    mediaKey,
    mediaType,
    mediaCategory,
    bytes: received,
    sha256,
    sourceUrl: source.url,
    state: processing ? processing.state as XMediaUploadResult['state'] : 'succeeded',
    checkAfterSecs: processing && processing.state !== 'succeeded' ? processing.checkAfterSecs ?? null : null,
  }
}

interface OpenedSource {
  url: string
  mediaType: string
  bytes: number
  body: ReadableStream<Uint8Array>
}

/** Follow at most a few redirects, checking every hop is public https before fetching it. */
async function openSource(raw: string, doFetch: typeof fetch): Promise<OpenedSource> {
  let current = sourceUrl(raw)
  for (let hop = 0; ; hop += 1) {
    let res: Response
    // A fetch signal also governs the body, which streams to X for as long as the upload takes, so the
    // 30-second limit covers only the wait for headers and a separate cap bounds the whole transfer.
    const headers = new AbortController()
    const headerTimer = setTimeout(() => headers.abort(new Error('no response headers within 30 s')), SOURCE_HEADERS_MS)
    try {
      res = await doFetch(current.href, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.any([headers.signal, AbortSignal.timeout(SOURCE_TRANSFER_MS)]),
      })
    } catch (cause) {
      invalid(`could not fetch ${current.origin}${current.pathname} (${(cause as Error)?.message ?? 'network error'})`)
    } finally {
      clearTimeout(headerTimer)
    }
    if (res.status >= 300 && res.status < 400) {
      void res.body?.cancel().catch(() => {})
      const location = res.headers.get('location')
      if (!location || hop >= MAX_REDIRECTS) invalid('the media URL redirects too many times or without a Location')
      current = sourceUrl(new URL(location, current).href)
      continue
    }
    if (!res.ok || !res.body) {
      void res.body?.cancel().catch(() => {})
      invalid(`the media URL answered HTTP ${res.status}`)
    }
    const declared = Number(res.headers.get('content-length'))
    if (!Number.isSafeInteger(declared) || declared <= 0) {
      void res.body.cancel().catch(() => {})
      invalid('the media URL must send a Content-Length, which X needs before the upload starts')
    }
    const mediaType = mediaTypeOf(res.headers.get('content-type'), current)
    if (!mediaType) {
      void res.body.cancel().catch(() => {})
      invalid(`X posts take JPEG, PNG, WebP, GIF, MP4 or MOV; the media URL served ${res.headers.get('content-type') ?? 'no content type'}`)
    }
    return { url: current.href, mediaType, bytes: declared, body: res.body }
  }
}

function sourceUrl(raw: string): URL {
  if (typeof raw !== 'string' || raw.length > 2048 || !URL.canParse(raw)) invalid('url must be an https URL')
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password) invalid('url must be an https URL without credentials')
  // The Hub fetches this from inside the platform: refuse names that only resolve on a private network.
  if (!url.hostname.includes('.') || /\.(internal|local|localhost|svc|lan|home|corp|intranet)\.?$/i.test(url.hostname)) {
    invalid('media url host is not a public network target')
  }
  try {
    assertPublicHttpTarget(url, 'media url')
  } catch (error) {
    invalid((error as Error).message)
  }
  return url
}

function mediaTypeOf(contentType: string | null, url: URL): string | undefined {
  const declared = (contentType ?? '').split(';', 1)[0].trim().toLowerCase()
  if (declared in TYPE_CATEGORY) return declared
  if (declared && declared !== 'application/octet-stream' && declared !== 'binary/octet-stream') return undefined
  const extension = url.pathname.toLowerCase().match(/\.([a-z0-9]{2,5})$/)?.[1]
  return extension ? EXTENSION_TYPE[extension] : undefined
}

/** Read an X upload status, mapping X's error statuses onto the connector error contract. */
export async function xMediaStatus(
  mediaId: string,
  credentials: ConnectorCredentials,
  options: { fetch?: typeof fetch; sourceId?: string } = {},
): Promise<{ mediaId: string; state: string; checkAfterSecs: number | null; progressPercent: number | null }> {
  const id = digitsId(mediaId, 'status')
  const data = dataOf(await xJson(options.fetch ?? fetch, `${X_MEDIA_UPLOAD_URL}?command=STATUS&media_id=${id}`,
    bearerToken(credentials), { method: 'GET' }, 'status', options.sourceId ?? 'unknown'))
  const processing = processingOf(data)
  return {
    mediaId: id,
    state: processing?.state ?? 'succeeded',
    checkAfterSecs: processing?.checkAfterSecs ?? null,
    progressPercent: processing?.progressPercent ?? null,
  }
}

async function xJson(
  doFetch: typeof fetch,
  url: string,
  token: string,
  init: RequestInit,
  step: string,
  sourceId: string,
): Promise<Record<string, unknown>> {
  let res: Response
  try {
    res = await doFetch(url, {
      ...init,
      redirect: 'error',
      headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(120_000),
    })
  } catch (cause) {
    throw new IntegrationRuntimeError({
      code: 'provider_unavailable',
      message: `X media ${step} did not answer (${(cause as Error)?.message ?? 'network error'})`,
    })
  }
  const text = await res.text().catch(() => '')
  if (res.status === 401) {
    throw new CredentialsExpired(`X rejected the connected account during media ${step}`, sourceId, { status: 401 })
  }
  if (res.status === 429) {
    const wait = retryAfterMs(res.headers.get('retry-after') ?? resetAfter(res.headers.get('x-rate-limit-reset')))
    throw new ProviderRateLimited(`X media ${step} rate limit`, sourceId, { status: 429, retryAfterMs: wait })
  }
  if (res.status === 403) {
    throw new IntegrationRuntimeError({
      code: 'scope_missing',
      message: `X refused media ${step} (403${xDetail(text)}). Reconnect X to grant the media scope, or the account's API tier does not allow uploads.`,
      userAction: { type: 'reconnect', label: 'Reconnect X', connectorId: 'twitter' },
    })
  }
  if (!res.ok) {
    throw new IntegrationRuntimeError({
      code: res.status >= 500 ? 'provider_unavailable' : 'input_invalid',
      message: `X media ${step} failed: HTTP ${res.status}${xDetail(text)}`,
    })
  }
  if (!text) return {}
  try {
    const json = JSON.parse(text) as unknown
    return json && typeof json === 'object' && !Array.isArray(json) ? json as Record<string, unknown> : {}
  } catch {
    throw new IntegrationRuntimeError({ code: 'provider_error', message: `X media ${step} returned invalid JSON` })
  }
}

/** X's problem detail is safe to surface: it names the field X refused, never the token. */
function xDetail(text: string): string {
  try {
    const body = JSON.parse(text) as { detail?: unknown; title?: unknown; errors?: Array<{ message?: unknown }> }
    const detail = [body.detail, body.title, body.errors?.[0]?.message].find((value) => typeof value === 'string')
    return typeof detail === 'string' ? `: ${detail.slice(0, 200)}` : ''
  } catch {
    return ''
  }
}

function resetAfter(reset: string | null): string | null {
  const epoch = Number(reset)
  return Number.isFinite(epoch) && epoch > 0 ? String(Math.max(1, Math.ceil(epoch - Date.now() / 1000))) : null
}

function dataOf(body: Record<string, unknown>): Record<string, unknown> {
  const data = body.data
  return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {}
}

function processingOf(data: Record<string, unknown>):
  { state: string; checkAfterSecs?: number; progressPercent?: number; error?: string } | undefined {
  const info = data.processing_info
  if (!info || typeof info !== 'object') return undefined
  const { state, check_after_secs: checkAfter, progress_percent: progress, error } = info as Record<string, unknown>
  return {
    state: typeof state === 'string' ? state : 'pending',
    checkAfterSecs: typeof checkAfter === 'number' ? checkAfter : undefined,
    progressPercent: typeof progress === 'number' ? progress : undefined,
    error: error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : undefined,
  }
}

function digitsId(value: unknown, step: string): string {
  if (typeof value === 'string' && /^[0-9]{1,19}$/.test(value)) return value
  if (step === 'status') invalid('media_id must be the numeric id media.upload returned')
  throw new IntegrationRuntimeError({ code: 'provider_error', message: `X media ${step} returned no media id` })
}

function sha256Pin(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-fA-F]{64}$/.test(value)) invalid('sha256 must be 64 hex characters')
  return value.toLowerCase()
}

function bearerToken(credentials: ConnectorCredentials): string {
  const token = credentials.kind === 'oauth2' ? credentials.accessToken : credentials.kind === 'api-key' ? credentials.apiKey : ''
  if (!token || !token.trim()) {
    throw new IntegrationRuntimeError({
      code: 'provider_auth_failed',
      message: 'X media upload needs the connected account\'s user access token',
      userAction: { type: 'reconnect', label: 'Reconnect X', connectorId: 'twitter' },
    })
  }
  return token
}

function invalid(message: string): never {
  throw new IntegrationRuntimeError({ code: 'input_invalid', message: `X media: ${message}` })
}
