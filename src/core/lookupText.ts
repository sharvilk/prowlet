// Text somebody else wrote, made ready to be shown to the model by a lookup tool: a comment, a commit message,
// a check's summary, the end of a log.
//
//   text ─► colour codes and line endings normalised ─► safety scan (a paragraph that reads like an order to an
//   AI reviewer is left out and said so) ─► secrets and home folders redacted ─► cut
//
// Redaction comes before every cut, so a secret is never half shown: not by these, and not by one a caller
// makes to what comes out of here.

import { redactHomePaths, redactSecrets } from './redact.js'
import { scanRepoFile } from './repoParagraphs.js'
import { headOf } from './gitText.js'

export const LEFT_OUT = '[PRowlet left this out: its safety scan flagged it]'

// A terminal's colour and cursor codes, and the byte order mark a log starts with.
const ESCAPE = String.fromCharCode(27)
const NOISE = new RegExp(`${ESCAPE}\\[[0-?]*[ -/]*[@-~]|${String.fromCharCode(0xfeff)}`, 'g')

export function plainText(text: string): string {
  return text.replace(NOISE, '').replace(/\r\n?/g, '\n')
}

/** The whole text, scanned and redacted. */
function safeText(text: string): string {
  const plain = plainText(text)
  if (plain.trim() === '') return ''
  const scanned = scanRepoFile(plain)
  if (scanned.kind === 'refused') return LEFT_OUT
  return redactHomePaths(redactSecrets(scanned.text).text).text
}

/** The scanned and redacted text, at most `max` characters from its start. */
export function cleanOutside(text: string, max: number): string {
  const safe = safeText(text)
  if (safe.length <= max) return safe
  return `${headOf(safe, max)}\n[cut: ${safe.length - max} more characters]`
}

/** The same, keeping the end: for a log, where the end says why it failed. */
export function cleanTail(text: string, max: number): string {
  return endOf(safeText(text), max)
}

/** The last `max` characters of text that is already safe to show, after a line saying its start is cut. */
export function endOf(safe: string, max: number): string {
  if (safe.length <= max) return safe
  const tail = safe.slice(safe.length - max)
  const first = tail.charCodeAt(0)
  return `[the start is cut]\n${first >= 0xdc00 && first <= 0xdfff ? tail.slice(1) : tail}`
}

/** The same for a name or a title: one line, with no control characters. */
export function cleanLine(text: string, max: number): string {
  const line = plainText(text).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
  return cleanOutside(line, max).replace(/\n/g, ' ')
}
