/**
 * Twitter / X connector — declarative REST surface plus an OAuth-client
 * factory.
 *
 * Two exports, same manifest:
 *   - `twitterConnector` — const instance for catalog/back-compat consumers
 *     that resolve OAuth client config out-of-band.
 *   - `twitter(opts)` — factory for hub substrate registration
 *     (`HUB_FACTORY_ADAPTERS` accepts `(opts: {clientId, clientSecret}) =>
 *     ConnectorAdapter`). Closes over the OAuth client pair and adds
 *     `exchangeOAuth` / `refreshToken` on top of the declarative base.
 *
 * `kind: 'twitter'` is the hub providerId — it must match the platform
 * callback `?provider=twitter` exactly.
 *
 * PKCE is deliberately NOT implemented here: the platform broker generates
 * the S256 challenge pair generically and hands the verifier into
 * `exchangeOAuth(input.codeVerifier)` — the adapter only relays it to the
 * token endpoint.
 */

import { type Capability, type ConnectorAdapter, type ConnectorCredentials } from '../types.js'
import {
  createOAuthBasicAuthorizationHeader,
  oauthClientCredentialRedactionValues,
  redactOAuthSensitiveText,
} from '../oauth.js'
import { IntegrationRuntimeError } from '../../errors.js'
import {
  declarativeRestConnector,
  executeRestRequest,
  mutationResultFromTransport,
  type RestConnectorSpec,
  type RestRequestSpec,
} from './declarative-rest.js'
import { uploadXMedia, xMediaStatus, type XMediaCategory, type XMediaUploadResult } from './twitter-media.js'

const AUTH_URL = 'https://twitter.com/i/oauth2/authorize'
const TOKEN_URL = 'https://api.twitter.com/2/oauth2/token'
// Read capabilities widen the grant: `follows.read` gates
// GET /users/{id}/following and `like.read` gates GET /tweets/{id}/liking_users.
// X's OAuth2 scope is the singular `like.read` (matching the existing
// `like.write`) — NOT the plural `likes.read` the issue text used.
const SCOPES = [
  'tweet.read',
  'tweet.write',
  'media.write',
  'users.read',
  'follows.read',
  'like.write',
  'like.read',
  'offline.access',
]

