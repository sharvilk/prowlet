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

const redacted = (plain: string): string => redactHomePaths(redactSecrets(plain).text).text

/** What the safety scan leaves of text that is about to be shown. */
function scanned(plain: string): string {
  if (plain.trim() === '') return ''
  const result = scanRepoFile(plain)
  return result.kind === 'refused' ? LEFT_OUT : result.text
}

/** The scanned and redacted text, at most `max` characters from its start. */
export function cleanOutside(text: string, max: number): string {
  const safe = redacted(scanned(plainText(text)))
  if (safe.length <= max) return safe
  return `${headOf(safe, max)}\n[cut: ${safe.length - max} more characters]`
}

/**
 * The same, keeping the end: for a log, where the end says why it failed. Only what is shown is scanned, so a line
 * nobody would see does not hide the rest.
 */
export function cleanTail(text: string, max: number): string {
  return scanned(endOf(redacted(plainText(text)), max))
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
