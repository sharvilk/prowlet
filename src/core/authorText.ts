// The findings of a review that wrote nothing on GitHub, as plain Markdown the owner can paste to the author: severity,
// place, title and explanation of each finding that stands, questions as questions, nits left out. It is made from the
// record's findings (already cleaned when kept) and cleaned the way a posted review is: a place in a code span with no
// backtick or tag in it, and no HTML comment opening. Nothing here is sent anywhere.
//
//   DetailFinding[] ─ listed or a question, above a nit ─► **Major: title** (`path:line`) + explanation, one block each

import { QUESTION_LEAD, inert, shown } from './publisher.js'
import type { DetailFinding } from './pullDetail.js'

/** The most characters the copied text holds; findings past it are counted in a last line. */
export const AUTHOR_TEXT_CHARS = 50_000

const sentence = (severity: string): string => severity.charAt(0).toUpperCase() + severity.slice(1)

function place(f: DetailFinding): string {
  if (f.line === null) return shown(f.file)
  const end = f.endLine !== null && f.endLine > f.line ? `-${f.endLine}` : ''
  return shown(`${f.file}:${f.line}${end}`)
}

function block(f: DetailFinding): string {
  const question = f.posted === 'question'
  const label = question ? `Question (${f.severity})` : sentence(f.postedSeverity)
  const also =
    f.alsoAt.length === 0
      ? ''
      : `\n\nAlso at ${f.alsoAt.map((a) => shown(a.line === null ? a.file : `${a.file}:${a.line}`)).join(', ')}.`
  const paragraphs = [question ? QUESTION_LEAD : null, f.body.trim() === '' ? null : inert(f.body)]
    .filter((p) => p !== null)
    .map((p) => `\n\n${p}`)
    .join('')
  return `**${inert(`${label}: ${f.title}`)}** (${place(f)})${paragraphs}${also}`
}

/** Whether a finding is one the author would be told: written up as listed or as a question, and above a nit. */
const forAuthor = (f: DetailFinding): boolean =>
  (f.posted === 'listed' || f.posted === 'question') && f.postedSeverity !== 'nit'

/** The Markdown for the author; null when no finding is one the author would be told. */
export function authorMarkdown(findings: readonly DetailFinding[]): string | null {
  const own = findings.filter(forAuthor)
  if (own.length === 0) return null
  const parts: string[] = []
  let length = 0
  for (const f of own) {
    const text = block(f)
    if (parts.length > 0 && length + text.length + 2 > AUTHOR_TEXT_CHARS) break
    parts.push(text)
    length += text.length + 2
  }
  const left = own.length - parts.length
  if (left > 0)
    parts.push(`${left} more ${left === 1 ? 'finding is' : 'findings are'} not copied here.`)
  return parts.join('\n\n')
}