const TWITTER_SPEC: RestConnectorSpec = {
  kind: 'twitter',
  displayName: 'Twitter',
  description: 'Read and verify Twitter/X engagement (follows, tweets, likes, retweets, mentions) and post or reply to tweets.',
  auth: {
    kind: 'one_of',
    preferred: 'oauth2',
    options: [
      {
        kind: 'oauth2',
        authorizationUrl: AUTH_URL,
        tokenUrl: TOKEN_URL,
        scopes: SCOPES,
        clientIdEnv: 'TWITTER_OAUTH_CLIENT_ID',
        clientSecretEnv: 'TWITTER_OAUTH_CLIENT_SECRET',
        tokenClientAuthMethod: 'client_secret_basic',
      },
      {
        kind: 'api-key',
        hint: 'Twitter/X OAuth 2.0 bearer token or app/user access token.',
      },
    ],
  },
  category: 'comms',
  defaultConsistencyModel: 'authoritative',
  baseUrl: 'https://api.twitter.com/2',
  // `/users/me` is the cheapest read that proves the grant: it needs only
  // users.read, carries no required query param, and works on the free tier
  // (unlike `/tweets/search/recent`, which 400s without a `query`).
  test: { method: 'GET', path: '/users/me' },
  capabilities: [
    {
      name: 'tweets.create',
      class: 'mutation',
      description:
        'Post a new tweet, optionally with up to 4 images or 1 video or GIF. Pass media as [{url, sha256}] to have the files ' +
        'uploaded only after the post is approved (the approval shows each file and its hash), or media_ids from media.upload.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          media: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            items: {
              type: 'object',
              properties: {
                url: { type: 'string', description: 'Public https URL of the file; the server must send Content-Length.' },
                sha256: { type: 'string', pattern: '^[0-9a-fA-F]{64}$', description: 'SHA-256 (hex) of the file; a mismatch posts nothing.' },
              },
              required: ['url', 'sha256'],
              additionalProperties: false,
            },
            description: 'Files uploaded when the post executes, so the approval holds references, never bytes.',
          },
          media_ids: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            items: { type: 'string', pattern: '^[0-9]{1,19}$' },
            description: 'Media ids returned by media.upload.',
          },
        },
        required: ['text'],
      },
      request: { method: 'POST', path: '/tweets', body: { text: '{text}' } },
      cas: 'native-idempotency',
    },
    {
      name: 'tweets.reply',
      class: 'mutation',
      description: 'Reply to an existing tweet.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' }, replyTo: { type: 'string' } },
        required: ['text', 'replyTo'],
      },
      request: { method: 'POST', path: '/tweets', body: { text: '{text}', reply: { in_reply_to_tweet_id: '{replyTo}' } } },
      cas: 'native-idempotency',
    },
    {
      name: 'tweets.delete',
      class: 'mutation',
      description: 'Delete a tweet authored by the authenticated user.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Tweet id to delete.' } },
        required: ['id'],
      },
      request: { method: 'DELETE', path: '/tweets/{id}' },
      cas: 'native-idempotency',
      externalEffect: true,
    },
    {
      name: 'tweets.like',
      class: 'mutation',
      description: 'Like a tweet on behalf of the authenticated user.',
      parameters: {
        type: 'object',
        properties: {
          user_id: { type: 'string', description: 'Authenticated user id performing the like.' },
          tweet_id: { type: 'string', description: 'Tweet id to like.' },
        },
        required: ['user_id', 'tweet_id'],
      },
      request: {
        method: 'POST',
        path: '/users/{user_id}/likes',
        body: { tweet_id: '{tweet_id}' },
      },
      cas: 'native-idempotency',
      externalEffect: true,
    },
    {
      name: 'tweets.retweet',
      class: 'mutation',
      description: 'Retweet a tweet on behalf of the authenticated user.',
      parameters: {
        type: 'object',
        properties: {
          user_id: { type: 'string', description: 'Authenticated user id performing the retweet.' },
          tweet_id: { type: 'string', description: 'Tweet id to retweet.' },
        },
        required: ['user_id', 'tweet_id'],
      },
      request: {
        method: 'POST',
        path: '/users/{user_id}/retweets',
        body: { tweet_id: '{tweet_id}' },
      },
      cas: 'native-idempotency',
      externalEffect: true,
    },
    {
      name: 'dms.send',
      class: 'mutation',
      description: 'Send a direct message to a participant.',
      parameters: {
        type: 'object',
        properties: {
          participant_id: { type: 'string', description: 'Recipient user id.' },
          text: { type: 'string', description: 'Message text body.' },
        },
        required: ['participant_id', 'text'],
      },
      request: {
        method: 'POST',
        path: '/dm_conversations/with/{participant_id}/messages',
        body: { text: '{text}' },
      },
      cas: 'native-idempotency',
      externalEffect: true,
    },

    // Read capabilities (official X API v2) — power quest verification in
    // blueprint-agent. `users.me` is the anchor: it resolves the connected
    // user id every other read needs. Optional `max_results` / `pagination_token`
    // are dropped from the query when the caller omits them, so the declarative
    // engine renders the bare endpoint by default. `following`, `liking_users`,
    // and `retweeted_by` are gated behind a PAID X API tier at runtime — the
    // capability is always present; availability is the registered app's tier.
    {
      name: 'users.me',
      class: 'read',
      description:
        'Resolve the connected account (id, name, username) — anchors every other read. Pass user_fields (e.g. "public_metrics,created_at") to also fetch follower count and account age for anti-bot gating.',
      parameters: {
        type: 'object',
        properties: {
          user_fields: {
            type: 'string',
            description: 'Optional X `user.fields` selector, e.g. "public_metrics,created_at".',
          },
        },
      },
      request: { method: 'GET', path: '/users/me', query: { 'user.fields': '{user_fields}' } },
    },
    {
      name: 'users.following',
      class: 'read',
      description:
        'List the accounts a user follows, for verifying follows and followed_by. Cursor with pagination_token. Gated behind a paid X API tier.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'User id whose following list to read (from users.me).' },
          max_results: { type: 'integer', description: 'Page size (1–1000).' },
          pagination_token: { type: 'string', description: 'Cursor from a prior page (meta.next_token).' },
        },
        required: ['id'],
      },
      request: {
        method: 'GET',
        path: '/users/{id}/following',
        query: { max_results: '{max_results}', pagination_token: '{pagination_token}' },
      },
    },
    {
      name: 'users.by.username',
      class: 'read',
      description:
        'Resolve a handle to its numeric user id (and name) — for followed_by (resolve target → list users.following) and mentioned-with-target (resolve target → filter users.mentions by author_id). Returns { id, name, username }.',
      parameters: {
        type: 'object',
        properties: {
          username: {
            type: 'string',
            description: 'Twitter/X handle WITHOUT a leading @; resolves to a numeric user id.',
          },
        },
        required: ['username'],
      },
      request: { method: 'GET', path: '/users/by/username/{username}' },
    },
    {
      name: 'users.tweets',
      class: 'read',
      description:
        'List recent tweets authored by a user, for verifying tweeted. Hashtag filtering is applied by the caller. Cursor with pagination_token.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Author user id (from users.me).' },
          max_results: { type: 'integer', description: 'Page size (5–100).' },
          pagination_token: { type: 'string', description: 'Cursor from a prior page (meta.next_token).' },
        },
        required: ['id'],
      },
      request: {
        method: 'GET',
        path: '/users/{id}/tweets',
        query: { max_results: '{max_results}', 'tweet.fields': 'text,created_at', pagination_token: '{pagination_token}' },
      },
    },
    {
      name: 'tweets.retweetedBy',
      class: 'read',
      description:
        'List the accounts that retweeted a tweet, for verifying retweeted. Cursor with pagination_token. Gated behind a paid X API tier.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Tweet id to inspect.' },
          max_results: { type: 'integer', description: 'Page size (1–100).' },
          pagination_token: { type: 'string', description: 'Cursor from a prior page (meta.next_token).' },
        },
        required: ['id'],
      },
      request: {
        method: 'GET',
        path: '/tweets/{id}/retweeted_by',
        query: { max_results: '{max_results}', pagination_token: '{pagination_token}' },
      },
    },
    {
      name: 'tweets.likingUsers',
      class: 'read',
      description:
        'List the accounts that liked a tweet, for verifying liked. Requires the like.read scope and a paid X API tier.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Tweet id to inspect.' },
          max_results: { type: 'integer', description: 'Page size (1–100).' },
          pagination_token: { type: 'string', description: 'Cursor from a prior page (meta.next_token).' },
        },
        required: ['id'],
      },
      request: {
        method: 'GET',
        path: '/tweets/{id}/liking_users',
        query: { max_results: '{max_results}', pagination_token: '{pagination_token}' },
      },
    },
    {
      name: 'users.mentions',
      class: 'read',
      description:
        'List tweets that mention a user, for verifying mentioned. Author filtering is applied by the caller. Cursor with pagination_token.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Mentioned user id (from users.me).' },
          max_results: { type: 'integer', description: 'Page size (5–100).' },
          pagination_token: { type: 'string', description: 'Cursor from a prior page (meta.next_token).' },
        },
        required: ['id'],
      },
      request: {
        method: 'GET',
        path: '/users/{id}/mentions',
        query: { max_results: '{max_results}', 'tweet.fields': 'author_id,text', pagination_token: '{pagination_token}' },
      },
    },
  ],
}

