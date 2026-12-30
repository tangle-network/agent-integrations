import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { normalizeResendConversation } from '../src/conversation-events/resend.js'
import { htmlToText, isAutomaticMail, mailWords } from '../src/webhooks/mail-text.js'
import { verifyResendWebhook } from '../src/webhooks/messaging.js'
import { readResendMail, ResendMailError, type MailNotice, type ReceivedMail } from '../src/webhooks/resend-mail.js'

type Json = Record<string, any>
const load = (name: string): Json => JSON.parse(readFileSync(new URL(`./fixtures/resend/${name}.json`, import.meta.url), 'utf8'))
const key = Buffer.alloc(32, 7)
const secret = `whsec_${key.toString('base64')}`
const png = (width: number, height: number, size = 24) => {
  const bytes = Buffer.alloc(size)
  bytes.writeUInt32BE(0x89504e47, 0)
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

/** What the mail service sends, signed over its exact bytes. */
function signed(event: unknown, { at = Date.now(), id = 'msg_1', by = key as Buffer, headers = {} as Record<string, string>, body = JSON.stringify(event), send = body as BodyInit } = {}): Request {
  const time = String(Math.floor(at / 1000))
  const signature = createHmac('sha256', by).update(`${id}.${time}.${body}`).digest('base64')
  return new Request('https://app.example/hooks/mail', {
    method: 'POST', body: send, duplex: 'half',
    headers: { 'svix-id': id, 'svix-timestamp': time, 'svix-signature': `v1,${signature}`, ...headers },
  } as RequestInit)
}

/** The service's own API: one mail, its list of files and their bytes. A function may stand for any answer. */
function service(mail: Json, answers: Record<string, () => Response | Promise<Response>> = {}) {
  const seen: { path: string; key: string | null }[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    seen.push({ path: url.pathname + url.search, key: new Headers(init?.headers).get('authorization') })
    const name = url.pathname.split('/').at(-1)!
    if (answers[name]) return answers[name]()
    if (url.hostname === 'cdn.example') return new Response(name === 'file-2' ? png(120, 40) : 'pdf bytes')
    if (name === 'attachments') {
      return Response.json({ object: 'list', has_more: false, data: (mail.attachments as Json[]).map(file => ({ ...file, download_url: `https://cdn.example/${file.id}` })) })
    }
    return Response.json(mail)
  }) as typeof fetch
  return { seen, fetchImpl }
}
const read = async (mail: Json, answers?: Parameters<typeof service>[1], options: { maxBytes?: number } = {}) => {
  const got = await readResendMail(signed(load('received')), { secret, apiKey: 're_test', fetchImpl: service(mail, answers).fetchImpl, ...options })
  if (got.kind !== 'mail') throw new Error(`Expected a mail, not ${got.kind}`)
  return got
}
const refusal = async (promise: Promise<unknown>): Promise<ResendMailError> => {
  const error = await promise.then(() => null, (reason: unknown) => reason)
  expect(error).toBeInstanceOf(ResendMailError)
  return error as ResendMailError
}
/** Bytes that never end. `sent` is how many chunks of 64 KiB were taken from it. */
function endless() {
  const state = { sent: 0, stopped: false }
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { state.sent++; controller.enqueue(new Uint8Array(65_536).fill(32)) },
    cancel() { state.stopped = true },
  })
  return { state, body }
}

