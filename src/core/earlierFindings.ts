// The earlier findings of a pull request: what a review checks before it says anything new.
//
//   newest review record of the pull request ──earlierFindingsOf──► EarlierFinding[]   (above a nit, plus its questions)
//        │
//        ▼  the follow-up pass (panel.ts) answers each one at the commit being reviewed: fixed (cited), still, unsure
//   settleEarlier ──► entries (how each one stands) + findings that stay open
//        │
//        ▼  carryEarlier: a finding that stays open joins this review's blocking findings (or its questions), folded
//           into a finding of this review that reports the same thing, so an earlier finding never silently disappears
//
// A finding is cleared only by a `fixed` answer that cites where, for a file the pass opened (or one the checkout no
// longer has). A missing answer, an answer with nothing cited, a failed pass and a finding the pass never mentioned all
// leave it open. Pure code: the pass itself is in panel.ts.

import { CATEGORIES, NO_SIGNALS, SEVERITIES, isAboveNit, scrubText } from './findings.js'
import type { Category, Severity } from './findings.js'
import type { FollowupAnswer } from './passOutput.js'
import type { EarlierEntry, EarlierStatus, LensName, PanelFinding } from './panelResult.js'
import type { EarlierForPrompt } from './prompts.js'
import type { StoredReviewRecord } from './watch-ports.js'

/** An earlier finding, ready to be checked again. */
export type EarlierFinding = {
  /** Its id in the follow-up pass: E1, E2, ... */
  id: string
  /** The stable fingerprint: path, category and normalised title. */
  key: string
  severity: Severity
  category: Category
  path: string
  title: string
  body: string
  lens: LensName
  /** It said the change does not do what the pull request claims. */
  claim: boolean
  /** It was a question (the verifier could not settle it) in the earlier review. */
  question: boolean
}

const LENSES: readonly string[] = [
  'trace',
  'correctness',
  'intent',
  'security',
  'scrutiny',
  'top-up',
]

const FALLBACK_TITLE = 'An earlier finding'
const FALLBACK_BODY =
  'The text of an earlier finding could not be restored; see the earlier review.'

/** The most characters of a citation shown in a posted review. */
const MAX_CITED_SHOWN = 200

/** A finding's fingerprint: the same finding keeps it when only its line number moves. */
export function fingerprintOf(path: string, category: string, title: string): string {
  const words = title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
  return `${path.toLowerCase()}|${category}|${words}`
}

function line(text: string, fallback: string): string {
  const done = scrubText(text, 'line')
  return done === null || done.text === '' ? fallback : done.text
}

function prose(text: string, fallback: string): string {
  const done = scrubText(text, 'prose')
  return done === null || done.text === '' ? fallback : done.text
}

/**
 * The earlier findings of the newest review record: every finding above a nit that stood, and every question. Each
 * fingerprint is listed once, at its highest severity. A fingerprint in `dismissed` is left out (nothing dismisses a
 * finding yet, so callers pass none).
 */
export function earlierFindingsOf(
  record: Pick<StoredReviewRecord, 'findings'> | null,
  dismissed: ReadonlySet<string> = new Set(),
): EarlierFinding[] {
  if (record === null) return []
  const byKey = new Map<string, EarlierFinding>()
  for (const kept of record.findings) {
    const question = !kept.kept && kept.verdict === 'unsure'
    if (!kept.kept && !question) continue
    const severity = SEVERITIES.find((candidate) => candidate === kept.severity)
    if (severity === undefined || !isAboveNit(severity)) continue
    const category = CATEGORIES.find((candidate) => candidate === kept.category)
    if (category === undefined) continue
    const [first = '', ...rest] = kept.text.split('\n')
    const title = line(first, FALLBACK_TITLE)
    const key = fingerprintOf(kept.file, category, title)
    if (dismissed.has(key)) continue
    const lens = LENSES.find((candidate) => candidate === kept.lens)
    const earlier: EarlierFinding = {
      id: '',
      key,
      severity,
      category,
      path: kept.file,
      title,
      body: prose(rest.join('\n').trim() === '' ? first : rest.join('\n').trim(), FALLBACK_BODY),
      lens: (lens ?? 'correctness') as LensName,
      claim: kept.claim === true,
      question,
    }
    const seen = byKey.get(key)
    if (seen === undefined || SEVERITIES.indexOf(severity) > SEVERITIES.indexOf(seen.severity)) {
      byKey.set(key, earlier)
    }
  }
  return [...byKey.values()].map((finding, index) => ({ ...finding, id: `E${index + 1}` }))
}

