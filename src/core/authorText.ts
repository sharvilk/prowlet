// The findings of a review that wrote nothing on GitHub, as plain Markdown the owner can paste to the author: severity,
// each finding that stands, written as its comment on a line would be (`lineComment`, the function the publisher uses)
// with its place beside the title; questions as questions, nits left out. It is made from the
// record's findings and cleaned again here, whatever the store holds, the way a posted review's text is cleaned: the
// title and explanation through the findings cleaner (no live mention, no link that hides its target, no bare link, no
// open code fence, no hidden character, no command line), a place in a code span with no backtick or tag in it, and no
// HTML comment opening. A text the cleaner cannot make safe is left out and said so. Nothing here is sent anywhere.
//
//   DetailFinding[] ─ listed or a question, above a nit ─► one line naming the commit, then one block each:
//                                                          🔴 **title** (`path:line`) + how it stands + explanation
//                                                          + what would fix it + diagram + the other places
//
// The explanation and the diagram are cleaned apart: the explanation as prose, the diagram by the cleaner's diagram
// rule and then written the way a posted review writes one, in a fenced block no line of it can close. A diagram the
// rule refuses is replaced by a sentence saying one is left out.

import { OUTSIDE_CLEARS, outsideMarkdown } from './outsideDiff.js'
import { diagramFits, scrubText } from './findings.js'
import { QUESTION_LEAD, shown } from './publisher.js'
import type { DetailFinding } from './pullDetail.js'
import { lineComment } from './reviewText.js'
import type { Standing, TextFinding } from './reviewText.js'

/** The most characters the copied text holds; findings past it are counted in a last line. */
export const AUTHOR_TEXT_CHARS = 50_000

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

/** The diagram as it may be posted; null when the diagram rule refuses it. */
function diagramOf(diagram: string): string | null {
  const done = scrubText(diagram, 'diagram')
  return done !== null && done.text === diagram && diagramFits(done.text) ? done.text : null
}

/** A finding as the publisher holds one for its comment, every text cleaned again. */
function textFindingOf(f: DetailFinding): TextFinding {
  const body =
    f.explanation.trim() === '' ? null : (cleaned(f.explanation, 'prose') ?? BODY_WITHHELD)
  const diagram = f.diagram === null ? null : diagramOf(f.diagram)
  return {
    title: cleaned(f.title, 'line') ?? TITLE_WITHHELD,
    path: f.file,
    line: f.line,
    endLine: f.endLine,
    ...(f.outside === undefined ? {} : { outside: f.outside }),
    text: body,
    fix: f.fix === undefined ? null : cleaned(f.fix, 'line') || null,
    ...(diagram === null ? {} : { diagram }),
    also: f.alsoAt.map((a) => ({
      path: a.file,
      line: a.line,
      endLine: null,
      ...(a.outside === undefined ? {} : { outside: a.outside }),
    })),
    onLine: false,
  }
}

/** What the text needs to know of the review, beyond the findings. */
export type AuthorContext = {
  /** How a finding stands, which its comment says in a sign and a sentence; nothing is said when it is not known. */
  standing?: (finding: DetailFinding) => Standing
  /** The files the commit removed, which have no page to link to. */
  deleted?: readonly string[]
}

function block(
  f: DetailFinding,
  repo: string,
  headSha: string,
  context: AuthorContext,
  paths: readonly string[],
): string {
  const finding = textFindingOf(f)
  const comment = lineComment(
    finding,
    // a question is never a fix: its comment form says neither that nor that it can wait
    f.posted === 'question' ? 'unknown' : (context.standing?.(f) ?? 'unknown'),
    {
      repo,
      head: headSha,
      read: {
        total: 0,
        inFull: 0,
        diffOnly: [],
        nothingToOpen: (context.deleted ?? []).map((path) => ({ path, why: 'deleted' as const })),
      },
    },
    paths,
  )
  const end = comment.indexOf('\n')
  const first = end < 0 ? comment : comment.slice(0, end)
  const rest = end < 0 ? '' : comment.slice(end)
  const more = [
    f.diagram !== null && finding.diagram === undefined ? DIAGRAM_WITHHELD : null,
    f.outside === undefined ? null : OUTSIDE_CLEARS,
  ]
    .filter((p) => p !== null)
    .map((p) => `\n\n${p}`)
    .join('')
  // a comment has no line that asks: under a review's heading it would stand among the questions
  const asked = f.posted === 'question' ? `\n\n${QUESTION_LEAD}` : ''
  return `${first} (${place(f, repo, headSha)})${rest}${asked}${more}`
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
  context: AuthorContext = {},
): string | null {
  const own = findings.filter(forAuthor)
  if (own.length === 0) return null
  const lead = leadLine(headSha, own.length)
  const parts: string[] = [lead]
  let length = lead.length + 2
  const paths = own.flatMap((f) => [f.file, ...f.alsoAt.map((a) => a.file)])
  for (const f of own) {
    const text = block(f, repo, headSha, context, paths)
    if (parts.length > 1 && length + text.length + 2 > AUTHOR_TEXT_CHARS) break
    parts.push(text)
    length += text.length + 2
  }
  const left = own.length - (parts.length - 1)
  if (left > 0)
    parts.push(`${left} more ${left === 1 ? 'finding is' : 'findings are'} not copied here.`)
  return parts.join('\n\n')
}