describe('readResendMail', () => {
  it('turns a signed notification into the mail, its files and every recipient', async () => {
    const { seen, fetchImpl } = service(load('reply'))
    const mail = await readResendMail(signed(load('received')), { secret, apiKey: 're_test', fetchImpl }) as ReceivedMail
    expect(mail).toMatchObject({
      kind: 'mail', id: '56761188-7520-42d8-8898-ff6fc54ce618', from: 'dana@client.example', subject: 'Re: Your 2025 return',
      receivedAt: '2026-12-22T20:30:00.000Z', messageId: '<reply-1@client.example>', senderVerified: true, automatic: false, missing: [],
      words: 'Here it is, every page.',
      to: ['office@books.example', 'r-1@in.books.example', 'line@in.books.example'],
    })
    expect(mail.text).toBe("Here it is, every page.\n\nOn Mon, Dec 21, 2026 at 9:00 AM Books <r-1@in.books.example> wrote:\n> Please send last year's return.")
    expect(mail.attachments.map(({ name, type, disposition, signature }) => ({ name, type, disposition, signature }))).toEqual([
      { name: 'return.pdf', type: 'application/pdf', disposition: 'attachment', signature: false },
      { name: 'logo.png', type: 'image/png', disposition: 'inline', signature: true },
    ])
    expect(Buffer.from(mail.attachments[0]!.bytes).toString()).toBe('pdf bytes')
    // The key goes to the service and never to the host of a file.
    expect(seen.map(call => call.key)).toEqual(['Bearer re_test', 'Bearer re_test', null, null])
  })

  it('gives the first copy of a repeated header, under a small-letter name', async () => {
    const mail = load('reply')
    mail.headers = { 'X-Note': '["first","second"]', 'X-List': ['top', 'below'], Subject: '[Ticket] hello', 'X-Odd': 7 }
    expect((await read(mail)).headers).toEqual({ 'x-note': 'first', 'x-list': 'top', subject: '[Ticket] hello' })
  })

  it('gives a second delivery of the same mail the same id', async () => {
    const options = { secret, apiKey: 're_test', fetchImpl: service(load('reply')).fetchImpl }
    const first = await readResendMail(signed(load('received'), { id: 'msg_1' }), options)
    const again = await readResendMail(signed(load('received'), { id: 'msg_2' }), options)
    expect(again.id).toBe(first.id)
  })
})

describe('the signature', () => {
  it.each([
    ['another key', () => signed(load('received'), { by: Buffer.alloc(32, 8) })],
    ['a changed body', () => signed(load('received'), { send: JSON.stringify({ ...load('received'), type: 'email.bounced' }) })],
    ['a delivery replayed after ten minutes', () => signed(load('received'), { at: Date.now() - 600_000 })],
    ['a delivery from the future', () => signed(load('received'), { at: Date.now() + 600_000 })],
    ['no signature', () => new Request('https://app.example/hooks/mail', { method: 'POST', body: JSON.stringify(load('received')) })],
    ['a signature of other letters', () => signed(load('received'), { headers: { 'svix-signature': `v1,${'é'.repeat(44)}` } })],
  ])('refuses %s and reads nothing', async (_name, request) => {
    const { seen, fetchImpl } = service(load('reply'))
    expect(await refusal(readResendMail(request(), { secret, apiKey: 're_test', fetchImpl }))).toMatchObject({ code: 'signature', status: 401, retry: false })
    expect(seen).toEqual([])
  })

  it('accepts the good one of several, which is how a secret is changed', async () => {
    const request = signed(load('received'))
    request.headers.set('svix-signature', `v1,${'x'.repeat(44)} ${request.headers.get('svix-signature')}`)
    expect((await readResendMail(request, { secret, apiKey: 're_test', fetchImpl: service(load('reply')).fetchImpl })).kind).toBe('mail')
  })

  it('says what is not set up instead of calling every mail forged', async () => {
    for (const options of [{ secret: '', apiKey: 're_test' }, { secret, apiKey: '' }, { secret: 'not-the-secret', apiKey: 're_test' }]) {
      expect(await refusal(readResendMail(signed(load('received')), options))).toMatchObject({ code: 'setup', status: 503, retry: true })
    }
    const read = signed(load('received'))
    await read.text()
    expect(await refusal(readResendMail(read, { secret, apiKey: 're_test' }))).toMatchObject({ code: 'setup' })
  })

  it('compares bytes, so letters that take two never throw', () => {
    expect(verifyResendWebhook('{}', { 'svix-id': 'a', 'svix-timestamp': '1800000000', 'svix-signature': `v1,${'é'.repeat(44)}` }, secret, 1_800_000_000)).toBe(false)
  })
})

