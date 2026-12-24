// Text somebody else wrote, made ready to be shown to the model by a lookup tool: a comment, a commit message,
// a check's summary, the end of a log.
//
//   text ─► colour codes and line endings normalised ─► safety scan (a paragraph that reads like an order to an
//   AI reviewer is left out and said so) ─► secrets and home folders redacted ─► cut
//
// Redaction comes before the cut, so a secret is never half shown.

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

/** The scanned and redacted text, at most `max` characters. */
export function cleanOutside(text: string, max: number): string {
  const plain = plainText(text)
  if (plain.trim() === '') return ''
  const scanned = scanRepoFile(plain)
  if (scanned.kind === 'refused') return LEFT_OUT
  const safe = redactHomePaths(redactSecrets(scanned.text).text).text
  if (safe.length <= max) return safe
  return `${headOf(safe, max)}\n[cut: ${safe.length - max} more characters]`
}

/** The same for a name or a title: one line, with no control characters. */
export function cleanLine(text: string, max: number): string {
  const line = plainText(text).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
  return cleanOutside(line, max).replace(/\n/g, ' ')
}
