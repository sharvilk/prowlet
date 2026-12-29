// The findings of a review that wrote nothing on GitHub, as plain Markdown the owner can paste to the author: severity,
// place, title and explanation of each finding that stands, questions as questions, nits left out. It is made from the
// record's findings and cleaned again here, whatever the store holds, the way a posted review's text is cleaned: the
// title and explanation through the findings cleaner (no live mention, no link that hides its target, no bare link, no
// open code fence, no hidden character, no command line), a place in a code span with no backtick or tag in it, and no
// HTML comment opening. A text the cleaner cannot make safe is left out and said so. Nothing here is sent anywhere.
//
//   DetailFinding[] ─ listed or a question, above a nit ─► one line naming the commit, then one block each:
//                                                          **Major: title** (`path:line`) + explanation + diagram
//
// The explanation and the diagram are cleaned apart: the explanation as prose, the diagram by the cleaner's diagram
// rule and then written the way a posted review writes one, in a fenced block no line of it can close. A diagram the
// rule refuses is replaced by a sentence saying one is left out.

import { OUTSIDE_CLEARS, outsideMarkdown, placeWords } from './outsideDiff.js'
import { SEVERITIES, diagramFits, scrubText } from './findings.js'
import { QUESTION_LEAD, diagramBlock, inert, shown } from './publisher.js'
import type { DetailFinding } from './pullDetail.js'

/** The most characters the copied text holds; findings past it are counted in a last line. */
export const AUTHOR_TEXT_CHARS = 50_000

const sentence = (severity: string): string => severity.charAt(0).toUpperCase() + severity.slice(1)

/** A severity word from the fixed list; anything else a record holds reads as a nit. */
const severityWord = (severity: string): string =>
  (SEVERITIES as readonly string[]).includes(severity) ? severity : 'nit'

/** The text as the findings cleaner would write it; null when it cannot be made safe. */
const cleaned = (text: string, kind: 'line' | 'prose'): string | null =>
  scrubText(text, kind)?.text ?? null

const TITLE_WITHHELD = 'A finding'
const DIAGRAM_WITHHELD = '(A diagram is left out here.)'
const BODY_WITHHELD = 'The explanation is not copied here: it could not be made safe to paste.'

function place(f: DetailFinding, repo: string, headSha: string): string {
  if (f.outside !== undefined) {
    return outsideMarkdown(shown(f.file), { path: f.file, outside: f.outside }, repo, headSha)
  }
  if (f.line === null) return shown(f.file)
  const end = f.endLine !== null && f.endLine > f.line ? `-${f.endLine}` : ''
  return shown(`${f.file}:${f.line}${end}`)
}

/** The diagram as a fenced block; the sentence saying it is left out when the diagram rule refuses it. */
function diagramOf(diagram: string): string {
  const done = scrubText(diagram, 'diagram')
  return done !== null && done.text === diagram && diagramFits(done.text)
    ? diagramBlock(done.text)
    : DIAGRAM_WITHHELD
}

/** What would fix it, cleaned again like the explanation; nothing when there is none or it cannot be made safe. */
function fixOf(fix: string | undefined): string | null {
  const done = fix === undefined ? null : cleaned(fix, 'line')
  return done === null || done === '' ? null : `What would fix it: ${inert(done)}`
}

function block(f: DetailFinding, repo: string, headSha: string): string {
  const question = f.posted === 'question'
  const label = question
    ? `Question (${severityWord(f.severity)})`
    : sentence(severityWord(f.postedSeverity))
  const also =
    f.alsoAt.length === 0
      ? ''
      : `\n\nAlso at ${f.alsoAt
          .map((a) =>
            a.line === null ? shown(placeWords(a.file, a.outside)) : shown(`${a.file}:${a.line}`),
          )
          .join(', ')}.`
  const body =
    f.explanation.trim() === '' ? null : (cleaned(f.explanation, 'prose') ?? BODY_WITHHELD)
  const paragraphs = [
    question ? QUESTION_LEAD : null,
    body === null ? null : inert(body),
    f.diagram === null ? null : diagramOf(f.diagram),
    fixOf(f.fix),
    f.outside === undefined && !f.alsoAt.some((a) => a.outside !== undefined)
      ? null
      : OUTSIDE_CLEARS,
  ]
    .filter((p) => p !== null)
    .map((p) => `\n\n${p}`)
    .join('')
  const title = cleaned(f.title, 'line') ?? TITLE_WITHHELD
  return `**${inert(`${label}: ${title}`)}** (${place(f, repo, headSha)})${paragraphs}${also}`
}

/** Whether a finding is one the author would be told: written up as listed or as a question, and above a nit. */
const forAuthor = (f: DetailFinding): boolean =>
  (f.posted === 'listed' || f.posted === 'question') && f.postedSeverity !== 'nit'

/** The line the text starts with: what it is, and how many findings it holds. */
function leadLine(headSha: string, count: number): string {
  const commit = /^[0-9a-f]{7,64}$/i.test(headSha) ? ` of commit ${headSha.slice(0, 7)}` : ''
  return `Findings from a review${commit}, ${count} in all:`
}

/** The Markdown for the author; null when no finding is one the author would be told. */
export function authorMarkdown(
  findings: readonly DetailFinding[],
  headSha: string,
  repo: string,
): string | null {
  const own = findings.filter(forAuthor)
  if (own.length === 0) return null
  const lead = leadLine(headSha, own.length)
  const parts: string[] = [lead]
  let length = lead.length + 2
  for (const f of own) {
    const text = block(f, repo, headSha)
    if (parts.length > 1 && length + text.length + 2 > AUTHOR_TEXT_CHARS) break
    parts.push(text)
    length += text.length + 2
  }
  const left = own.length - (parts.length - 1)
  if (left > 0)
    parts.push(`${left} more ${left === 1 ? 'finding is' : 'findings are'} not copied here.`)
  return parts.join('\n\n')
}