describe('sizes', () => {
  it('stops an endless notification while it arrives', async () => {
    const { state, body } = endless()
    const error = await refusal(readResendMail(signed(load('received'), { send: body }), { secret, apiKey: 're_test' }))
    expect(error).toMatchObject({ code: 'too_large', status: 413, retry: false })
    expect(state.stopped).toBe(true)
    expect(state.sent).toBeLessThan(24)
  })

  it('stops an endless file while it arrives, and keeps the words and the other file', async () => {
    const { state, body } = endless()
    const mail = await read(load('reply'), { 'file-1': () => new Response(body) }, { maxBytes: 200_000 })
    expect(mail.words).toBe('Here it is, every page.')
    expect(mail.attachments.map(file => file.name)).toEqual(['logo.png'])
    expect(mail.missing).toEqual([{ id: 'file-1', name: 'return.pdf', type: 'application/pdf', reason: 'too_large', retry: false }])
    expect(state.stopped).toBe(true)
    expect(state.sent).toBeLessThan(8)
  })

  it('does not start a file that says it is too large, and holds all files together to the limit', async () => {
    const big = load('reply')
    big.attachments[0].size = 201
    const fetched = vi.fn(() => new Response('x'))
    expect((await read(big, { 'file-1': fetched }, { maxBytes: 200 })).missing).toMatchObject([{ name: 'return.pdf', reason: 'too_large' }])
    expect(fetched).not.toHaveBeenCalled()
    // Nine bytes fit, and then the picture's 24 do not.
    const both = await read(load('reply'), {}, { maxBytes: 30 })
    expect(both.attachments.map(file => file.name)).toEqual(['return.pdf'])
    expect(both.missing).toMatchObject([{ name: 'logo.png', reason: 'too_large' }])
  })

  it('says which mail was too large to read, and that asking again will not help', async () => {
    const error = await refusal(read(load('reply'), { '56761188-7520-42d8-8898-ff6fc54ce618': () => new Response(endless().body) }))
    expect(error).toMatchObject({ code: 'too_large', retry: false, status: 200, mailId: '56761188-7520-42d8-8898-ff6fc54ce618' })
  })
})

