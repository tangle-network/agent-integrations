import type {
  CapabilityMutationResult,
  ConnectorAdapter,
  ConnectorInvocation,
  ResolvedDataSource,
} from '../connectors/types.js'
import { assertPublicHttpTarget } from '../connectors/adapters/public-http-target.js'

export type VoiceAudioInput = Blob
export type VoiceTranscriptionInputKind = 'bytes' | 'url'

export interface VoiceCapabilities {
  transcription: readonly VoiceTranscriptionInputKind[]
  synthesis: boolean
}

export interface VoiceTranscriptSegment {
  start: number
  end: number
  text: string
  speaker?: string
}

export interface VoiceTranscript {
  text: string
  language?: string
  durationSeconds?: number
  segments?: VoiceTranscriptSegment[]
}

export interface VoiceAudio {
  bytes: Uint8Array
  contentType: string
  durationSeconds?: number
}

interface VoiceRequestOptions {
  signal?: AbortSignal
  idempotencyKey?: string
}

export type VoiceTranscriptionRequest = VoiceRequestOptions & {
  language?: string
} & (
  | { audio: VoiceAudioInput; audioUrl?: never }
  | { audioUrl: string; audio?: never }
)

export interface VoiceSynthesisRequest extends VoiceRequestOptions {
  text: string
  voiceId?: string
  provider?: string
  model?: string
  format?: 'mp3' | 'wav' | 'ogg'
  speed?: number
}

export interface VoiceProvider {
  capabilities(): VoiceCapabilities
  transcribe(request: VoiceTranscriptionRequest): Promise<VoiceTranscript>
  synthesize(request: VoiceSynthesisRequest): Promise<VoiceAudio>
}

export type VoiceErrorCode =
  | 'unsupported'
  | 'invalid_input'
  | 'invalid_response'
  | 'response_too_large'
  | 'download_failed'
  | 'provider_rejected'
  | 'source_unavailable'

export class VoiceProviderError extends Error {
  override readonly name = 'VoiceProviderError'