/** Media uploads are a multipart conversation the declarative runtime cannot send; see twitter-media.ts. */
const MEDIA_CAPABILITIES: Capability[] = [
  {
    name: 'media.upload',
    class: 'mutation',
    // Each call creates a new X media object; there is nothing to compare-and-swap.
    cas: 'none',
    consistencyModel: 'advisory',
    // Uploaded media stays private to the account until a post attaches it;
    // tweets.create is the step that publishes, and it carries the approval.
    externalEffect: false,
    description:
      'Upload an image (JPEG, PNG, WebP up to 5 MB), GIF (up to 15 MB) or video (MP4 or MOV up to 512 MB) to X from a public https URL. ' +
      'Returns { mediaId, state }; pass mediaId to tweets.create media_ids. A video whose state is "pending" or "in_progress" ' +
      'must be polled with media.status until "succeeded". Pass sha256 to pin the exact bytes.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public https URL of the file. The server must send Content-Length.' },
        sha256: { type: 'string', pattern: '^[0-9a-fA-F]{64}$', description: 'Optional SHA-256 (hex) the downloaded bytes must match.' },
        media_category: {
          type: 'string',
          enum: ['tweet_image', 'tweet_gif', 'tweet_video'],
          description: 'Optional; inferred from the file type when omitted.',
        },
      },
      required: ['url'],
      additionalProperties: false,
    },
    inputPreview: { include: ['url', 'sha256', 'media_category'] },
  },
  {
    name: 'media.status',
    class: 'read',
    consistencyModel: 'authoritative',
    description: 'Read the processing state of an uploaded video: pending, in_progress, succeeded or failed. Post only after succeeded.',
    parameters: {
      type: 'object',
      properties: { media_id: { type: 'string', pattern: '^[0-9]{1,19}$', description: 'mediaId from media.upload.' } },
      required: ['media_id'],
      additionalProperties: false,
    },
  },
]