describe('files', () => {
  it.each([
    ['answers 500', () => new Response('no', { status: 500 }), 'unavailable', true],
    ['loses the connection', () => { throw new TypeError('fetch failed') }, 'unavailable', true],
    ['is gone', () => new Response('no', { status: 404 }), 'unavailable', false],
    ['is empty', () => new Response(''), 'empty', false],
  ] as const)('names one that %s and keeps the rest', async (_name, answer, reason, retry) => {
    const mail = await read(load('reply'), { 'file-1': answer })
    expect(mail.text).toContain('Here it is')
    expect(mail.attachments.map(file => file.name)).toEqual(['logo.png'])
    expect(mail.missing).toEqual([{ id: 'file-1', name: 'return.pdf', type: 'application/pdf', reason, retry }])
  })

  it('asks a second time for one that failed for a moment', async () => {
    let asked = 0
    const mail = await read(load('reply'), { 'file-1': () => asked++ ? new Response('pdf bytes') : new Response('busy', { status: 503 }) })
    expect(mail.missing).toEqual([])
    expect(mail.attachments).toHaveLength(2)
  })

  it('names every file when their list cannot be read, or leaves one out, or points somewhere unsafe', async () => {
    const down = await read(load('reply'), { attachments: () => new Response('busy', { status: 503 }) })
    expect(down.words).toBe('Here it is, every page.')
    expect(down.missing).toMatchObject([{ name: 'return.pdf', reason: 'unavailable', retry: true }, { name: 'logo.png', reason: 'unavailable', retry: true }])
    const short = await read(load('reply'), { attachments: () => Response.json({ data: [{ ...load('reply').attachments[1], download_url: 'http://cdn.example/file-2' }] }) })
    expect(short.attachments).toEqual([])
    expect(short.missing.map(file => file.name)).toEqual(['return.pdf', 'logo.png'])
  })

  it('does not hand over a file from a mail with a virus, and is not fooled by a second verdict', async () => {
    const mail = load('reply')
    mail.headers['X-SES-Virus-Verdict'] = '["FAIL","PASS"]'
    const got = await read(mail)
    expect(got.attachments).toEqual([])
    expect(got.missing.map(file => file.reason)).toEqual(['virus', 'virus'])
  })

  it('names what comes after fifty files', async () => {
    const mail = load('reply')
    mail.attachments = Array.from({ length: 52 }, (_, at) => ({ ...mail.attachments[0], id: `n-${at}`, filename: `${at}.pdf` }))
    const got = await read(mail)
    expect(got.attachments).toHaveLength(50)
    expect(got.missing).toMatchObject([{ name: '50.pdf', reason: 'too_many' }, { name: '51.pdf', reason: 'too_many' }])
  })

  it('makes a file name plain', async () => {
    const mail = load('reply')
    mail.attachments[0].filename = '../../etc/\u202efdp.exe\n'
    mail.attachments[1].filename = null
    expect((await read(mail)).attachments.map(file => file.name)).toEqual(['.._.._etc_fdp.exe', 'attachment'])
  })

  it('tells a signature picture from a photo, and never calls the only thing they sent one', async () => {
    const picture = async (bytes: Buffer, change: Json = {}, text = 'See the photo.') => {
      const mail = load('reply')
      mail.text = text
      mail.html = null
      mail.attachments = [{ ...mail.attachments[1], ...change }]
      return (await read(mail, { 'file-2': () => new Response(new Uint8Array(bytes)) })).attachments[0]!.signature
    }
    expect(await picture(png(600, 90))).toBe(true)
    expect(await picture(png(200, 200))).toBe(true)
    expect(await picture(png(1200, 900))).toBe(false)
    expect(await picture(png(600, 90, 200_000))).toBe(false)
    expect(await picture(png(200, 200), { content_disposition: 'attachment', filename: 'image001.png' })).toBe(true)
    expect(await picture(png(200, 200), { content_disposition: 'attachment', filename: 'wall.png' })).toBe(false)
    expect(await picture(png(200, 200), {}, '')).toBe(false)
    expect(await picture(png(200, 200), {}, '[cid:logo]\n\nSent from my iPhone')).toBe(false)
  })
})

describe('whether the sender is real', () => {
  const line = (signer: string, { from = 'client.example', envelope = 'bounce@send.client.example' } = {}) =>
    `amazonses.com; spf=pass (spfCheck: domain of send.client.example designates 192.0.2.9 as permitted sender) client-ip=192.0.2.9; envelope-from=${envelope}; helo=mail.client.example; dkim=pass header.i=@${signer}; dkim=pass header.i=@amazonses.com; dmarc=none header.from=${from};`
  const noPolicy = { spf: 'pass', dkim: 'pass', dmarc: 'gray' }
  it.each<[string, Json | null, Json, boolean]>([
    ['the service passed DMARC', { spf: 'fail', dkim: 'pass', dmarc: 'pass' }, {}, true],
    ['the service failed DMARC', { spf: 'pass', dkim: 'pass', dmarc: 'fail' }, { 'authentication-results': line('client.example') }, false],
    ['the service said nothing', null, { 'authentication-results': line('client.example') }, false],
    ['the mail claims a pass the service did not give', { spf: 'gray', dkim: 'gray', dmarc: 'gray' }, { 'authentication-results': line('client.example') }, false],
    ['the check broke', { spf: 'pass', dkim: 'pass', dmarc: 'processing_failed' }, { 'authentication-results': line('client.example') }, false],
    ['no policy, signed by the sender', noPolicy, { 'authentication-results': line('client.example') }, true],
    ['no policy, signed by a stranger', noPolicy, { 'authentication-results': line('attacker.example') }, false],
    ['no policy, a name that only ends the same', noPolicy, { 'authentication-results': line('notclient.example') }, false],
    ['no policy, a forged copy below the true one', noPolicy, { 'authentication-results': JSON.stringify([line('attacker.example'), line('client.example')]) }, false],
    ['no policy, a result hidden in the return address', noPolicy, { 'authentication-results': line('attacker.example', { envelope: '"x; helo=y; dkim=pass header.i=@client.example;"@attacker.example' }) }, false],
    ['no policy, a result about another address', noPolicy, { 'authentication-results': line('client.example', { from: 'attacker.example' }) }, false],
    ['no policy, two addresses in From', noPolicy, { from: 'dana@client.example, eve@attacker.example', 'authentication-results': line('client.example') }, false],
    ['no policy, a From made to be slow', noPolicy, { from: 'a'.repeat(400_000), 'authentication-results': line('client.example') }, false],
    ['no policy and no line', noPolicy, {}, false],
  ])('%s', async (_name, authentication, headers, real) => {
    const mail = load('reply')
    Object.assign(mail, { authentication, headers: { from: 'Dana Reyes <dana@client.example>', ...headers } })
    expect((await read(mail)).senderVerified).toBe(real)
  })

  it('takes the address and not the name in front of it', async () => {
    const mail = load('reply')
    mail.from = '"dana@client.example" <Eve@Attacker.example>'
    expect((await read(mail)).from).toBe('eve@attacker.example')
    mail.from = 'dana@client.example, eve@attacker.example'
    expect((await read(mail)).senderVerified).toBe(false)
  })
})

