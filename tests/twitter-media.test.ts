import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { twitter } from '../src/connectors/adapters/twitter.js'
import { uploadXMedia, X_MEDIA_SEGMENT_BYTES } from '../src/connectors/adapters/twitter-media.js'
import type { ResolvedDataSource } from '../src/connectors/index'

const MEDIA_ID = '1880028106020515840'

function source(): ResolvedDataSource {
  return {
    id: 'src_twitter_1',
    projectId: 'proj_1',
    publishedAgentId: null,
    kind: 'twitter',
    label: 'X',
    consistencyModel: 'authoritative',
    scopes: [],
    metadata: {},
    credentials: { kind: 'oauth2', accessToken: 'user-token' },
    status: 'active',
  }
}

interface Call { method: string; url: string; json?: unknown; segment?: { index: number; bytes: number } }

/**
 * A fake file host plus a fake X v2 media API with the request and response
 * shapes from docs.x.com (initialize, append, finalize, status, create post).
 * It refuses anything without the user bearer, so a passing test proves the
 * token reached every X call.
 */
function fakeX(files: Record<string, { bytes: Uint8Array<ArrayBuffer>; type: string; length?: string; redirect?: string }>,
  processing: Array<Record<string, unknown> | undefined> = [undefined]) {
  const calls: Call[] = []
  let appended = 0
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const handler = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const method = init.method ?? 'GET'
    const file = files[url.href]
    if (file) {
      calls.push({ method, url: url.href })
      if (file.redirect) return new Response(null, { status: 302, headers: { location: file.redirect } })
      return new Response(file.bytes, {
        headers: { 'content-type': file.type, 'content-length': file.length ?? String(file.bytes.byteLength) },
      })
    }
    if ((init.headers as Record<string, string>)?.authorization !== 'Bearer user-token') return json({ title: 'Unauthorized' }, 401)
    const call: Call = { method, url: url.href }
    calls.push(call)
    if (url.href === 'https://api.x.com/2/media/upload/initialize') {
      call.json = JSON.parse(String(init.body))
      return json({ data: { id: MEDIA_ID, media_key: `7_${MEDIA_ID}`, expires_after_secs: 86400 } })
    }
    if (url.href === `https://api.x.com/2/media/upload/${MEDIA_ID}/append`) {
      const form = init.body as FormData
      const media = form.get('media') as Blob
      call.segment = { index: Number(form.get('segment_index')), bytes: media.size }
      appended += media.size
      return json({ data: { expires_at: 1 } })
    }
    if (url.href === `https://api.x.com/2/media/upload/${MEDIA_ID}/finalize`) {
      const info = processing.shift()
      return json({ data: { id: MEDIA_ID, media_key: `7_${MEDIA_ID}`, size: appended, ...(info ? { processing_info: info } : {}) } })
    }
    if (url.origin + url.pathname === 'https://api.x.com/2/media/upload' && url.searchParams.get('command') === 'STATUS') {
      return json({ data: { id: MEDIA_ID, processing_info: processing.shift() ?? { state: 'succeeded' } } })
    }
    if (url.href === 'https://api.twitter.com/2/tweets' && method === 'POST') {
      call.json = JSON.parse(String(init.body))
      return json({ data: { id: '1990000000000000001', text: 'ad' } }, 201)
    }
    return json({ title: 'Not Found' }, 404)
  }
  return { calls, fetch: vi.fn(handler) as unknown as typeof fetch }
}

function bytesOf(size: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size)
  for (let i = 0; i < size; i += 1) out[i] = (i * 31 + 7) & 0xff
  return out
}

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

