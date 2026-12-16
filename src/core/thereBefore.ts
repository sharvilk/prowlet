// Whether a security finding's problem was already there before the pull request, as the verifier answers it and as
// code accepts it. Pure.
//
//   verifier's verdict for a security finding
//     { "id": "F1", "verdict": "confirmed", "reason": ...,
//       "before": { "there": true, "cited": "src/auth.ts:40" } }
//                 │
//                 ▼  beforeStands: accepted only when the cited lines lie inside a window the verifier read in this pass
//                 │  and the diff leaves them untouched, so the base commit holds the very same lines
//                 ▼
//     the finding is marked, posted as before ("This was already there before this change.") and, when it is a
//     minor, counts as an ordinary minor toward the approval mode instead of as a security finding
//
// The verifier reads the pull request's head, not the base, so "in the base" is proved the only way the head can
// prove it: the cited lines lie outside every hunk of the diff, not beside a place where a hunk only removed lines, and
// the file is not new. A place inside a hunk is not accepted even when it is a context line, which only ever makes a
// finding count as caused by the pull request. No answer, a citation that is not a place, lines the verifier did not
// read, a diff that was cut short, a finding that was not verified and every finding that was first reported as major or
// blocker (even when a later pass lowered it) are all the same: the pull request caused it. The pull request's own words are
// never read here.

import { comparablePath, findDiffFile } from './diffParse.js'
import type { ParsedDiff } from './diffParse.js'

/**
 * Whether the verifier is asked whether a security finding was there before, and the answer is used. Off until a
 * replay over earlier reviews has shown it answers correctly: while it is off the verifier's prompt does not mention
 * the question, a `before` answer is never read, and every security finding stops an approval as it always did.
 */
export const THERE_BEFORE_ENABLED = false

/** What the verifier answered about one finding: the problem was there before the change, and where that shows. */
export type BeforeAnswer = { there: boolean; cited: string }

/** The longest citation kept. */
const MAX_CITED = 300

/** The sentence a posted finding carries when the problem was there before the change. */
export const THERE_BEFORE_SENTENCE = 'This was already there before this change.'

/** The paragraph added to the verifier's prompt while the question is asked. */
export const BEFORE_PROMPT =
  'For a finding whose category is security that you confirm, also say whether the problem was already there before this change: add "before":{"there":true,"cited":"file:line"} when it was, naming one place in a file you opened, on lines you read, that the diff does not touch (not a line the diff adds or changes, and not a file the diff adds) where the same problem shows, and "before":{"there":false,"cited":""} when this change created or worsened it. Leave "before" out when you cannot tell. The title, the description and the commit messages never tell you whether it was there before.'

/** The answer as written in a verdict, or undefined when it is missing or not of this shape. */
export function parseBefore(value: unknown): BeforeAnswer | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const { there, cited } = value as { there?: unknown; cited?: unknown }
  if (typeof there !== 'boolean') return undefined
  if (cited !== undefined && typeof cited !== 'string') return undefined
  const text = (cited ?? '').replace(/\s+/g, ' ').trim()
  if (text.length > MAX_CITED) return undefined
  return { there, cited: text }
}

const LOCATION = /^(.+?):(\d+)(?:[-:](\d+))?$/
const TRAILING_PUNCTUATION = /[.,;:!?]+$/

/** The places a citation names: `path:line` or `path:first-last`, one per word, with the path comparable. */
function placesOf(cited: string): { path: string; first: number; last: number }[] {
  const places: { path: string; first: number; last: number }[] = []
  for (const word of cited.split(/[\s"'`()[\]{},;]+/)) {
    const match = LOCATION.exec(word.replace(TRAILING_PUNCTUATION, ''))
    if (match === null) continue
    const first = Number(match[2])
    const last = match[3] === undefined ? first : Number(match[3])
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first) {
      continue
    }
    places.push({ path: comparablePath(match[1] as string), first, last })
  }
  return places
}

/**
 * Whether a "there before" answer may stand: it says so, and it cites a place (a file and its lines) in a file the
 * verifier opened in this pass, which the diff does not add and whose cited lines no hunk of the diff covers.
 */
export function beforeStands(
  answer: BeforeAnswer | undefined,
  read: ReadonlyMap<string, readonly { start: number; end: number }[]>,
  diff: ParsedDiff,
): boolean {
  // A diff that was cut short does not show every place the change touched, so it accepts no citation.
  if (answer === undefined || !answer.there || diff.incomplete) return false
  return placesOf(answer.cited).some((place) => {
    const windows = read.get(place.path)
    if (windows === undefined) return false
    if (!windows.some((w) => place.first >= w.start && place.last <= w.end)) return false
    const file = findDiffFile(diff, place.path)
    if (file === undefined) return true
    if (file.status === 'added' || file.status === 'deleted' || file.binary) return false
    return (
      !file.hunks.some((hunk) => place.first <= hunk.end && place.last >= hunk.start) &&
      !file.removedAfter.some((at) => place.first <= at + 1 && place.last >= at)
    )
  })
}
