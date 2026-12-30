// How text that is not PRowlet's own is written into anything it posts: a name or a path in a code span that nothing
// can leave, and a finding's words with any HTML comment opening made inert.

import {
  decodeProse,
  escapeProse,
  generatedSpans,
  unwrapGenerated,
  withoutOrders,
} from './markup.js'

const MAX_SHOWN_CHARS = 200

// Everything that renders as nothing, every control character (line breaks and tabs too) and the line
// and paragraph separators: what a one-line title's cleaning removes or turns into a space (a body keeps
// its line breaks, tabs and separators).
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cc}\u{2028}\u{2029}\u{fff9}-\u{fffb}]/gu

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/** A name or path from outside, safe to show in a code span on one line: no breaks, no tags, no backticks, no order to a bot. */
export function shown(text: string): string {
  const flat = withoutOrders(
    text
      .replace(LONE_SURROGATE, '\uFFFD')
      .replace(INVISIBLE, ' ')
      .replace(/`/g, "'")
      .replace(/</g, '&lt;')
      .trim(),
  )
  const chars = [...flat]
  const cut =
    chars.length > MAX_SHOWN_CHARS ? `${chars.slice(0, MAX_SHOWN_CHARS).join('')}...` : flat
  return `\`${cut === '' ? '?' : cut}\``
}

/** Text that is not PRowlet's own (a cleaned finding's words) with any HTML comment opening made inert. */
export function inert(text: string): string {
  return text.replace(/<!--/g, '&lt;!--')
}

/**
 * A stored title or citation in a code span, as its words are written. Both are kept escaped for Markdown, and a code
 * span would show each escape's backslash, so the text is read as it renders first; what that reads is inert inside the
 * span.
 */
export const shownKept = (title: string): string => shown(decodeProse(unwrapGenerated(title)))

// What may stand in a code span made from a finding's own words: what a name, a call or a place in code is written with.
// GitHub can cut a code span open (it splits a table's row at every `|`, inside code too), so nothing is let in that would
// be more than words outside of one: no `<`, `&`, `@`, `#`, `|`, `$` or backslash, no `](`, and no address.
const CODE_WORDS = /^(?! )(?:(?!\]\(|:\/\/|www\.)[A-Za-z0-9_.,:/()[\]{}>=+*%'"? -])+(?<! )$/i
const MAX_CODE_CHARS = 120
const ESCAPED_TICK = '\\`'

/**
 * The end of the escaped text that starts at `from` and runs to the next escaped backtick, or -1 when a line break or a
 * code span of the cleaner comes first.
 */
function closingTick(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (text.startsWith(ESCAPED_TICK, i)) return i
    const char = text[i]
    if (char === '`' || char === '\n') return -1
    if (char === '\\') i++
  }
  return -1
}

/**
 * A cleaned finding's words with the names they set in backticks shown as code. The cleaner escapes every character that
 * could build Markdown, so GitHub shows such a name between two plain backticks. Here a pair of escaped backticks
 * becomes a code span when what is between them would be harmless without one too (`CODE_WORDS`). The span may not touch
 * another backtick, which would lengthen it, or a `$`, which GitHub reads together with a code span as a formula.
 * Everything else stays as the cleaner wrote it.
 */
export function withCode(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const end = text.startsWith(ESCAPED_TICK, i) ? closingTick(text, i + 2) : -1
    if (end >= 0) {
      const inside = decodeProse(text.slice(i + 2, end))
      if (
        inside.length <= MAX_CODE_CHARS &&
        CODE_WORDS.test(inside) &&
        !/[`$]$/.test(out) &&
        !/^(?:`|\$|\\[`$])/.test(text.slice(end + 2, end + 4))
      ) {
        out += `\`${inside}\``
        i = end + 2
        continue
      }
    }
    // an escape is one character of the text: its second half starts nothing
    const step = text[i] === '\\' ? 2 : 1
    out += text.slice(i, i + step)
    i += step
  }
  return out
}

/** `withCode` undone: the words as the cleaner wrote them. */
export function withoutCode(text: string): string {
  const cleaners = new Map(generatedSpans(text))
  let out = ''
  let i = 0
  while (i < text.length) {
    const end = text[i] === '`' ? text.indexOf('`', i + 1) + 1 : 0
    const kept = cleaners.get(i)
    if (kept !== undefined) {
      out += text.slice(i, kept)
      i = kept
    } else if (end > 0) {
      out += `${ESCAPED_TICK}${escapeProse(text.slice(i + 1, end - 1))}${ESCAPED_TICK}`
      i = end
    } else {
      const step = text[i] === '\\' ? 2 : 1
      out += text.slice(i, i + step)
      i += step
    }
  }
  return out
}

// A list marker and the space after it.
const MARKER = String.raw`(?:[-+*]|\d{1,9}[.)])[ \t]+`
// A line that would be a heading, or would make one of the line above it, behind its indent and list markers.
const HEADING = new RegExp(
  String.raw`^([ \t]*(?:${MARKER})*[ \t]*)(#{1,6}(?=[ \t]|$)|=+(?=[ \t]*$)|-+(?=[ \t]*$))`,
)
const LIST_LINE = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/
// Blank as Markdown means it: a no-break space is text.
const BLANK = /^[ \t]*$/
const AT_MARGIN = /^[^ \t\r]/

/**
 * Outside a list a line indented by four or more is code or the rest of a paragraph, never a heading, and in code a
 * backslash would show. From a list marker on it may belong to an item, so every such line is taken as one that could be
 * a heading, until a line at the margin that follows a blank one has closed the list.
 */
function withoutHeadings(text: string): string {
  let inList = false
  let afterBlank = false
  return text
    .split('\n')
    .map((line) => {
      if (LIST_LINE.test(line)) inList = true
      else if (afterBlank && AT_MARGIN.test(line)) inList = false
      afterBlank = BLANK.test(line)
      const code = !inList && /^(?: {4}|\t)/.test(line)
      return code ? line : line.replace(HEADING, '$1\\$2')
    })
    .join('\n')
}

/** A cleaned finding's words as they are posted: names as code, no heading of their own, and no HTML comment. */
export const posted = (text: string): string => withoutHeadings(inert(withCode(text)))

// The marker a title would open a list with, at the start of a line of its own.
const OPENS_LIST = /^([-+]|\d{1,9}(?=[.)]))(?=[.)]?(?:[ \t]|$))/

/** A posted title that starts no list where it starts a line. */
export const listless = (title: string): string =>
  title.replace(OPENS_LIST, (mark) => (/\d/.test(mark) ? `${mark}\\` : `\\${mark}`))

const ESCAPED_HEADING = new RegExp(
  String.raw`^((?:${MARKER})*)\\(?=#{1,6}(?:[ \t]|$)|=+[ \t]*$|-+[ \t]*$)`,
)

/** `listless(posted(title))` undone: the words as the finding holds them. */
export const held = (title: string): string =>
  withoutCode(
    title
      .replace(/^\\(?=[-+](?:[ \t]|$))/, '')
      .replace(/^(\d{1,9})\\(?=[.)](?:[ \t]|$))/, '$1')
      .replace(ESCAPED_HEADING, '$1'),
  )
