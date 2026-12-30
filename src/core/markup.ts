// Text hygiene for what a model wrote after reading hostile material. The cleaner never tries to
// work out which parts of a text are code and which are prose: that is a second Markdown parser, and
// every place it disagrees with GitHub's is a live link. It escapes the syntax instead.
//
//   prose:  invisible characters out ─► what would render is read (entities decoded, backslash
//           escapes dropped) ─► secrets, home paths and bare addresses out of that text
//           ─► every character that can build a link, image, tag, entity, code span or emphasis escaped
//           ─► mail addresses, version pins, mentions and references wrapped in code spans this file generates
//   code:   invisible characters out, nothing else here (secrets are redacted by the caller)
//
// What prose loses: its own inline code (a backtick is escaped), links, HTML, and the meaning of the
// syntax characters. What stays code: the `evidence` and `suggestion` fields, which the publisher
// puts in a fence of its own.
//
// The one code span prose keeps is one of the cleaner's own: a single-backtick span that holds
// exactly one mail address, version pin, mention or reference and nothing else. Cleaning the output again finds those spans and
// leaves them alone, so the cleaner is its own fixed point.

export type HiddenStripped = { text: string; count: number }

// The Unicode property of characters that render as nothing (soft hyphen, combining grapheme joiner,
// Hangul and halfwidth fillers, Mongolian and other variation selectors, zero-width and bidirectional
// controls, invisible operators, the byte-order mark, the tag characters, the musical-symbol format
// controls), the C0 and C1 controls, the interlinear annotation marks, and lone surrogates (`\p{Cs}`
// in `u` mode matches only an unpaired surrogate; a valid pair is one code point). Tab, line feed and
// carriage return stay.
const HIDDEN = /[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cs}\ufff9-\ufffb]/gu

/** The text without invisible characters, and how many there were. */
export function stripHidden(text: string): HiddenStripped {
  let count = 0
  const out = text.replace(HIDDEN, (char) => {
    if (char === '\t' || char === '\n' || char === '\r') return char
    count++
    return ''
  })
  return { text: out, count }
}

// The named character references that stand for an ASCII character. Any other name is left as
// written, and the escaping step then shows it as literal text. An ASCII character is all a secret,
// a path, a mention or an address is made of, so no other reference could hide one.
const NAMED: ReadonlyMap<string, string> = new Map([
  ['Tab', '\t'],
  ['NewLine', '\n'],
  ['excl', '!'],
  ['quot', '"'],
  ['QUOT', '"'],
  ['num', '#'],
  ['dollar', '$'],
  ['percnt', '%'],
  ['amp', '&'],
  ['AMP', '&'],
  ['apos', "'"],
  ['lpar', '('],
  ['rpar', ')'],
  ['ast', '*'],
  ['midast', '*'],
  ['plus', '+'],
  ['comma', ','],
  ['period', '.'],
  ['sol', '/'],
  ['colon', ':'],
  ['semi', ';'],
  ['lt', '<'],
  ['LT', '<'],
  ['equals', '='],
  ['gt', '>'],
  ['GT', '>'],
  ['quest', '?'],
  ['commat', '@'],
  ['lsqb', '['],
  ['lbrack', '['],
  ['bsol', '\\'],
  ['rsqb', ']'],
  ['rbrack', ']'],
  ['Hat', '^'],
  ['lowbar', '_'],
  ['UnderBar', '_'],
  ['grave', '`'],
  ['DiacriticalGrave', '`'],
  ['lcub', '{'],
  ['lbrace', '{'],
  ['verbar', '|'],
  ['vert', '|'],
  ['VerticalLine', '|'],
  ['rcub', '}'],
  ['rbrace', '}'],
])

const ENTITY = /&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([A-Za-z][A-Za-z0-9]{1,31}));/y
const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/

function fromCodePoint(point: number): string {
  const valid = point > 0 && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff)
  return String.fromCodePoint(valid ? point : 0xfffd)
}

/**
 * The text as a Markdown renderer shows it: entities decoded (named ones for ASCII characters,
 * decimal and hex) and a backslash dropped before an ASCII punctuation character. One left-to-right
 * pass, like CommonMark: `&amp;#95;` shows as `&#95;`, and `\&amp;` as `&amp;`.
 */
