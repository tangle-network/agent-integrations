import { afterEach, describe, expect, it, vi } from 'vitest'
import { deepgramConnector } from '../src/connectors/adapters/deepgram.js'
import { elevenlabsConnector } from '../src/connectors/adapters/elevenlabs.js'
import { phonyConnector } from '../src/connectors/adapters/phony.js'
import type { ResolvedDataSource } from '../src/connectors/types.js'
import { createConnectorVoiceProvider, VoiceProviderError } from '../src/voice/index.js'

function source(kind: string): ResolvedDataSource {
  return {
    id: `source-${kind}`,
    projectId: 'project-1',
    publishedAgentId: null,
    kind,
    label: kind,
    consistencyModel: 'authoritative',
    scopes: [],
    metadata: {},
    credentials: { kind: 'api-key', apiKey: 'test-key' },
    status: 'active',
  }
}

function json(value: unknown): Response {
  return Response.json(value)
}

afterEach(() => vi.unstubAllGlobals())

describe('connector voice provider', () => {
  it('reports actual ph0ny capabilities and maps URL transcripts', async () => {
    const send = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json({
      text: 'My knee feels better.',
      language: 'en',
      duration: 4.25,
      segments: [{ start: 0, end: 4.25, text: 'My knee feels better.' }],
    }))
    vi.stubGlobal('fetch', send)
    const provider = createConnectorVoiceProvider({ connector: phonyConnector, source: source('phony') })

    expect(provider.capabilities()).toEqual({ transcription: ['url'], synthesis: true })
    await expect(provider.transcribe({
      audioUrl: 'https://media.example.test/dictation.webm',
      language: 'en',
      idempotencyKey: 'transcribe-1',
    })).resolves.toEqual({
      text: 'My knee feels better.',
      language: 'en',
      durationSeconds: 4.25,
      segments: [{ start: 0, end: 4.25, text: 'My knee feels better.' }],
    })
    const [url, init] = send.mock.calls[0]!
    expect(String(url)).toBe('https://api.ph0ny.com/v1/transcribe')
    expect(JSON.parse(String(init?.body))).toEqual({ audioUrl: 'https://media.example.test/dictation.webm', language: 'en' })
  })

  it('refuses private Blob input on a URL-only provider without uploading it', async () => {
    const send = vi.fn()
    vi.stubGlobal('fetch', send)
    const provider = createConnectorVoiceProvider({ connector: phonyConnector, source: source('phony') })

    await expect(provider.transcribe({ audio: new Blob(['private audio'], { type: 'audio/webm' }) }))
      .rejects.toMatchObject({ code: 'unsupported' })
    expect(send).not.toHaveBeenCalled()
  })

  it('uses Deepgram private bytes without creating a public audio URL', async () => {
    const send = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json({
      metadata: { request_id: 'request-1' },
      results: { channels: [{ alternatives: [{ transcript: 'Hola, hello.' }] }] },
    }))
    vi.stubGlobal('fetch', send)
    const provider = createConnectorVoiceProvider({ connector: deepgramConnector, source: source('deepgram') })

    expect(provider.capabilities()).toEqual({ transcription: ['bytes', 'url'], synthesis: true })
    const bytes = Uint8Array.from([0, 1, 2, 127, 128, 255])
    await expect(provider.transcribe({ audio: new Blob([bytes], { type: 'audio/ogg; codecs=opus' }) }))
      .resolves.toMatchObject({ text: 'Hola, hello.', language: 'multi' })
    const [url, init] = send.mock.calls[0]!
    expect(String(url)).toContain('https://api.deepgram.com/v1/listen?')
    expect(new Headers(init?.headers).get('content-type')).toBe('audio/ogg')
    expect(new Uint8Array(init?.body as ArrayBuffer)).toEqual(bytes)
  })

  it('normalizes Deepgram URL transcription results', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({
      metadata: { duration: 3.5, detected_language: 'es' },
      results: { channels: [{ alternatives: [{ transcript: 'Necesito ayuda.' }] }] },
    })))
    const provider = createConnectorVoiceProvider({ connector: deepgramConnector, source: source('deepgram') })

    await expect(provider.transcribe({ audioUrl: 'https://media.example.test/help.mp3' })).resolves.toEqual({
      text: 'Necesito ayuda.', language: 'es', durationSeconds: 3.5,
    })
  })

  it('returns the actual ElevenLabs audio bytes and forwards its voice and model', async () => {
    const bytes = Uint8Array.from([0xff, 0xfb, 0x90, 0, 0x80, 0xc3])
    const send = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(bytes, { headers: { 'content-type': 'audio/mpeg' } }))
    vi.stubGlobal('fetch', send)
    const provider = createConnectorVoiceProvider({
      connector: elevenlabsConnector,
      source: source('elevenlabs'),
      defaultVoiceId: 'voice-default',
    })

    await expect(provider.synthesize({ text: 'A short voice note.', model: 'eleven_multilingual_v2' })).resolves.toEqual({
      bytes,
      contentType: 'audio/mpeg',
    })
    const [url, init] = send.mock.calls[0]!
    expect(String(url)).toContain('/v1/text-to-speech/voice-default?output_format=mp3_44100_128')
    expect(JSON.parse(String(init?.body))).toEqual({ text: 'A short voice note.', model_id: 'eleven_multilingual_v2' })
  })

  it('downloads ph0ny speech immediately and does not expose its temporary URL', async () => {
    const audio = Uint8Array.from([1, 3, 3, 7])
    const send = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      if (String(input).includes('/v1/synthesize')) return json({ audioUrl: 'https://cdn.example.test/private-note.mp3', duration: 2 })
      return new Response(audio, { headers: { 'content-type': 'audio/mpeg' } })
    })
    vi.stubGlobal('fetch', send)
    const provider = createConnectorVoiceProvider({ connector: phonyConnector, source: source('phony') })

    const result = await provider.synthesize({ text: 'Your next check-in is tomorrow.', voiceId: 'ash' })
    expect(result).toEqual({ bytes: audio, contentType: 'audio/mpeg', durationSeconds: 2 })
    expect(JSON.stringify(result)).not.toContain('cdn.example.test')
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1]?.[1]).toMatchObject({ redirect: 'error' })
  })

  it('bounds provider-returned base64 audio before accepting it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(Uint8Array.from([1, 2, 3, 4, 5]), {
      headers: { 'content-type': 'audio/mpeg' },
    })))
    const provider = createConnectorVoiceProvider({
      connector: elevenlabsConnector,
      source: source('elevenlabs'),
      defaultVoiceId: 'voice-default',
      maxAudioBytes: 4,
    })

    await expect(provider.synthesize({ text: 'Too much audio' })).rejects.toMatchObject({ code: 'response_too_large' })
  })

  it('bounds streamed ph0ny downloads', async () => {
    const send = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/v1/synthesize')) return json({ audioUrl: 'https://cdn.example.test/large.mp3' })
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(Uint8Array.from([1, 2, 3]))
          controller.enqueue(Uint8Array.from([4, 5, 6]))
          controller.close()
        },
      }), { headers: { 'content-type': 'audio/mpeg' } })
    })
    vi.stubGlobal('fetch', send)
    const provider = createConnectorVoiceProvider({ connector: phonyConnector, source: source('phony'), maxAudioBytes: 4 })

    await expect(provider.synthesize({ text: 'Bounded audio' })).rejects.toMatchObject({ code: 'response_too_large' })
  })

  it('rejects local provider media URLs and inactive sources', async () => {
    const provider = createConnectorVoiceProvider({ connector: phonyConnector, source: source('phony') })
    await expect(provider.transcribe({ audioUrl: 'https://127.0.0.1/private.mp3' })).rejects.toMatchObject({ code: 'invalid_input' })

    const inactive = createConnectorVoiceProvider({
      connector: phonyConnector,
      source: { ...source('phony'), status: 'revoked' },
    })
    await expect(inactive.synthesize({ text: 'No request' })).rejects.toMatchObject({ code: 'source_unavailable' })
  })

  it('exposes typed failures for unsupported synthesis options', async () => {
    const provider = createConnectorVoiceProvider({
      connector: elevenlabsConnector,
      source: source('elevenlabs'),
      defaultVoiceId: 'voice-default',
    })
    const failure = await provider.synthesize({ text: 'Hello', format: 'wav' }).catch(error => error)
    expect(failure).toBeInstanceOf(VoiceProviderError)
    expect(failure).toMatchObject({ code: 'unsupported' })
  })
})