describe('X media upload', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('uploads an image by URL through the Hub adapter and posts it with media_ids', async () => {
    const png = bytesOf(200_000)
    const x = fakeX({ 'https://cdn.example.com/ad.png': { bytes: png, type: 'image/png' } })
    vi.stubGlobal('fetch', x.fetch)
    const adapter = twitter({ clientId: 'id', clientSecret: 'secret' })

    const uploaded = await adapter.executeMutation!({
      source: source(),
      capabilityName: 'media.upload',
      args: { url: 'https://cdn.example.com/ad.png', sha256: sha(png) },
      idempotencyKey: 'up-1',
    })
    expect(uploaded).toMatchObject({
      status: 'committed',
      data: { mediaId: MEDIA_ID, mediaType: 'image/png', mediaCategory: 'tweet_image', bytes: 200_000, sha256: sha(png), state: 'succeeded' },
    })
    expect(x.calls.find((c) => c.url.endsWith('/initialize'))?.json)
      .toEqual({ media_type: 'image/png', total_bytes: 200_000, media_category: 'tweet_image' })

    const posted = await adapter.executeMutation!({
      source: source(),
      capabilityName: 'tweets.create',
      args: { text: 'ad', media_ids: [MEDIA_ID] },
      idempotencyKey: 'post-1',
    })
    expect(posted.status).toBe('committed')
    expect(x.calls.at(-1)?.json).toEqual({ text: 'ad', media: { media_ids: [MEDIA_ID] } })
  })

  it('tweets.create with media by URL uploads only when the approved post runs, and posts nothing on a hash mismatch', async () => {
    const png = bytesOf(50_000)
    const x = fakeX({ 'https://cdn.example.com/ad.png': { bytes: png, type: 'image/png' } })
    vi.stubGlobal('fetch', x.fetch)
    const adapter = twitter({ clientId: 'id', clientSecret: 'secret' })
    const post = (sha256: string) => adapter.executeMutation!({
      source: source(),
      capabilityName: 'tweets.create',
      args: { text: 'ad', media: [{ url: 'https://cdn.example.com/ad.png', sha256 }] },
      idempotencyKey: 'post-media',
    })

    await expect(post('b'.repeat(64))).rejects.toThrow(/not the pinned/)
    expect(x.calls.some((c) => c.url === 'https://api.twitter.com/2/tweets')).toBe(false)

    const posted = await post(sha(png))
    expect(posted).toMatchObject({ status: 'committed', data: { data: { id: '1990000000000000001' }, media: [{ mediaId: MEDIA_ID, sha256: sha(png) }] } })
    expect(x.calls.at(-1)?.json).toEqual({ text: 'ad', media: { media_ids: [MEDIA_ID] } })
  })

  it('streams a video in segments, then waits for X to finish processing', async () => {
    const mp4 = bytesOf(2 * X_MEDIA_SEGMENT_BYTES + 12_345)
    const x = fakeX({ 'https://cdn.example.com/ad.mp4': { bytes: mp4, type: 'video/mp4' } },
      [{ state: 'pending', check_after_secs: 1 }, { state: 'in_progress', check_after_secs: 2, progress_percent: 40 }, { state: 'succeeded' }])
    const waits: number[] = []
    const result = await uploadXMedia({ url: 'https://cdn.example.com/ad.mp4' }, source().credentials,
      { fetch: x.fetch, sleep: async (ms) => { waits.push(ms) } })

    expect(x.calls.filter((c) => c.segment).map((c) => c.segment))
      .toEqual([{ index: 0, bytes: X_MEDIA_SEGMENT_BYTES }, { index: 1, bytes: X_MEDIA_SEGMENT_BYTES }, { index: 2, bytes: 12_345 }])
    expect(waits).toEqual([1000, 2000])
    expect(result).toMatchObject({ mediaId: MEDIA_ID, mediaCategory: 'tweet_video', bytes: mp4.byteLength, sha256: sha(mp4), state: 'succeeded' })
  })

  it('returns a pending video when processing outlasts the wait, for media.status to finish', async () => {
    const x = fakeX({ 'https://cdn.example.com/ad.mp4': { bytes: bytesOf(1000), type: 'video/mp4' } },
      [{ state: 'in_progress', check_after_secs: 30 }])
    const result = await uploadXMedia({ url: 'https://cdn.example.com/ad.mp4' }, source().credentials,
      { fetch: x.fetch, processingWaitMs: 5_000, sleep: async () => { throw new Error('must not wait') } })
    expect(result).toMatchObject({ state: 'in_progress', checkAfterSecs: 30 })
  })

  it('never finalizes bytes that differ from the pinned sha256', async () => {
    const x = fakeX({ 'https://cdn.example.com/ad.png': { bytes: bytesOf(5000), type: 'image/png' } })
    await expect(uploadXMedia({ url: 'https://cdn.example.com/ad.png', sha256: 'a'.repeat(64) }, source().credentials, { fetch: x.fetch }))
      .rejects.toThrow(/sha256 .* not the pinned/)
    expect(x.calls.some((c) => c.url.endsWith('/finalize'))).toBe(false)
  })

  it('refuses before contacting X: private redirects, oversize images and unsupported types', async () => {
    const x = fakeX({
      'https://cdn.example.com/hop.png': { bytes: new Uint8Array(), type: 'image/png', redirect: 'https://169.254.169.254/latest' },
      'https://cdn.example.com/big.png': { bytes: new Uint8Array(1), type: 'image/png', length: String(6 * 1024 * 1024) },
      'https://cdn.example.com/page.html': { bytes: bytesOf(10), type: 'text/html' },
    })
    const upload = (url: string) => uploadXMedia({ url }, source().credentials, { fetch: x.fetch })
    await expect(upload('https://cdn.example.com/hop.png')).rejects.toThrow(/not a public network target/)
    await expect(upload('https://cdn.example.com/big.png')).rejects.toThrow(/X takes tweet_image up to 5242880 bytes/)
    await expect(upload('https://cdn.example.com/page.html')).rejects.toThrow(/served text\/html/)
    await expect(upload('http://cdn.example.com/ad.png')).rejects.toThrow(/https URL/)
    await expect(upload('https://platform-db/dump.png')).rejects.toThrow(/not a public network target/)
    await expect(upload('https://metadata.google.internal/x.png')).rejects.toThrow(/not a public network target/)
    expect(x.calls.some((c) => c.url.startsWith('https://api.x.com'))).toBe(false)
  })

  it('tweets.create refuses malformed media_ids before posting', async () => {
    const x = fakeX({})
    vi.stubGlobal('fetch', x.fetch)
    await expect(twitter({ clientId: 'id', clientSecret: 'secret' }).executeMutation!({
      source: source(),
      capabilityName: 'tweets.create',
      args: { text: 'ad', media_ids: ['1', '2', '3', '4', '5'] },
      idempotencyKey: 'post-2',
    })).rejects.toThrow(/1-4 numeric media ids/)
    expect(x.calls).toEqual([])
  })
})
