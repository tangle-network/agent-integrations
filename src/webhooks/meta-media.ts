import { createHash } from 'node:crypto'
import { metaErrorCode, metaFailure } from '../connectors/adapters/meta-errors.js'
import { META_GRAPH_URL, metaSha256 } from '../connectors/adapters/whatsapp-cloud.js'

export class MetaMediaError extends Error {
  override readonly name = 'MetaMediaError'
  constructor(
    /** Only `unavailable` is worth trying again. */
    readonly code: 'too_large' | 'mismatch' | 'not_found' | 'access_lost' | 'unavailable',
    message: string,
  ) {
    super(message)
  }
}

const FILE_HOSTS = ['.fbsbx.com', '.fbcdn.net', '.facebook.com']

/** Fetch one file a person sent on WhatsApp and check its size and SHA-256.
 * A plain function, not a connector action, so the bytes never travel as text. */
export async function downloadMetaMedia(input: {
  mediaId: string
  phoneNumberId: string
  accessToken: string
  maxBytes: number
  expectedSha256?: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<{ bytes: Uint8Array; contentType: string; size: number; sha256: string }> {
  const { mediaId, phoneNumberId, maxBytes, expectedSha256 } = input
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('maxBytes must be a positive whole number')
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(mediaId) || !/^[0-9]{1,64}$/.test(phoneNumberId)) {
    throw new MetaMediaError('not_found', 'Not a Meta media ID and phone number ID')
  }

  const get = async (url: string, timeoutMs: number): Promise<Response> => {
    const timeout = AbortSignal.timeout(timeoutMs)
    const response = await (input.fetchImpl ?? fetch)(url, {
      headers: { authorization: `Bearer ${input.accessToken}` },
      redirect: 'error',
      signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
    })
    if (!response.ok) throw refusedMedia(response.status, await response.text().catch(() => ''))
    return response
  }

  try {
    const found = await (await get(`${META_GRAPH_URL}/${mediaId}?phone_number_id=${phoneNumberId}`, 10_000)).json() as
      { url?: unknown; mime_type?: unknown; sha256?: unknown; file_size?: unknown } | null
    const url = fileUrl(found?.url)
    const size = found?.file_size === undefined ? undefined : Number(found.file_size)
    if (size !== undefined && size > maxBytes) throw tooLarge(maxBytes)

    const response = await get(url, 60_000)
    const bytes = await readAtMost(response, maxBytes)
    if (size !== undefined && size !== bytes.byteLength) throw new MetaMediaError('mismatch', 'The file is not the size Meta reported')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if ([found?.sha256, expectedSha256].some(expected => expected !== undefined && metaSha256(expected) !== sha256)) {
      throw new MetaMediaError('mismatch', 'The file does not match its SHA-256')
    }
    const contentType = typeof found?.mime_type === 'string' && found.mime_type ? found.mime_type : response.headers.get('content-type')
    return { bytes, contentType: contentType || 'application/octet-stream', size: bytes.byteLength, sha256 }
  } catch (error) {
    if (error instanceof MetaMediaError) throw error
    // A lost connection, a timeout, a redirect or an unreadable answer. The cause can name the signed URL, so it is not kept.
    throw new MetaMediaError('unavailable', 'Meta did not return the file')
  }
}

const tooLarge = (maxBytes: number) => new MetaMediaError('too_large', `The file is larger than ${maxBytes} bytes`)

function refusedMedia(status: number, body: string): MetaMediaError {
  const { reason, result } = metaFailure({ code: metaErrorCode(body), httpStatus: status, from: 'response' })
  const code = reason === 'access_lost' || reason === 'account_blocked' || status === 401 || status === 403 ? 'access_lost'
    : result === 'failed' ? 'not_found' : 'unavailable'
  return new MetaMediaError(code, `Meta refused the file (HTTP ${status})`)
}

/** The token goes only to Meta's own file hosts. */
function fileUrl(value: unknown): string {
  const url = new URL(String(value))
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !FILE_HOSTS.some(host => url.hostname.endsWith(host))) {
    throw new MetaMediaError('unavailable', 'Meta named a file address outside its own hosts')
  }
  return url.href
}

async function readAtMost(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel()
    throw tooLarge(maxBytes)
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body?.getReader()
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    size += part.value.byteLength
    if (size > maxBytes) {
      await reader?.cancel()
      throw tooLarge(maxBytes)
    }
    chunks.push(part.value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}