export function decodeProse(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const char = text.charAt(i)
    const next = text.charAt(i + 1)
    if (char === '\\' && next !== '' && ASCII_PUNCTUATION.test(next)) {
      out += next
      i += 2
      continue
    }
    if (char === '&') {
      ENTITY.lastIndex = i
      const found = ENTITY.exec(text)
      if (found !== null) {
        const hex = found[1]
        const dec = found[2]
        const decoded =
          hex !== undefined
            ? fromCodePoint(parseInt(hex, 16))
            : dec !== undefined
              ? fromCodePoint(parseInt(dec, 10))
              : NAMED.get(found[3] ?? '')
        if (decoded !== undefined) {
          out += decoded
          i += found[0].length
          continue
        }
      }
    }
    out += char
    i++
  }
  return out
}

/** What stands in for a removed address. A plain word: nothing in it can start a link. */
export const LINK_REMOVED = 'link-removed'

// Whatever still reads as an address: a scheme, `//host.tld`, www. `scheme://` needs no word boundary
// (`_https://x.example` is a link too). The bare schemes (`data:`, `file:`...) are taken at the start of
// the text or after a character that cannot continue a scheme name, so `metadata:key`,
// `user.profile:admin` and `form_data:Mapping` are left alone. `www.` takes everything an autolink
// would, up to white space or `<`, so no character after it can hide the address. Mail addresses are not removed here: the cleaner wraps them in a
// code span (see `renderProse`).
// A scheme's run of characters is taken whole and `://` is optional after it, so a long run is read once;
// a match without it is no address.
const SCHEME_ADDRESS = /[A-Za-z][A-Za-z0-9+.-]*(:\/\/[^\s<>"'`)\]]*)?/g
const ADDRESSES: readonly RegExp[] = [
  SCHEME_ADDRESS,
  /(?<![A-Za-z0-9_\\+.-])(?:mailto|javascript|data|vbscript|file):[^\s<>"'`)\]]+/gi,
  /(?<![:/])\/{2,}[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?[^\s<>"'`)\]]*/g,
  /www\.[^\s<]*/gi,
]

/**
 * Bare addresses replaced by a plain word, and how many there were. A replacement can sit next to
 * what is left of another address (`a@b.examplea@b.example`), so it repeats until nothing is found.
 */
export function removeAddresses(input: string): { text: string; count: number } {
  let text = input
  let count = 0
  for (let round = 0; round < 10; round++) {
    const before = count
    for (const pattern of ADDRESSES) {
      text = text.replace(pattern, (found: string, tail: unknown) => {
        if (pattern === SCHEME_ADDRESS && tail === undefined) return found
        count++
        return LINK_REMOVED
      })
    }
    if (count === before) break
  }
  return { text, count }
}

const ESCAPES: Readonly<Record<string, string>> = {
  '\\': '\\\\',
  '[': '\\[',
  ']': '\\]',
  '`': '\\`',
  '~': '\\~',
  '<': '&lt;',
  '>': '&gt;',
  '&': '&amp;',
  '*': '\\*',
  _: '\\_',
  $: '\\$',
}

/**
 * Every character that can build a link, image, tag, entity, autolink, code span, fence, emphasis or
 * math (`*` and `_`, which can split a word so that what is rendered differs from what was read, and
 * `$`, whose pairs MathJax reads as a formula that can carry a link), made literal.
 */
export function escapeProse(text: string): string {
  return text.replace(/[\\[\]`~<>&*_$]/g, (char) => ESCAPES[char] ?? char)
}

// What is wrapped in a code span: a mail address or a version pin (`pkg@1.2.3`, `@scope/pkg@1.0`), a
// mention, or a reference to an issue or pull request. Greedy and without a boundary rule on purpose:
// wrapping more than GitHub would link (`pkg@latest`, `C#12`) is harmless, wrapping less is not. The
// local part of an address is only tried where a run of its characters starts, so a long word costs
// one pass, not one per letter. Any character of the domain counts, `_` and a leading `.` included,
// because mail-address autolinking accepts them.
const SCOPED_PIN = String.raw`@[A-Za-z0-9][\w-]*/[\w.-]+@[\w.-]+(?:/[\w.-]+)?`
const LOCAL_AT = String.raw`(?<![\w.+-])[\w.+-]+@[\w.-]+(?:/[\w.-]+)?`
const MENTION = String.raw`@[A-Za-z0-9][\w-]*(?:/[\w.-]+)?`
const REFERENCE = String.raw`(?:[A-Za-z0-9][A-Za-z0-9-]{0,38}/[\w.-]+)?#[0-9]+|GH-[0-9]+`
const TOKENS = [SCOPED_PIN, LOCAL_AT, MENTION, REFERENCE].map((part) => `(?:${part})`).join('|')
const TOKEN = new RegExp(TOKENS, 'iy')
const FIND = new RegExp(TOKENS, 'gi')
type Range = readonly [number, number]

/**
 * The spans of the cleaner's own form in a text: one backtick, one address, pin, mention or reference, one
 * backtick. Backslash escapes are honoured, so an escaped backtick opens nothing.
 */
export function generatedSpans(text: string): Range[] {
  const spans: Range[] = []
  let i = 0
  while (i < text.length) {
    const char = text.charAt(i)
    if (char === '\\' && ASCII_PUNCTUATION.test(text.charAt(i + 1))) {
      i += 2
      continue
    }
    if (char !== '`') {
      i++
      continue
    }
    let run = 0
    while (text.charAt(i + run) === '`') run++
    if (run === 1) {
      TOKEN.lastIndex = i + 1
      const token = TOKEN.exec(text)
      const close = i + 1 + (token?.[0].length ?? 0)
      if (token !== null && text.charAt(close) === '`' && text.charAt(close + 1) !== '`') {
        spans.push([i, close + 1])
        i = close + 1
        continue
      }
    }
    i += run
  }
  return spans
}

/** The text with each of the cleaner's own spans replaced by what is inside it. */
export function unwrapGenerated(text: string): string {
  let out = ''
  let from = 0
  for (const [start, end] of generatedSpans(text)) {
    // A space where the span meets what could start a path: without it, taking the backticks away would
    // glue the span's last character to `/Users/...` and the path would read as a folder of a repository.
    const next = text.charAt(end) === '\\' ? text.charAt(end + 1) : text.charAt(end)
    const gap = next !== '' && '/~$'.includes(next) ? ' ' : ''
    out += text.slice(from, start) + text.slice(start + 1, end - 1) + gap
    from = end
  }
  return out + text.slice(from)
}

/**
 * Prose made safe to post: what is not a mail address, version pin, mention or reference is escaped
 * (`escapeProse`), and each of those is put in a code span, which GitHub shows without linking,
 * notifying anyone or cross-linking a repository. Call it on text that is already read as it renders
 * (entities decoded), once secrets, paths and addresses are out. A span gets a space where it would
 * touch a backtick (an escaped one before it, or another span). The span's text is written as it was,
 * so `my_pkg@1.0` reads as itself.
 */
export function renderProse(text: string): string {
  let out = ''
  let from = 0
  for (const found of text.matchAll(FIND)) {
    const start = found.index
    out += escapeProse(text.slice(from, start))
    out += `${out.endsWith('`') ? ' ' : ''}\`${found[0]}\``
    from = start + found[0].length
  }
  return out + escapeProse(text.slice(from))
}

/**
 * HTML comments and tags removed. An unclosed comment runs to the end of the text, as it hides the
 * rest when rendered. A tag is `<` or `</` and a letter up to the next `>` on the same line; `a < b`
 * and a tag that is not closed on its line are left alone. Used to read text, never to write it: the
 * cleaner shows `<` and `>` as text, so `Promise<User | null>` keeps its meaning.
 */
export function stripHtml(text: string): string {
  return text
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<[?!][^>\n]*>/g, '')
    .replace(/<\/?[A-Za-z][^>\n]*>/g, '')
}

/** The text without a code-fence opener that asks GitHub to render a suggestion. */
export function removeSuggestionFences(text: string): string {
  // only from the first mark of a run, so a long run is read once
  return text.replace(/(?<![`~])[`~]{3,}[ \t]*suggestion/gi, '')
}

// Where a bot would read a command: the start of a line, after quote, heading and list markers. A
// leading space is a tab or any Unicode space separator (no-break, en, em, ideographic and the rest).
const COMMAND_START = /^((?:[\p{Zs}\t>#+-]|\d+[.)])*)([/@!])(?=[A-Za-z0-9_])/gmu
const COMMAND_LINE = /^(?:[\p{Zs}\t>#+-]|\d+[.)])*[/@!][A-Za-z0-9_]/mu

/**
 * A slash or an exclamation mark at the start of a line, followed by a letter, digit or underscore, is escaped, so a bot that matches `^/approve`
 * or `^!merge` in the raw comment finds nothing (a Markdown renderer still shows the character). An
 * `@` there is already wrapped by `renderProse`; this covers one that is not.
 */
export function breakCommands(text: string): string {
  return text.replace(COMMAND_START, (_all, lead: string, mark: string) => `${lead}\\${mark}`)
}

// A name after an `@`, then a word: how a bot is told what to do (`@dependabot recreate`). An address and a package
// (`me@example.org x`, `@types/node x`) are not that.
const ORDER = /(?<![\p{L}\p{N}_.])@(?=[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?[^\S\n]+[A-Za-z])/gu

/**
 * Text for a code span or a code block, where nothing can be escaped, with a space put after the `@` of every order to a
 * bot: a bot that reads the raw comment finds its name no more, and a reader still sees what was written.
 */
export function withoutOrders(text: string): string {
  return text.replace(ORDER, '@ ')
}

/** True when some line starts like a bot command. */
export function hasCommandLine(text: string): boolean {
  return COMMAND_LINE.test(text)
}

/**
 * Code or a drawing as it may stand in a comment: when a line starts like a bot command, every line gets the
 * same visible prefix, so a bot reading the raw text finds none and the columns still line up.
 */
export function commandSafe(text: string): string {
  return hasCommandLine(text)
    ? text
        .split('\n')
        .map((line) => `| ${line}`)
        .join('\n')
    : text
}

/** True when the text holds a mention, a reference, or a mail address or version pin. */
export function hasToken(text: string): boolean {
  return new RegExp(TOKENS, 'i').test(text)
}

/** The text with each of the cleaner's own spans replaced by a space. */
function maskGenerated(text: string): string {
  let out = ''
  let from = 0
  for (const [start, end] of generatedSpans(text)) {
    out += `${text.slice(from, start)} `
    from = end
  }
  return out + text.slice(from)
}

/**
 * Other ways a reader or a downstream tool could read cleaned text, used to look for what the
 * cleaner missed and never to write anything: the text with its generated spans masked, and the
 * same with every combination of its `*`, its `_` and its backslashes dropped. Emphasis markers and
 * escapes can split a word (a path with bold markers inside a folder name) that a tool which drops
 * them reads whole, and dropping all of them at once can lose a character a pattern needs (the
 * underscore of a token prefix), so each combination is a view.
 */
export function detectionViews(text: string): string[] {
  const masked = maskGenerated(text)
  const views: string[] = []
  for (let drop = 0; drop < 8; drop++) {
    let view = masked
    // `**/` in a glob (`packages/**/index.ts`) is not a doubled slash once the stars are gone.
    if (drop & 1) view = view.replace(/(?<=\/)(?:\\?\*){2}\//g, 'x/').replace(/\*/g, '')
    if (drop & 2) view = view.replace(/_/g, '')
    if (drop & 4) view = view.replace(/\\/g, '')
    views.push(view)
  }
  return views
}

/**
 * True when cleaned text holds a character that could build a link, image, tag, code span or
 * fence outside the cleaner's own spans. Every one of them is escaped by `escapeProse`, so any
 * that is left means something upstream broke.
 */
export function hasLiveSyntax(text: string): boolean {
  const masked = maskGenerated(text)
  for (let i = 0; i < masked.length; i++) {
    const char = masked.charAt(i)
    if (char === '\\') {
      i++
      continue
    }
    if ('[]`<>~$'.includes(char)) return true
  }
  return false
}