describe('notices about mail we sent', () => {
  const notice = async (event: Json) => await readResendMail(signed(event), { secret, apiKey: 're_test', fetchImpl: () => { throw new Error('A notice needs no reading') } }) as MailNotice
  it.each([
    ['bounced', { permanent: false, code: 'mailbox_full', reason: "The recipient's inbox was full.", messageId: '<ask-1@books.example>', tags: { ask: 'a1-2' } }],
    ['failed', { permanent: false, code: 'reached_daily_quota', reason: 'reached_daily_quota', messageId: null, tags: { ask: 'a1-2' } }],
    ['suppressed', { permanent: true, code: 'on_account_suppression_list', reason: 'The address is on the suppression list.', messageId: null, tags: {} }],
    ['complained', { permanent: true, code: 'complained', messageId: '<ask-1@books.example>', tags: {} }],
  ])('%s is tied to its message', async (what, expected) => {
    expect(await notice(load(what))).toMatchObject({
      kind: 'notice', id: 'msg_1', what, mailId: '8b146471-e88e-4322-86af-016cd36fd216', to: ['dana@client.example'], at: '2026-12-22T20:31:12.126Z', ...expected,
    })
  })

  it('calls only a permanent bounce permanent', async () => {
    const event = load('bounced')
    for (const [type, permanent] of [['Permanent', true], ['Transient', false], ['Temporary', false], ['Undetermined', false], [undefined, false]] as const) {
      event.data.bounce.type = type
      expect((await notice(event)).permanent, String(type)).toBe(permanent)
    }
  })

  it('hands over an event of any other kind instead of dropping it', async () => {
    const event: Json = { ...load('complained'), type: 'email.delivery_delayed' }
    expect(await notice(event)).toEqual({ kind: 'other', id: 'msg_1', type: 'email.delivery_delayed', at: '2026-12-22T20:31:12.126Z', data: event.data })
    // A notice that names no message is still handed over.
    expect(await notice({ type: 'email.bounced', created_at: event.created_at, data: { to: [] } })).toMatchObject({ kind: 'other', type: 'email.bounced' })
  })
})

