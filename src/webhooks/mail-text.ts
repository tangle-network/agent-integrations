/** What an email says, from what a mail program made of it. Every rule here is linear, because a stranger writes the input. */

const ENTITIES = new Map(Object.entries({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '', zwnj: '', zwj: '', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  sbquo: '‚', bdquo: '„', laquo: '«', raquo: '»', ndash: '–', mdash: '—', hellip: '…', bull: '•', middot: '·', iexcl: '¡', iquest: '¿', ordf: 'ª', ordm: 'º',
  euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§', copy: '©', reg: '®', trade: '™', deg: '°', plusmn: '±', times: '×', frac12: '½', frac14: '¼', frac34: '¾',
  szlig: 'ß', aelig: 'æ', AElig: 'Æ', oslash: 'ø', Oslash: 'Ø',
}))
const ACCENTS = new Map(Object.entries({ acute: '\u0301', grave: '\u0300', circ: '\u0302', tilde: '\u0303', uml: '\u0308', ring: '\u030a', cedil: '\u0327' }))

/** Each entity once, so `&amp;lt;` stays the text `&lt;`. One nobody knows stays as it is. */
function decode(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,8}\d{0,2}));/gi, (whole, decimal?: string, hex?: string, name?: string) => {
    if (name) {
      const accent = ACCENTS.get(name.slice(1))
      return ENTITIES.get(name) ?? (accent ? (name[0] + accent).normalize('NFC') : whole)
    }
    const code = decimal ? Number(decimal) : parseInt(hex!, 16)
    return code === 0 || code > 0x10ffff || code >= 0xd800 && code <= 0xdfff ? '\ufffd' : String.fromCodePoint(code)
  })
}

const BLOCKS = new Set(['address', 'article', 'blockquote', 'dd', 'div', 'dl', 'dt', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'ol', 'p', 'pre', 'section', 'table', 'tr', 'ul'])
const SPACED = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p'])
const UNSEEN = new Set(['head', 'script', 'style', 'template', 'title'])