  constructor(
    public readonly code: VoiceErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

export interface ConnectorVoiceProviderOptions {
  connector: ConnectorAdapter
  source: ResolvedDataSource
  fetchImpl?: typeof fetch
  maxAudioBytes?: number
  defaultVoiceId?: string
}

type CapabilityName = 'transcribe' | 'speech_to_text' | 'transcription.create' | 'transcription.bytes'
type SynthesisName = 'synthesize_speech' | 'speech.synthesis' | 'speak.generate'

const DEFAULT_MAX_AUDIO_BYTES = 16_000_000
const URL_TRANSCRIPTION: readonly CapabilityName[] = ['transcribe', 'speech_to_text', 'transcription.create']
const SYNTHESIS: readonly SynthesisName[] = ['synthesize_speech', 'speech.synthesis', 'speak.generate']

export function createConnectorVoiceProvider(options: ConnectorVoiceProviderOptions): VoiceProvider {
  const { connector, source } = options
  const maxAudioBytes = options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES
  if (!Number.isSafeInteger(maxAudioBytes) || maxAudioBytes < 1) {
    throw new VoiceProviderError('invalid_input', 'maxAudioBytes must be a positive safe integer')
  }
  if (source.kind !== connector.manifest.kind) {
    throw new VoiceProviderError('invalid_input', 'The voice source kind must match its connector')
  }
  const names = new Set(connector.manifest.capabilities.map(capability => capability.name))
  const urlCapability = URL_TRANSCRIPTION.find(name => names.has(name))
  const byteCapability = names.has('transcription.bytes') ? 'transcription.bytes' as const : undefined
  const synthesisCapability = SYNTHESIS.find(name => names.has(name))
  const transcription = [...(byteCapability ? ['bytes' as const] : []), ...(urlCapability ? ['url' as const] : [])]
  const fetchImpl = options.fetchImpl ?? fetch

  function invocation(capabilityName: string, args: Record<string, unknown>, request: VoiceRequestOptions): ConnectorInvocation {
    if (source.status !== 'active') {
      throw new VoiceProviderError('source_unavailable', 'The voice connection is not active')
    }
    return {
      source,
      capabilityName,
      args,
      idempotencyKey: request.idempotencyKey ?? globalThis.crypto.randomUUID(),
    }
  }

  return {
    capabilities: () => ({ transcription: [...transcription], synthesis: synthesisCapability !== undefined }),

    async transcribe(request) {
      if ('audio' in request && request.audio) {
        if (!byteCapability) {
          throw new VoiceProviderError(
            'unsupported',
            `${connector.manifest.displayName} transcription requires a public audio URL; private Blob input is not supported`,
          )
        }
        const audio = request.audio
        if (audio.size < 1 || audio.size > maxAudioBytes) {
          throw new VoiceProviderError('invalid_input', `Audio must contain 1-${maxAudioBytes} bytes`)
        }
        const bytes = new Uint8Array(await audio.arrayBuffer())
        const contentType = normalizeAudioContentType(audio.type)
        const result = await connector.executeMutation?.(invocation(byteCapability, {
          contentBase64: encodeBase64(bytes),
          contentType,
        }, request))
        return normalizeTranscript(requireCommitted(result, byteCapability))
      }

      if (!urlCapability) {
        throw new VoiceProviderError('unsupported', `${connector.manifest.displayName} does not support URL transcription`)
      }
      const audioUrl = publicHttpsUrl(request.audioUrl, 'Transcription audio URL')
      const args: Record<string, unknown> = urlCapability === 'transcription.create'
        ? { url: audioUrl }
        : { audioUrl }
      if (request.language) {
        args[urlCapability === 'speech_to_text' ? 'languageCode' : 'language'] = request.language
      }
      const capability = connector.manifest.capabilities.find(item => item.name === urlCapability)
      const result = capability?.class === 'read'
        ? await connector.executeRead?.(invocation(urlCapability, args, request))
        : await connector.executeMutation?.(invocation(urlCapability, args, request))
      if (!result) throw missingCapability(urlCapability)
      const data = 'fetchedAt' in result ? result.data : requireCommitted(result, urlCapability)
      return normalizeTranscript(data)
    },

    async synthesize(request) {
      if (!synthesisCapability) {
        throw new VoiceProviderError('unsupported', `${connector.manifest.displayName} does not support speech synthesis`)
      }
      if (!request.text.trim()) throw new VoiceProviderError('invalid_input', 'Speech text must not be empty')
      const format = request.format ?? 'mp3'
      if (synthesisCapability === 'speech.synthesis' && (format !== 'mp3' || request.speed !== undefined || request.provider !== undefined)) {
        throw new VoiceProviderError('unsupported', 'ElevenLabs connector synthesis supports MP3 without speed or provider overrides')
      }
      const voiceId = request.voiceId ?? options.defaultVoiceId
      let args: Record<string, unknown>
      if (synthesisCapability === 'synthesize_speech') {
        args = { text: request.text, format }
        if (voiceId) args.voiceId = voiceId
        if (request.provider) args.provider = request.provider
        if (request.speed !== undefined) args.speed = request.speed
      } else if (synthesisCapability === 'speech.synthesis') {
        if (!voiceId) throw new VoiceProviderError('invalid_input', 'ElevenLabs synthesis requires voiceId or defaultVoiceId')
        args = { text: request.text, voiceId }
        if (request.model) args.modelId = request.model
      } else {
        if (request.provider !== undefined || request.speed !== undefined) {
          throw new VoiceProviderError('unsupported', 'Deepgram connector synthesis does not support provider or speed overrides')
        }
        args = { text: request.text, encoding: format }
        const model = request.model ?? voiceId
        if (model) args.model = model
      }
      const result = requireCommitted(
        await connector.executeMutation?.(invocation(synthesisCapability, args, request)),
        synthesisCapability,
      )
      return normalizeSpeech(result, {
        capability: synthesisCapability,
        format,
        fetchImpl,
        maxAudioBytes,
        signal: request.signal,
      })
    },
  }
}

function requireCommitted(result: CapabilityMutationResult | undefined, capability: string): unknown {
  if (!result) throw missingCapability(capability)
  if (result.status === 'committed') return result.data
  throw new VoiceProviderError('provider_rejected', `${capability} did not complete: ${result.message}`)
}

function missingCapability(capability: string): VoiceProviderError {
  return new VoiceProviderError('unsupported', `Connector does not implement ${capability}`)
}

function normalizeTranscript(value: unknown): VoiceTranscript {
  const data = record(value)
  let text = string(data?.text)
  let language = string(data?.language) ?? string(data?.languageCode)
  let durationSeconds = finiteNumber(data?.durationSeconds) ?? finiteNumber(data?.duration)
  let rawSegments = data?.segments
  if (text === undefined && data && record(data.results)) {
    const results = record(data.results)!
    const channel = Array.isArray(results.channels) ? record(results.channels[0]) : undefined
    const alternative = channel && Array.isArray(channel.alternatives) ? record(channel.alternatives[0]) : undefined
    text = string(alternative?.transcript)
    language ??= string(record(data.metadata)?.detected_language)
    durationSeconds ??= finiteNumber(record(data.metadata)?.duration)
  }
  if (text === undefined) throw new VoiceProviderError('invalid_response', 'Voice provider returned no transcript text')
  const transcript: VoiceTranscript = { text }
  if (language) transcript.language = language
  if (durationSeconds !== undefined) transcript.durationSeconds = durationSeconds
  if (Array.isArray(rawSegments)) {
    const segments = rawSegments.map(normalizeSegment).filter(segment => segment !== undefined)
    if (segments.length) transcript.segments = segments
  }
  return transcript
}

function normalizeSegment(value: unknown): VoiceTranscriptSegment | undefined {
  const segment = record(value)
  const start = finiteNumber(segment?.start)
  const end = finiteNumber(segment?.end)
  const text = string(segment?.text)
  if (start === undefined || end === undefined || text === undefined) return undefined
  const normalized: VoiceTranscriptSegment = { start, end, text }
  const speaker = string(segment?.speaker)
  if (speaker) normalized.speaker = speaker
  return normalized
}

async function normalizeSpeech(
  value: unknown,
  options: {
    capability: SynthesisName
    format: 'mp3' | 'wav' | 'ogg'
    fetchImpl: typeof fetch
    maxAudioBytes: number
    signal?: AbortSignal
  },
): Promise<VoiceAudio> {
  const data = record(value)
  if (!data) throw new VoiceProviderError('invalid_response', 'Voice provider returned no audio')
  if (options.capability === 'synthesize_speech') {
    const audioUrl = publicHttpsUrl(string(data.audioUrl), 'Synthesized audio URL')
    const audio = await downloadAudio(audioUrl, options.fetchImpl, options.maxAudioBytes, options.signal)
    const durationSeconds = finiteNumber(data.durationSeconds)
    return durationSeconds === undefined ? audio : { ...audio, durationSeconds }
  }
  const encoded = string(data.base64)
  if (!encoded) throw new VoiceProviderError('invalid_response', 'Voice provider returned no base64 audio')
  const bytes = decodeBase64(encoded, options.maxAudioBytes)
  const contentType = normalizeAudioContentType(string(data.contentType) ?? contentTypeForFormat(options.format))
  return { bytes, contentType }
}

async function downloadAudio(
  url: string,
  fetchImpl: typeof fetch,
  maxAudioBytes: number,
  signal?: AbortSignal,
): Promise<VoiceAudio> {
  let response: Response
  try {
    response = await fetchImpl(url, { redirect: 'error', signal })
  } catch (error) {
    throw new VoiceProviderError('download_failed', 'Could not download provider audio', { cause: error })
  }
  if (!response.ok) {
    throw new VoiceProviderError('download_failed', `Provider audio download returned HTTP ${response.status}`)
  }
  const declaredLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > maxAudioBytes) {
    await response.body?.cancel()
    throw new VoiceProviderError('response_too_large', `Provider audio exceeds ${maxAudioBytes} bytes`)
  }
  const contentType = normalizeAudioContentType(response.headers.get('content-type') ?? contentTypeFromUrl(url))
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    assertAudioSize(bytes.byteLength, maxAudioBytes)
    return { bytes, contentType }
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    length += value.byteLength
    if (length > maxAudioBytes) {
      await reader.cancel()
      throw new VoiceProviderError('response_too_large', `Provider audio exceeds ${maxAudioBytes} bytes`)
    }
    chunks.push(value)
  }
  assertAudioSize(length, maxAudioBytes)
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { bytes, contentType }
}