describe('whether to try again', () => {
  const mailId = '56761188-7520-42d8-8898-ff6fc54ce618'
  it.each([
    ['the service is down', () => new Response('', { status: 503 }), { code: 'unavailable', retry: true, status: 503 }],
    ['the service is busy', () => new Response('', { status: 429 }), { code: 'unavailable', retry: true, status: 503 }],
    ['the connection is lost', () => { throw new TypeError('fetch failed') }, { code: 'unavailable', retry: true, status: 503 }],
    ['the mail is not there yet', () => new Response('', { status: 404 }), { code: 'unavailable', retry: true, status: 503 }],
    ['the key is refused', () => new Response('', { status: 401 }), { code: 'setup', retry: true, status: 503 }],
    ['the answer is another mail', () => Response.json({ ...load('reply'), id: 'other' }), { code: 'unavailable', retry: true, status: 503 }],
    ['the service calls the id wrong', () => new Response('', { status: 422 }), { code: 'unreadable', retry: false, status: 200 }],
  ])('%s', async (_name, answer, expected) => {
    expect(await refusal(read(load('reply'), { [mailId]: answer }))).toMatchObject({ ...expected, mailId })
  })

  it('never repeats the key in an error', async () => {
    const error = await refusal(read(load('reply'), { [mailId]: () => { throw new Error('Bearer re_test refused') } }))
    expect(`${error.message} ${String(error.cause ?? '')}`).not.toContain('re_test')
  })
})

describe('the words', () => {
  it('reads a mail that is only HTML', async () => {
    const mail = await read(load('html-only'))
    expect(mail.text).toBe([
      'I’m sending it Friday & not before. 5 < 6 &lt;b&gt;', '', 'The plans are here (https://files.example/plans?a=1&b=2).', 'Total €40', 'Due mañana',
      'On Mon, Dec 21, 2026 at 9:00 AM Books wrote:', '> Please send it.', '> > Older words.', '', 'Thanks',
    ].join('\n'))
    expect(mail.words).toBe('I’m sending it Friday & not before. 5 < 6 &lt;b&gt;\n\nThe plans are here (https://files.example/plans?a=1&b=2).\nTotal €40\nDue mañana\n\nThanks')
  })

  it('keeps the words of broken HTML', () => {
    expect(htmlToText('one<br>two<style>three')).toBe('one\ntwothree')
    expect(htmlToText('1 < 2 <b>and</b> <i')).toBe('1 < 2 and <i')
    expect(htmlToText('<header>Hi</header><p>there<!-- never closed <p>friend')).toBe('Hi\n\nthere never closed\n\nfriend')
    expect(htmlToText('<p title="2 > 1">Hello</p><p title=\'a>b\' data-x = "c>d">you</p>')).toBe('Hello\n\nyou')
    expect(htmlToText('<a href="https://example.com/?filter=x>y">Approve</a>')).toBe('Approve (https://example.com/?filter=x%3Ey)')
    expect(htmlToText('<p title="never closed>Hello</p><p title="closed">you</p>')).toBe('Hello\n\nyou')
    expect(htmlToText("<p don't>it's</p> <b>fine</b>")).toBe("it's\n\nfine")
    expect(htmlToText('a &#0; &#xD800; &#1114112; &nope; b')).toBe('a \ufffd \ufffd \ufffd &nope; b')
  })

  it('takes no longer for a mail made to be slow', () => {
    const started = performance.now()
    for (const part of ['<', '<!--', '<style>', '<blockquote>', '<a href="', '<a b=">"', '="', '<a =\'', '&', '<p>']) htmlToText(part.repeat(200_000))
    for (const part of ['>\n', '\n', '> a\n\n', 'On 1\n', ' ']) mailWords(part.repeat(200_000))
    mailWords(`${'From: a@client.example\n'.repeat(200_000)}words of their own`)
    expect(performance.now() - started).toBeLessThan(8_000)
  })

  const quote = '\n\nOn Mon, Dec 21, 2026 at 9:00 AM Books <r-1@in.books.example> wrote:\n> Which year is it for?'
  const block = 'From: Books <r-1@in.books.example>\nSent: Monday, December 21, 2026 9:00 AM\nTo: Dana Reyes\nSubject: Your return\n\n'
  const question = 'Which year is it for?\n\nPlease answer by Friday, because the form has to be with the office before it closes.'
  it.each<[string, string, string, string[]?]>([
    ['above a quote', `For 2025.${quote}`, 'For 2025.'],
    ['below a quote', `${quote.trim()}\n\nFor 2025. And one more.`, 'For 2025. And one more.'],
    ['between quotes', 'See below.\n\nOn Mon, Dec 21, 2026 at 9:00 AM Books\n<r-1@in.books.example> wrote:\n\n> 1. Which year?\n\nFor 2025.\n\n> 2. When?\n\nFriday.', 'See below.\n\nFor 2025.\n\nFriday.'],
    ['in Spanish', 'Para 2025.\n\nEl lun, 21 dic 2026 a las 9:00, Books (<r-1@in.books.example>) escribió:\n> ¿Qué año?', 'Para 2025.'],
    ['over an unmarked quote of ours', `For 2025.\n\n________________________________\n${block}${question}`, 'For 2025.', [question]],
    ['inside a marked quote of ours', '> Which year is it for?\n> For 2025.', 'For 2025.', [question]],
    ['with a forward nobody here wrote', `See this.\n\n---------- Forwarded message ---------\n${block}Use form 7.`, `See this.\n\n---------- Forwarded message ---------\n${block}Use form 7.`],
    ['that only look like a quote', 'On Dec 3 the office wrote:\nbring the form', 'On Dec 3 the office wrote:\nbring the form'],
    ['missing', quote.trim(), ''],
  ])('finds words %s', (_name, text, own, sent) => {
    expect(mailWords(text, sent)).toBe(own)
  })

  it('knows a machine by its headers or how its subject begins', async () => {
    expect((await read(load('away'))).automatic).toBe(true)
    const automatic = (headers: Record<string, string>, subject = 'Re: Your return', from = 'dana@client.example') => isAutomaticMail(headers, subject, from)
    for (const headers of [{ 'auto-submitted': 'auto-generated' }, { 'x-autoreply': 'yes' }, { precedence: 'auto_reply' }, { 'return-path': '<>' }, { 'content-type': 'multipart/report; boundary=a' }] as Record<string, string>[]) expect(automatic(headers), JSON.stringify(headers)).toBe(true)
    for (const subject of ['Out of Office', 'Automatic reply: Your return', 'Respuesta automática: Harbor']) expect(automatic({}, subject), subject).toBe(true)
    expect(automatic({}, 'Undeliverable', 'mailer-daemon@client.example')).toBe(true)
    for (const subject of ['Re: Automatic reply: Your return', 'Automatic door closers', 'Out of office space']) expect(automatic({ 'auto-submitted': 'no', precedence: 'list' }, subject), subject).toBe(false)
  })
})