/** Sent instead of the spec's text-only body when media_ids are present, so a text post never carries an empty media object. */
const TWEET_WITH_MEDIA: RestRequestSpec = {
  method: 'POST',
  path: '/tweets',
  body: { text: '{text}', media: { media_ids: '{media_ids}' } },
}

/** A post that uploads its own video waits this long for X to finish processing it before giving up. */
const POST_PROCESSING_WAIT_MS = 240_000

function invalidTweet(message: string): never {
  throw new IntegrationRuntimeError({ code: 'input_invalid', message: `twitter tweets.create ${message}` })
}

function withMedia(base: ConnectorAdapter): ConnectorAdapter {
  return {
    ...base,
    manifest: { ...base.manifest, capabilities: [...base.manifest.capabilities, ...MEDIA_CAPABILITIES] },
    async executeRead(inv) {
      if (inv.capabilityName !== 'media.status') return base.executeRead!(inv)
      const status = await xMediaStatus(String(inv.args.media_id ?? ''), inv.source.credentials, { sourceId: inv.source.id })
      return { data: status, fetchedAt: Date.now() }
    },
    async executeMutation(inv) {
      if (inv.capabilityName === 'media.upload') {
        const uploaded = await uploadXMedia({
          url: inv.args.url as string,
          sha256: inv.args.sha256 as string | undefined,
          mediaCategory: inv.args.media_category as XMediaCategory | undefined,
        }, inv.source.credentials, { sourceId: inv.source.id })
        return { status: 'committed', data: uploaded, committedAt: Date.now(), idempotentReplay: false }
      }
      if (inv.capabilityName === 'tweets.create' && (inv.args.media !== undefined || inv.args.media_ids !== undefined)) {
        if (typeof inv.args.text !== 'string') invalidTweet('missing required argument: text')
        if (inv.args.media !== undefined && inv.args.media_ids !== undefined) invalidTweet('pass media or media_ids, not both')
        let ids: unknown = inv.args.media_ids
        const uploaded: XMediaUploadResult[] = []
        if (inv.args.media !== undefined) {
          const files = inv.args.media
          if (!Array.isArray(files) || files.length < 1 || files.length > 4 ||
              !files.every((file) => file && typeof file === 'object' && typeof file.url === 'string' && typeof file.sha256 === 'string')) {
            invalidTweet('media must hold 1-4 {url, sha256} entries')
          }
          for (const file of files as Array<{ url: string; sha256: string }>) {
            const media = await uploadXMedia({ url: file.url, sha256: file.sha256 }, inv.source.credentials,
              { sourceId: inv.source.id, processingWaitMs: POST_PROCESSING_WAIT_MS })
            if (media.state !== 'succeeded') {
              throw new IntegrationRuntimeError({
                code: 'provider_unavailable',
                message: `X is still processing ${file.url} (media ${media.mediaId}); nothing was posted. Run the approved post again shortly.`,
              })
            }
            uploaded.push(media)
          }
          ids = uploaded.map((media) => media.mediaId)
        }
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > 4 ||
            !ids.every((id) => typeof id === 'string' && /^[0-9]{1,19}$/.test(id))) {
          invalidTweet('media_ids must hold 1-4 numeric media ids from media.upload')
        }
        const response = await executeRestRequest(TWITTER_SPEC, TWEET_WITH_MEDIA, { ...inv, args: { text: inv.args.text, media_ids: ids } },
          ['text', 'media_ids'])
        const result = mutationResultFromTransport(TWITTER_SPEC.displayName, response)
        if (result.status !== 'committed' || uploaded.length === 0) return result
        return { ...result, data: { ...(result.data as Record<string, unknown>), media: uploaded } }
      }
      return base.executeMutation!(inv)
    },
  }
}