/** What the follow-up pass is shown of each earlier finding. */
export const forFollowup = (earlier: readonly EarlierFinding[]): EarlierForPrompt[] =>
  earlier.map(({ id, severity, category, path, title, body }) => ({
    id,
    severity,
    category,
    path,
    title,
    body,
  }))

/** A citation as it is kept and shown: one clean line, cut short. */
export function citedText(text: string): string {
  const flat = [...text.replace(/\s+/g, ' ').trim()].slice(0, MAX_CITED_SHOWN).join('')
  const done = scrubText(flat, 'line')
  return done === null ? '' : done.text
}

export type Settled = {
  entries: EarlierEntry[]
  /** The findings that are still there, to join this review's blocking findings. */
  still: PanelFinding[]
  /** The ones the check could not settle, and earlier questions that stay open, to join this review's questions. */
  questions: PanelFinding[]
}

/**
 * How each earlier finding stands. `answers` is null when the follow-up pass did not finish, which leaves every finding
 * open. `founded` says whether a `fixed` may stand for a path: the pass opened that file, or the checkout no longer has it.
 */
export function settleEarlier(input: {
  earlier: readonly EarlierFinding[]
  answers: ReadonlyMap<string, FollowupAnswer> | null
  founded: (path: string) => boolean
}): Settled {
  const settled: Settled = { entries: [], still: [], questions: [] }
  for (const earlier of input.earlier) {
    const given = input.answers?.get(earlier.id)
    const cited = given === undefined ? '' : citedText(given.cited)
    let status: EarlierStatus = 'still'
    if (given?.answer === 'fixed' && cited !== '' && input.founded(earlier.path)) status = 'fixed'
    else if (given?.answer === 'unsure') status = 'unsure'
    // An earlier question stays a question: the check never turns it into a blocking finding.
    if (status === 'still' && earlier.question) status = 'unsure'
    settled.entries.push({
      key: earlier.key,
      title: earlier.title,
      path: earlier.path,
      severity: earlier.severity,
      status,
      cited,
    })
    if (status === 'fixed') continue
    const carried = carriedFinding(earlier, status === 'unsure')
    if (status === 'unsure') settled.questions.push(carried)
    else settled.still.push(carried)
  }
  return settled
}

/** The earlier finding as a finding of this review: at its earlier severity, in the body's list, not inline (its line has moved). */
function carriedFinding(earlier: EarlierFinding, question: boolean): PanelFinding {
  return {
    id: earlier.id,
    severity: earlier.severity,
    category: earlier.category,
    path: earlier.path,
    line: null,
    endLine: null,
    title: earlier.title,
    body: earlier.body,
    evidence: null,
    suggestion: null,
    ...(earlier.claim ? { claim: true } : {}),
    anchor: 'general',
    source: { pass: 'reviewer', lens: earlier.lens },
    signals: NO_SIGNALS,
    lens: earlier.lens,
    group: null,
    lensSeverity: earlier.severity,
    examiner: null,
    verdict: question ? 'unsure' : 'confirmed',
    verifierReason: '',
    split: false,
    lowered: false,
    tiebreak: null,
  }
}

const fingerprintOfFinding = (finding: PanelFinding): string =>
  fingerprintOf(finding.path, finding.category, finding.title)

/**
 * Adds the open earlier findings to this review's lists. One that reports the same thing as a blocking finding of this
 * review is folded into it: the entry keeps the higher severity, and the kind of weight (a security or an intent finding,
 * an unmet claim) the earlier one had, so folding never lowers what the mode sees. Anything else is added as its own entry.
 */
export function carryEarlier(
  settled: Settled,
  lists: { blocking: PanelFinding[]; dropped: PanelFinding[] },
): { blocking: PanelFinding[]; dropped: PanelFinding[] } {
  const blocking = [...lists.blocking]
  const dropped = [...lists.dropped]
  const own = new Map<string, PanelFinding>()
  for (const finding of blocking) own.set(fingerprintOfFinding(finding), finding)
  const carry = (earlier: PanelFinding, into: PanelFinding[]): void => {
    const same = own.get(fingerprintOfFinding(earlier))
    if (same === undefined) {
      into.push(earlier)
      return
    }
    if (SEVERITIES.indexOf(earlier.severity) > SEVERITIES.indexOf(same.severity)) {
      same.severity = earlier.severity
    }
    if (earlier.claim === true) same.claim = true
    if (earlier.lens === 'security' || earlier.lens === 'intent') same.lens = earlier.lens
  }
  for (const finding of settled.still) carry(finding, blocking)
  for (const finding of settled.questions) carry(finding, dropped)
  return { blocking, dropped }
}