function assertAudioSize(size: number, maxAudioBytes: number): void {
  if (size < 1) throw new VoiceProviderError('invalid_response', 'Voice provider returned empty audio')
  if (size > maxAudioBytes) throw new VoiceProviderError('response_too_large', `Provider audio exceeds ${maxAudioBytes} bytes`)
}

function publicHttpsUrl(value: string | undefined, label: string): string {
  if (!value) throw new VoiceProviderError('invalid_input', `${label} is required`)
  let url: URL
  try {
    url = new URL(value)
  } catch (error) {
    throw new VoiceProviderError('invalid_input', `${label} must be a valid HTTPS URL`, { cause: error })
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new VoiceProviderError('invalid_input', `${label} must be an HTTPS URL without embedded credentials`)
  }
  try {
    assertPublicHttpTarget(url, label)
  } catch (error) {
    throw new VoiceProviderError('invalid_input', `${label} must target a public host`, { cause: error })
  }
  return url.toString()
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

function decodeBase64(encoded: string, maxAudioBytes: number): Uint8Array {
  if (encoded.length % 4 !== 0 || encoded.length > 4 * Math.ceil(maxAudioBytes / 3) || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new VoiceProviderError('invalid_response', 'Voice provider returned invalid or oversized base64 audio')
  }
  let binary: string
  try {
    binary = atob(encoded)
  } catch (error) {
    throw new VoiceProviderError('invalid_response', 'Voice provider returned invalid base64 audio', { cause: error })
  }
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
  assertAudioSize(bytes.byteLength, maxAudioBytes)
  if (encodeBase64(bytes) !== encoded) {
    throw new VoiceProviderError('invalid_response', 'Voice provider returned non-canonical base64 audio')
  }
  return bytes
}

function normalizeAudioContentType(value: string): string {
  const contentType = value.split(';', 1)[0]!.trim().toLowerCase()
  if (!/^audio\/[a-z0-9!#$&^_.+-]+$/.test(contentType)) {
    throw new VoiceProviderError('invalid_response', `Unsupported audio content type: ${contentType || 'missing'}`)
  }
  return contentType
}

function contentTypeForFormat(format: 'mp3' | 'wav' | 'ogg'): string {
  return format === 'mp3' ? 'audio/mpeg' : `audio/${format}`
}

function contentTypeFromUrl(url: string): string {
  const pathname = new URL(url).pathname.toLowerCase()
  if (pathname.endsWith('.wav')) return 'audio/wav'
  if (pathname.endsWith('.ogg')) return 'audio/ogg'
  return 'audio/mpeg'
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