/** HTML as plain text: a quote is marked with `>`, and a link that hides its address gets it back. Broken HTML loses its tags and never its words. */
export function htmlToText(html: string): string {
  const lines: string[] = []
  let line: string[] = [], filled = false, gap = false, quote = 0, pre = 0, at = 0
  let link: { href: string; shown: string } | null = null
  const flush = () => {
    const mark = '> '.repeat(Math.min(quote, 20))
    if (gap && filled && lines.length) lines.push(mark.trimEnd())
    if (filled) gap = false
    lines.push((mark + line.join('')).trimEnd())
    line = []
    filled = false
  }
  const say = (raw: string) => {
    for (const [index, part] of (pre ? raw.split(/\r?\n/) : [raw.replace(/\s+/g, ' ')]).entries()) {
      if (index) flush()
      const text = filled || pre ? decode(part) : decode(part).trimStart()
      if (!text) continue
      line.push(text)
      filled ||= /\S/.test(text)
      if (link) link.shown += text
    }
  }
  /** Where `end` comes next, or -1. A search that failed is not made again, or many open tags would each read to the end. */
  const failed = new Set<string>()
  const after = (name: string, end: RegExp, from: number) => {
    if (failed.has(name)) return -1
    end.lastIndex = from
    const found = end.exec(html)
    if (!found) failed.add(name)
    return found ? found.index : -1
  }
  /** Where the tag at `open` ends, or -1. A `>` inside a quoted value does not end it. A quote that runs into the next tag was never closed, and then the first `>` counts. */
  const tagEnd = (open: number) => {
    const next = html.indexOf('<', open + 1)
    for (const found of html.slice(open, next < 0 ? undefined : next).matchAll(/=\s*(?:"[^"]*"|'[^']*')|>/g)) if (found[0] === '>') return open + found.index
    return html.indexOf('>', open)
  }
  const tag = /<(\/?)([a-z][a-z\d:-]*)|<[!?]/iy
  while (at < html.length) {
    const open = html.indexOf('<', at)
    say(html.slice(at, open < 0 ? undefined : open))
    if (open < 0) break
    tag.lastIndex = open
    const found = tag.exec(html)
    if (!found) { say('<'); at = open + 1; continue }
    if (html.startsWith('<!--', open)) {
      const end = after('!--', /-->/g, open + 2)
      at = end < 0 ? open + 4 : end + 3
      continue
    }
    const end = tagEnd(open)
    if (end < 0) { say(html.slice(open)); break }
    at = end + 1
    const name = found[2]?.toLowerCase() ?? '', closing = found[1] === '/'
    if (UNSEEN.has(name) && !closing) {
      const end = after(name, new RegExp(`</${name}\\b`, 'gi'), at)
      if (end > 0) at = end
    } else if (name === 'br') flush()
    else if (name === 'td' || name === 'th') { if (closing && filled) line.push(' ') }
    else if (name === 'a') {
      if (link?.shown.trim() && !link.shown.includes(link.href.replace(/^https?:\/\/(www\.)?|\/$/gi, ''))) {
        line.push(`${filled ? ' ' : ''}(${link.href})`)
        filled = true
      }
      const href = closing ? undefined : /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(html.slice(open, Math.min(end, open + 4000)))?.slice(1).find(value => value !== undefined)
      const url = href && decode(href).trim().replaceAll('<', '%3C').replaceAll('>', '%3E')
      link = url && /^https?:\/\/[^\s<>]+$/i.test(url) ? { href: url, shown: '' } : null
    } else if (BLOCKS.has(name)) {
      if (filled) flush()
      if (SPACED.has(name) || name === 'blockquote' && closing) gap = true
      if (name === 'blockquote') quote = Math.max(0, quote + (closing ? -1 : 1))
      if (name === 'pre') pre = Math.max(0, pre + (closing ? -1 : 1))
    }
  }
  if (filled) flush()
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').trimEnd()
}

const letters = (text: string) => text.replace(/<?https?:\/\/\S+>?/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
const SEPARATOR = /^\W*(_{5,}|-{2,}\s*(original message|mensaje original|forwarded message|mensaje reenviado)\s*-{2,})\W*$/i
const HEADING = /^\W*(from|sent|date|to|cc|subject|de|enviado( el)?|fecha|para|asunto)\W*:/i
/** No mail program writes a longer line above a quote, and a longer one could make these patterns slow. */
const short = (line: string | undefined) => line !== undefined && line.length <= 400 ? line : ''

/** How many lines from `at` a mail program wrote above a quote: "On Monday, Dana wrote:", which can wrap, or a From, Sent and Subject block. */
function introduction(lines: string[], next: number[], headed: number[], at: number): number {
  for (let count = 1; count <= 3; count++) {
    const last = short(lines[at + count - 1]).trim()
    if (!last) break
    const said = short(lines.slice(at, at + count).join(' ').trim())
    if (/(wrote|escribi[oó]|escreveu|a écrit)\s*:$/i.test(said) && (/^(on|el|em|le)\b.*\d/i.test(said) || count === 1 && /[<@]/.test(said))) return count
    // A line that ends a sentence is theirs, not the start of a wrapped one.
    if (/[.!?]$/.test(last)) break
  }
  const first = SEPARATOR.test(short(lines[at])) ? next[at + 1]! : at
  if (!/^\W*(from|de)\W*:/i.test(short(lines[first]))) return first > at && first < lines.length ? first - at : 0
  const end = headed[first]!
  return end - first >= 3 ? end - at : 0
}

/**
 * What the person typed themselves, wherever they typed it around a quote. Empty when they typed nothing.
 * `sent` is what you wrote to them. Some mail programs quote without marking it, and then only your own lines can be
 * told apart; without `sent` such a quote stays in.
 */
export function mailWords(text: string, sent: string[] = []): string {
  const lines = text.split(/\r?\n/).map(line => line.trimEnd())
  const written = [...new Set(sent.flatMap(message => message.split('\n')).map(letters).filter(Boolean))], known = new Set(written)
  /** Where the first line with something on it is, from each one. */
  const next = new Array<number>(lines.length + 1).fill(lines.length)
  for (let at = lines.length - 1; at >= 0; at--) next[at] = lines[at] ? at : next[at + 1]!
  /** Where the run of From, Sent and Subject lines from each one ends. Read once, or a mail full of them would be read again from every line. */
  const headed = new Array<number>(lines.length + 1).fill(lines.length)
  for (let at = lines.length - 1; at >= 0; at--) headed[at] = HEADING.test(short(lines[at])) ? headed[at + 1]! : at
  /** How many lines from each one repeat a whole line of ours, which the program may have wrapped. */
  const ours = lines.map((_, at) => {
    let all = ''
    for (let count = 1; written.length && count <= 40 && at + count <= lines.length; count++) {
      all += letters(lines[at + count - 1]!)
      if (!all) return 0
      if (known.has(all)) return count
      if (!written.some(line => line.startsWith(all))) return 0
    }
    return 0
  })
  const lastOurs = ours.reduce((last, count, at) => count ? at : last, -1)
  const marked = (at: number) => /^\s*>/.test(lines[at] ?? ''), once = (at: number) => /^\s*>(?!\s*>)/.test(lines[at]!)
  // A quote that holds one of our lines behind its first mark. A line there that is not ours was typed into it.
  const answered = new Set<number>()
  for (let from = 0; written.length && from < lines.length; from++) {
    const block: number[] = []
    while (marked(from)) block.push(from++)
    const first = block.filter(once)
    if (first.some(at => ours[at] || written.some(line => line.length > 8 && letters(lines[at]!).startsWith(line)))) for (const at of first) answered.add(at)
  }
  const kept: string[] = []
  let unmarked = false
  for (let at = 0; at < lines.length;) {
    const line = lines[at]!, intro = introduction(lines, next, headed, at), quote = next[at + intro]!
    let skip = 0
    // What looks like a quote stays when nothing below it is known to be ours.
    if (intro && (marked(quote) || quote === lines.length || lastOurs >= quote)) {
      skip = intro
      unmarked ||= !marked(quote) && quote < lines.length
    } else if (marked(at)) {
      if (answered.has(at) && !ours[at] && letters(line)) { kept.push(line.replace(/^\s*>\s?/, '')); at++; continue }
      skip = ours[at] || 1
    } else if (unmarked) skip = ours[at]!
    // A blank line stands where a quote was.
    kept.push(...skip ? ['', ''] : [line])
    at += skip || 1
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** Whether a mail program or a phone wrote all of it: the place of a picture, or "Sent from my iPhone". */
export const saysNothing = (words: string): boolean =>
  words.split('\n').every(line => !line.trim() || /^\[[^\]]*\](<[^>]*>)?$/.test(line.trim()) || /^(sent (from|via) my|get outlook|enviado desde mi|obtener outlook)\b/i.test(line.trim()))

const MACHINE = ['x-autoreply', 'x-autorespond', 'x-autoresponder', 'x-auto-reply', 'x-mail-autoreply', 'x-autoreply-from']
const AWAY = /^\s*(automatic (reply|response)|auto[- ]?(reply|response)|autoreply|vacation (auto[- ]?)?(reply|response|message)|away from (the |my )?office|out of (the )?office( (auto)?reply| message| notice)?|respuesta autom[aá]tica|(mensaje )?fuera de (la )?oficina|resposta autom[aá]tica)\s*(:|$|\b(re|until|through|hasta)\b)|^\s*auto:/i
/** Whether a machine answered: by the standard header, by the ones other programs use, or by the subject they put first. The words never decide it. Header names are in small letters. */
export function isAutomaticMail(headers: Readonly<Record<string, string>>, subject: string, from: string): boolean {
  const value = (name: string) => Object.hasOwn(headers, name) ? headers[name]!.trim().toLowerCase() : ''
  return !['', 'no'].includes(value('auto-submitted')) || MACHINE.some(name => !['', 'no', 'false'].includes(value(name)))
    || /^auto[-_ ]?reply$/.test(value('precedence')) || value('return-path') === '<>' || /^multipart\/report\b/.test(value('content-type'))
    || /^(mailer-daemon|postmaster)@/i.test(from) || AWAY.test(subject.slice(0, 400))
}

const LOGO_NAME = /^(image\d{3}|outlook-[\w-]+|(company|email|signature)?[-_ ]?(logo|signature|icon)|facebook|linkedin|instagram|twitter|youtube)[-_ ]?\d*\.(png|jpe?g|gif|bmp|webp)$/i

/** Whether a picture belongs to a signature: inside the mail or named like a logo, and a low banner, a small square, or a few bytes whose size nobody can read. A photo or a marked-up sheet is larger, however few bytes it takes. */
export function isSignaturePicture(file: { name: string; type: string; disposition: 'inline' | 'attachment' }, bytes: Uint8Array): boolean {
  if (!file.type.startsWith('image/') || file.disposition !== 'inline' && !LOGO_NAME.test(file.name)) return false
  const [width, height] = pictureSize(bytes) ?? []
  if (width === undefined || height === undefined) return bytes.byteLength < 20 * 1024
  return bytes.byteLength < 100 * 1024 && (height <= 160 || width <= 240 && height <= 240)
}

/** Width and height, from the picture's own header. Null for a kind that does not say it there. */
function pictureSize(bytes: Uint8Array): [number, number] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47) return [view.getUint32(16), view.getUint32(20)]
  if (bytes.length >= 10 && view.getUint32(0) === 0x47494638) return [view.getUint16(6, true), view.getUint16(8, true)]
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  for (let at = 2; at + 9 < bytes.length && bytes[at] === 0xff; at += 2 + view.getUint16(at + 2)) {
    // The frame header. The three codes left out sit in the same range and hold tables.
    if (bytes[at + 1]! >= 0xc0 && bytes[at + 1]! <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(bytes[at + 1]!)) return [view.getUint16(at + 7), view.getUint16(at + 5)]
  }
  return null
}
