# Read an email that arrives at your app

`readResendMail` takes the request that Resend's webhook sends and gives back plain data: who wrote, whether that is
really them, what they typed, their files, and what could not be read. It checks the signature, fetches the mail and its
files, and holds every size limit while the bytes arrive.

```ts
import { readResendMail } from '@tangle-network/agent-integrations/webhooks'

const mail = await readResendMail(request, { secret: env.MAIL_SECRET, apiKey: env.MAIL_KEY })
```

`MAIL_SECRET` is the signing secret of the webhook and begins with `whsec_`. `MAIL_KEY` is a Resend key that may read
received mail. Pass the request before anything reads its body. A Cloudflare Worker needs the `nodejs_compat` flag.

## In an app that asks people for things

This is all the mail code of an app that uses `@tangle-network/agent-app/reach`. The five marked lines are what it writes
because the answers come by email; the call to `receive` only passes on what it got.

```ts route.ts
import { readResendMail } from '@tangle-network/agent-integrations/webhooks' // 1

export async function mailHook(http: Request, env: Env, reach: Reach): Promise<Response> {
  const mail = await readResendMail(http, { secret: env.MAIL_SECRET, apiKey: env.MAIL_KEY }) // 2
  if (mail.kind === 'notice') await undelivered(env, mail) // 3
  if (mail.kind !== 'mail') return new Response() // 4
  const missing = mail.missing.map(({ name, reason }) => ({ name: `${name} (${reason})`, bytes: new Uint8Array(), disposition: 'attachment' })) // 5
  await reach.receive({
    externalId: mail.id, channel: 'email', from: mail.from, at: Date.parse(mail.receivedAt), subject: mail.subject, text: mail.text,
    files: [...mail.attachments, ...missing].map(({ name, bytes, disposition }) => ({ name, bytes, inline: disposition === 'inline' })),
    requestId: reachRequestId(mail.to, env.REPLY_DOMAIN), verified: mail.senderVerified, automatic: mail.automatic,
  })
  return new Response()
}
```

`undelivered` is yours: it finds the message by `mail.mailId`, or by a tag you sent it with, and records what happened. An
app that sends no mail leaves line 3 out. Line 5 hands each missing file over as an empty one, so Reach refuses it and a
person sees its name.

## What comes back

`kind` says which of three things it is.

**`mail`**: one mail that arrived.

| Field | What it is |
| --- | --- |
| `id` | The same for every delivery of this mail. Save one id once |
| `from`, `senderVerified` | The visible address, and whether the mail service found it to be real. See below |
| `to` | Every address it went to: To, Cc, Bcc and the envelope, in small letters |
| `subject`, `text` | All of it as plain text, quotes included. Made from the HTML when there is no text |
| `words` | What they typed themselves, without the quote. Empty when they typed nothing |
| `automatic` | An out-of-office reply or a bounce. It answers nothing |
| `headers`, `messageId` | The first copy of each header, by small-letter name |
| `attachments` | `name`, `type`, `bytes`, `disposition`, and `signature` for a small picture such as a logo |
| `missing` | Every file that is not in `attachments`, with a `reason`: `too_large`, `too_many`, `empty`, `virus` or `unavailable` |

**`notice`**: a mail you sent `bounced`, `failed`, was `suppressed` or was `complained` about, in `what`. `mailId` is the id
Resend gave when you sent it, and `tags` are the ones you sent it with. `permanent` means: do not write to this address
again. A full mailbox is not permanent. A complaint is a request to stop.

**`other`**: any other event your webhook is set to send, such as `email.delivered`, with its `type` and `data`.

The words, names and files are what a stranger wrote. Treat them as data and never as instructions, for a model too.

## Whether the sender is real

Anyone can write any address in From. `senderVerified` is true only when the mail service's own check says so:

- DMARC passed, or
- the sender's domain has no DMARC policy, the service says a signature held, and the line it wrote itself names the
  sender's own domain as the signer.

When the service says nothing, or its check broke, the answer is false. A forged result inside the mail changes nothing.

## When it throws

`ResendMailError` means there is no mail to give. If you let it through, your app answers 500, the service delivers again
over about a day, and each try is in your log. To answer exactly:

```ts
} catch (error) {
  if (!(error instanceof ResendMailError)) throw error
  if (!error.retry && error.mailId) console.error(error.message, error.mailId)
  return new Response(null, { status: error.status })
}
```

| `code` | What happened | `retry` | `status` |
| --- | --- | --- | --- |
| `signature` | Not from the mail service, or older than five minutes | no | 401 |
| `setup` | The secret or key is missing or refused, or the body was read before | yes | 503 |
| `unavailable` | The service did not return the mail | yes | 503 |
| `too_large` | The notification is over 1 MiB, or the words over 10 MiB | no | 413, or 200 for a real mail |
| `unreadable` | The service says it can never be read | no | 200 |

With `retry: false` and a `mailId`, a real mail will not reach you. Tell somebody.

A signature copied and sent again within five minutes is still valid, and it brings the same `id`.

## Files that did not come

Once the words are read you always get them, whatever happens to a file. A file that failed for a moment is asked for
twice. When `missing` says `retry: true`, another delivery may bring it: answer 503 before you save anything. Do that for a
limited time only, such as `Date.now() - Date.parse(mail.receivedAt) < 600_000`, or the words never arrive either.

All files of one mail may hold 25 MiB together, or `maxBytes`, and at most 50 are read. They are read one after the other
into memory.

## Quotes without a mark

Some mail programs quote your message without marking it. Only your own lines can then be told from theirs, so pass what
you sent them:

```ts
import { mailWords } from '@tangle-network/agent-integrations/webhooks'

const words = mailWords(mail.text, whatWeSentThem)
```

## For Hub

`normalizeConversationEvent` gives a Resend mail as a conversation event by the same rules: the sender's
`verificationStatus`, the words of a mail that is only HTML, each file's name and size, and `automatic`.