export const twitterConnector = withMedia(declarativeRestConnector(TWITTER_SPEC))

/** OAuth client config the factory closes over. Caller resolves these
 *  at construction time (env, DB, secret manager — package doesn't care). */
export interface TwitterOptions {
  clientId: string
  clientSecret: string
}

export function twitter(opts: TwitterOptions): ConnectorAdapter {
  const { clientId, clientSecret } = opts
  return {
    ...twitterConnector,

    async exchangeOAuth(input) {
      if (!clientId || !clientSecret) {
        throw new Error('Twitter OAuth client not configured (TWITTER_OAUTH_CLIENT_ID / _SECRET)')
      }
      if (!input.codeVerifier) {
        throw new Error('twitter.exchangeOAuth: missing PKCE code verifier')
      }
      const tokens = await twitterTokenRequest(clientId, clientSecret, {
        grant_type: 'authorization_code',
        code: input.code,
        redirect_uri: input.redirectUri,
        code_verifier: input.codeVerifier,
        client_id: clientId,
      })
      return {
        credentials: {
          kind: 'oauth2',
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresAt: tokens.expiresIn ? Date.now() + tokens.expiresIn * 1000 : undefined,
        },
        scopes: tokens.scope?.split(/\s+/) ?? SCOPES,
        metadata: {},
      }
    },

    async refreshToken(creds: ConnectorCredentials) {
      if (creds.kind !== 'oauth2' || !creds.refreshToken) {
        throw new Error('twitter.refreshToken: missing refresh token (was offline.access granted?)')
      }
      const refreshed = await twitterTokenRequest(clientId, clientSecret, {
        grant_type: 'refresh_token',
        refresh_token: creds.refreshToken,
        client_id: clientId,
      })
      return {
        kind: 'oauth2',
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken ?? creds.refreshToken,
        expiresAt: refreshed.expiresIn ? Date.now() + refreshed.expiresIn * 1000 : undefined,
      }
    },
  }
}

interface TwitterTokens {
  accessToken: string
  refreshToken?: string
  expiresIn?: number
  scope?: string
}

/** X authenticates confidential clients on the token endpoint with RFC 6749
 *  Basic credentials. It also requires client_id in both grant bodies. */
async function twitterTokenRequest(
  clientId: string,
  clientSecret: string,
  params: Record<string, string>,
): Promise<TwitterTokens> {
  const authorization = createOAuthBasicAuthorizationHeader(
    clientId,
    clientSecret,
  )
  const requestSecrets = [
    params.code,
    params.code_verifier,
    params.refresh_token,
  ].filter((value): value is string => typeof value === 'string' && value.length > 0)
  const redactionValues = [
    ...requestSecrets,
    ...oauthClientCredentialRedactionValues(
      clientId,
      clientSecret,
      authorization,
    ),
  ]
  let res: Response
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: {
        authorization,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (cause) {
    const detail = redactOAuthSensitiveText(
      (cause as Error)?.message ?? 'unknown',
      redactionValues,
    )
    throw new Error(
      `twitter ${params.grant_type} token transport error: ${detail}`,
    )
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    const statusText = redactOAuthSensitiveText(res.statusText, redactionValues)
    const detail = redactOAuthSensitiveText(text, redactionValues).slice(0, 200)
    throw new Error(
      `twitter ${params.grant_type} token request failed: ${res.status} ${statusText} — ${detail}`,
    )
  }
  let json: {
    access_token: string
    refresh_token?: string
    expires_in?: number
    scope?: string
  }
  try {
    json = await res.json() as typeof json
  } catch {
    throw new Error(`twitter ${params.grant_type} token request returned invalid JSON`)
  }
  if (!json.access_token) {
    throw new Error(`twitter ${params.grant_type} token request returned no access_token`)
  }
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    expiresIn: json.expires_in,
    scope: json.scope,
  }
}