describe('the conversation event of the same mail', () => {
  const event = (received: Json) => {
    const result = normalizeResendConversation({ provider: 'resend', type: 'resend.email.received', payload: { ...load('received'), received } })
    if (!result.ok) throw new Error(result.message)
    return result.event
  }
  it('is read by the same rules', () => {
    expect(event(load('reply'))).toMatchObject({
      sender: { address: 'dana@client.example', verificationStatus: 'verified' },
      attachments: [{ id: 'file-1', name: 'return.pdf', contentType: 'application/pdf', size: 9 }, { id: 'file-2', name: 'logo.png' }],
      occurredAt: Date.parse('2026-12-22T20:30:00Z'), automatic: false,
    })
    expect(event({ ...load('reply'), authentication: null }).sender.verificationStatus).toBe('unverified')
    expect(event(load('html-only'))).toMatchObject({ text: expect.stringContaining('I’m sending it Friday'), historyOnly: false })
    expect(event(load('away')).automatic).toBe(true)
  })
  it('still refuses what is not a hydrated mail', () => {
    for (const received of [{ ...load('reply'), id: 'other' }, { ...load('reply'), from: 'nobody' }, { ...load('reply'), to: [] }, { ...load('reply'), created_at: 'soon' }]) {
      expect(normalizeResendConversation({ provider: 'resend', type: 'resend.email.received', payload: { ...load('received'), received } }).ok).toBe(false)
    }
  })
})
