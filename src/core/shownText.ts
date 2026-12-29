// How text that is not PRowlet's own is written into anything it posts: a name or a path in a code span that nothing
// can leave, and a finding's words with any HTML comment opening made inert.

import { decodeProse, unwrapGenerated } from './markup.js'

const MAX_SHOWN_CHARS = 200

// Everything that renders as nothing, every control character (line breaks and tabs too) and the line
// and paragraph separators: what a one-line title's cleaning removes or turns into a space (a body keeps
// its line breaks, tabs and separators).
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cc}\u{2028}\u{2029}\u{fff9}-\u{fffb}]/gu

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/** A name or path from outside, safe to show in a code span on one line: no breaks, no tags, no backticks. */
export function shown(text: string): string {
  const flat = text
    .replace(LONE_SURROGATE, '\uFFFD')
    .replace(INVISIBLE, ' ')
    .replace(/`/g, "'")
    .replace(/</g, '&lt;')
    .trim()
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
