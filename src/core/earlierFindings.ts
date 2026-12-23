// The earlier findings of a pull request: what a review checks before it says anything new.
//
//   newest review record of the pull request ──earlierFindingsOf──► EarlierFinding[]   (every finding that held the approval)
//        │
//        ▼  the follow-up pass (panel.ts) answers the most severe ones at the commit being reviewed: fixed (cited), still, unsure
//   settleEarlier ──► entries (how each one stands) + the findings that stay open
//        │
//        ▼  carryEarlier: a finding that stays open joins this review's blocking findings, questions, holding refuted
//           findings or lowered nits (as it held before), folded into a finding of this review that reports the same thing
//
// A finding is cleared only by a `fixed` answer that cites a path the pass opened, for a finding whose own file (or the
// file it was renamed to) the pass opened, or whose file the diff shows deleted. Otherwise it is carried: a missing
// answer, an answer with nothing cited, a finding the pass never mentioned or was never asked about, and a pass that
// gives no usable answer all leave it open. A hard failure of the pass ends the review with no record, so the earlier
// record stays the newest. Pure code: the pass itself is in panel.ts.

import type { OutsideDiff } from './outsideDiff.js'
import { outsideFileNote, outsideOf } from './outsideDiff.js'
import type { EarlierForPrompt } from './prompts.js'
import { comparablePath, findDiffFile, findRenamedAway } from './diffParse.js'
import type { ParsedDiff } from './diffParse.js'
import {
  CATEGORIES,
  NO_SIGNALS,
  SEVERITIES,
  isAboveNit,
  isSecurityFinding,
  scrubText,
} from './findings.js'
import type { Category, Severity } from './findings.js'
import type { FollowupAnswer } from './passOutput.js'
import type {
  DismissedFinding,
  EarlierEntry,
  EarlierStatus,
  FindingGroup,
  LensName,
  PanelFinding,
  RaisedDismissal,
} from './panelResult.js'
import { loweredNitsHold, refutedTraceHolds } from './publication-policy.js'
import type { StoredReviewRecord } from './watch-ports.js'

/**
 * How an earlier finding held the approval in its review: it stood (`blocking`), the verifier could not settle it
 * (`question`), the verifier refuted it but under the repository's settings it still held (`refuted`), or it was
 * corrected down to a nit that still held (`lowered`).
 */
export type EarlierKind = 'blocking' | 'question' | 'refuted' | 'lowered'

/** An earlier finding, ready to be checked again. */
export type EarlierFinding = {
  /** Its id in the follow-up pass: E1, E2, ... */
  id: string
  /** The stable fingerprint: path, category and normalised title. */
  key: string
  severity: Severity
  category: Category
  path: string
  /** The review that kept it found the file unchanged by the diff. */
  outside?: OutsideDiff
  /** It was outside the diff in an earlier review: deleting its file never clears it. */
  wasOutside?: true
  title: string
  body: string
  lens: LensName
  /** It said the change does not do what the pull request claims. */
  claim: boolean
  /** The verifier confirmed it when it was written: its stored verdict is `confirmed` in a record that says its verdicts are kept as they were. False for one never put to the verifier, one the verifier was unsure of or refuted, and any finding of a record made before that was said (it may have been relabelled `confirmed` without the verifier). */
  verified: boolean
  kind: EarlierKind
  /** The earlier review already listed this path as deleted, so a deletion now is not a fix of it. */
  deletedBefore: boolean
  /** The id of the owner's note that set this finding aside in that review, when one did. */
  asideNote?: string
  /** The ids the review record stored for the findings this entry stands for (more than one when findings were joined), in record order. */
  storedIds?: readonly string[]
}

/** The lenses a stored finding can name. */
const FINDING_LENSES = [
  'trace',
  'correctness',
  'intent',
  'security',
  'scrutiny',
  'top-up',
] as const satisfies readonly LensName[]

/** The most earlier findings the follow-up pass is asked about, most severe first; the rest are carried without asking. */
export const MAX_EARLIER_ASKED = 50

const HEAVIEST: Severity = 'blocker'
const FALLBACK_CATEGORY: Category = 'correctness'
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

const KIND_RANK: Record<EarlierKind, number> = { blocking: 3, refuted: 2, lowered: 1, question: 0 }
const LENS_WEIGHT = (lens: LensName): number =>
  lens === 'security' ? 2 : lens === 'intent' ? 1 : 0

/** A body with its whitespace collapsed, for telling a repeated finding from another problem under the same title. */
const bodyWords = (body: string): string => body.replace(/\s+/g, ' ').trim()

/** An earlier finding with what the record shows of its links to other findings. */
type Candidate = {
  earlier: EarlierFinding
  ids: Set<string>
  sameAs: Set<string>
}

/**
 * Whether the record shows a stored finding linked to a candidate (the examiner's `sameAs`, either way) or its body
 * identical. A shared `group` is not a link: it only says lenses reported on overlapping lines.
 */
function joins(
  candidate: Candidate,
  kept: StoredReviewRecord['findings'][number],
  body: string,
): boolean {
  if (kept.sameAs !== undefined && candidate.ids.has(kept.sameAs)) return true
  if (candidate.sameAs.has(kept.id)) return true
  return bodyWords(candidate.earlier.body) === bodyWords(body)
}

/** Two records of one fingerprint: the higher severity wins, then the firmer kind; the unmet-claim tag and the heavier lens are kept from either. */
function merged(a: EarlierFinding, b: EarlierFinding): EarlierFinding {
  const bySeverity = SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)
  const aWins = bySeverity !== 0 ? bySeverity > 0 : KIND_RANK[a.kind] >= KIND_RANK[b.kind]
  const [base, other] = aWins ? [a, b] : [b, a]
  const joined: EarlierFinding = {
    ...base,
    claim: base.claim || other.claim,
    ...(base.wasOutside === true || other.wasOutside === true ? { wasOutside: true as const } : {}),
    // Findings joined into one entry count as confirmed only when each of them was.
    verified: base.verified && other.verified,
    lens: LENS_WEIGHT(other.lens) > LENS_WEIGHT(base.lens) ? other.lens : base.lens,
  }
  // Findings joined into one entry stay set aside only when every one of them was set aside by the same note.
  if (base.asideNote === undefined || base.asideNote !== other.asideNote) delete joined.asideNote
  return joined
}

/** The settings of the repository that decide which dropped findings and lowered nits held an approval. */
export type HoldSettings = {
  refutedHoldsApproval?: unknown
  loweredHoldsApproval?: unknown
}

/** The fingerprint a stored finding has among the findings that hold an approval (the same one `earlierFindingsOf` gives it). */
export function keyOfKept(kept: StoredReviewRecord['findings'][number]): string {
  const category = CATEGORIES.find((candidate) => candidate === kept.category) ?? FALLBACK_CATEGORY
  const [first = ''] = kept.text.split('\n')
  return fingerprintOf(kept.file, category, line(first, FALLBACK_TITLE))
}

/**
 * The earlier findings of the newest review record: every finding that held the approval in that review. Two findings
 * with one fingerprint are one entry only when the record shows them linked (the examiner's `sameAs`, or one group) or
 * their bodies are the same; otherwise they stay separate, so each needs its own cited fix. That is the
 * findings above a nit that stood, the questions, the findings the verifier refuted when `refuted_holds_approval` says a
 * refuted one still holds (the publication policy's own rule), and the nits a correction lowered when
 * `lowered_holds_approval` says they hold (it does unless it is false). Most severe first. A fingerprint can be listed more than once, when two findings with it have different bodies. The owner's dismissals
 * are not applied here (see `splitDismissedEarlier`), so the findings view can still list a dismissed finding.
 */
export function earlierFindingsOf(
  record:
    (Pick<StoredReviewRecord, 'findings'> & Partial<Pick<StoredReviewRecord, 'coverage'>>) | null,
  settings: HoldSettings = {},
): EarlierFinding[] {
  if (record === null) return []
  const deleted = new Set((record.coverage?.deleted ?? []).map(comparablePath))
  // Only a record that says its verdicts are kept as they were can vouch for a stored `confirmed`.
  const verdictsKept = record.coverage?.verdictsKept === true
  const candidates: Candidate[] = []
  for (const kept of record.findings) {
    // A severity or category this version does not know is kept at the heaviest weight, never dropped.
    const severity = SEVERITIES.find((candidate) => candidate === kept.severity) ?? HEAVIEST
    const kind = kindOf(kept, severity, settings)
    if (kind === null) continue
    const category =
      CATEGORIES.find((candidate) => candidate === kept.category) ?? FALLBACK_CATEGORY
    const [first = '', ...rest] = kept.text.split('\n')
    const title = line(first, FALLBACK_TITLE)
    const key = fingerprintOf(kept.file, category, title)
    const earlier: EarlierFinding = {
      id: '',
      key,
      severity,
      category,
      path: kept.file,
      ...outsideOf(kept.outside),
      ...(kept.wasOutside === true || kept.outside !== undefined
        ? { wasOutside: true as const }
        : {}),
      title,
      body: prose(rest.join('\n').trim() === '' ? first : rest.join('\n').trim(), FALLBACK_BODY),
      lens: FINDING_LENSES.find((candidate) => candidate === kept.lens) ?? 'correctness',
      claim: kept.claim === true,
      verified: verdictsKept && kept.verdict === 'confirmed',
      kind,
      deletedBefore: deleted.has(comparablePath(kept.file)),
      ...(kept.noteAside === undefined ? {} : { asideNote: kept.noteAside }),
    }
    const seen = candidates.find(
      (candidate) => candidate.earlier.key === key && joins(candidate, kept, earlier.body),
    )
    if (seen === undefined) {
      candidates.push({
        earlier,
        ids: new Set([kept.id]),
        sameAs: new Set(kept.sameAs === undefined ? [] : [kept.sameAs]),
      })
      continue
    }
    seen.earlier = merged(seen.earlier, earlier)
    seen.ids.add(kept.id)
    if (kept.sameAs !== undefined) seen.sameAs.add(kept.sameAs)
  }
  return candidates
    .map((candidate) => ({ ...candidate.earlier, storedIds: [...candidate.ids] }))
    .sort(
      (a, b) =>
        SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity) ||
        KIND_RANK[b.kind] - KIND_RANK[a.kind],
    )
    .map((finding, index) => ({ ...finding, id: `E${index + 1}` }))
}

/** How a stored finding held the approval, or null when it did not. */
function kindOf(
  kept: StoredReviewRecord['findings'][number],
  severity: Severity,
  settings: HoldSettings,
): EarlierKind | null {
  if (kept.kept) {
    if (isAboveNit(severity)) return 'blocking'
    // A record from before `lowered` was kept has no such field: its nit may have been lowered, so it holds when the setting does.
    return kept.lowered !== false && loweredNitsHold(settings.loweredHoldsApproval)
      ? 'lowered'
      : null
  }
  if (!isAboveNit(severity)) return null
  if (kept.verdict === 'unsure') return 'question'
  if (kept.verdict !== 'refuted') return null
  const holds = kept.lens !== 'trace' || refutedTraceHolds(settings.refutedHoldsApproval)
  return holds ? 'refuted' : null
}

/** What the follow-up pass is shown of each earlier finding. */
export const forFollowup = (earlier: readonly EarlierFinding[]): EarlierForPrompt[] =>
  earlier.map(({ id, severity, category, path, title, body, outside }) => ({
    id,
    severity,
    category,
    path,
    title,
    body,
    ...(outside === undefined ? {} : { file: outsideFileNote(outside) }),
  }))

/** The earlier findings the follow-up pass is asked about: the most severe ones, up to the cap. */
export const askedOf = (earlier: readonly EarlierFinding[]): EarlierFinding[] =>
  earlier.slice(0, MAX_EARLIER_ASKED)

/** A citation as it is kept and shown: one clean line, cut short. */
export function citedText(text: string): string {
  const flat = [...text.replace(/\s+/g, ' ').trim()].slice(0, MAX_CITED_SHOWN).join('')
  const done = scrubText(flat, 'line')
  return done === null ? '' : done.text
}

/** What the diff says became of a path since the earlier review's file was named. */
export type PathFate =
  | { kind: 'there' }
  /** The diff deletes it and gives no new name. */
  | { kind: 'deleted' }
  /** The diff renames it; the finding follows the new path. */
  | { kind: 'renamed'; to: string }

export function fateOf(diff: ParsedDiff, path: string): PathFate {
  const away = findRenamedAway(diff, path)
  if (away !== undefined) return { kind: 'renamed', to: away.path }
  return findDiffFile(diff, path)?.status === 'deleted' ? { kind: 'deleted' } : { kind: 'there' }
}

const LOCATION_SUFFIX = /:\d+(?:[-:]\d+)*$/
const TRAILING_PUNCTUATION = /[.,;:!?]+$/

/** Whether a citation names a path the follow-up pass opened: a word of it, less a trailing line number, is one. */
function namesOpened(cited: string, opened: ReadonlySet<string>): boolean {
  for (const word of cited.split(/[\s"'`()[\]{},;]+/)) {
    const path = word
      .replace(TRAILING_PUNCTUATION, '')
      .replace(LOCATION_SUFFIX, '')
      .replace(/[.:]+$/, '')
    if (path !== '' && opened.has(comparablePath(path))) return true
  }
  return false
}

/**
 * Whether a `fixed` answer with this citation may stand. `opened` holds the files (comparable paths) a Read of the
 * follow-up pass opened, whole or in part. A finding on a path the diff deletes may be cleared without opening it,
 * unless the earlier review already saw that path deleted; any other needs its own path (or the path it was renamed to) opened, and a citation that names a path the pass opened.
 */
export function fixStands(input: {
  path: string
  cited: string
  opened: ReadonlySet<string>
  fate: PathFate
  /** The earlier review already listed the path as deleted. */
  deletedBefore?: boolean
  /** The finding was outside the diff: something claimed to be in the file was missing, which deleting it does not supply. */
  wasOutside?: boolean
  /** The commit being reviewed has no file of the finding's name (its new name, for a rename). */
  missing?: boolean
}): boolean {
  if (input.cited === '') return false
  if (input.wasOutside === true && (input.fate.kind === 'deleted' || input.missing === true)) {
    return false
  }
  if (input.fate.kind === 'deleted' && input.deletedBefore !== true) return true
  const own = input.fate.kind === 'renamed' ? input.fate.to : input.path
  return input.opened.has(comparablePath(own)) && namesOpened(input.cited, input.opened)
}

export type Settled = {
  entries: EarlierEntry[]
  /** The findings that are still there, as findings of this review: they join its blocking findings, questions, refuted findings or nits as they held before. */
  open: PanelFinding[]
}

/**
 * How each earlier finding stands. `answers` is null when the follow-up pass did not run or finished without a usable
 * answer, which leaves every finding open. `founded` says whether a `fixed` with that citation may stand for the finding
 * (see `fixStands`).
 */
export function settleEarlier(input: {
  earlier: readonly EarlierFinding[]
  answers: ReadonlyMap<string, FollowupAnswer> | null
  founded: (earlier: EarlierFinding, cited: string) => boolean
}): Settled {
  const settled: Settled = { entries: [], open: [] }
  for (const earlier of input.earlier) {
    const given = input.answers?.get(earlier.id)
    const cited = given === undefined ? '' : citedText(given.cited)
    let status: EarlierStatus = 'still'
    if (given?.answer === 'fixed' && cited !== '' && input.founded(earlier, cited)) status = 'fixed'
    else if (given?.answer === 'unsure' && earlier.kind === 'blocking') status = 'unsure'
    // An earlier question stays a question: the check never turns it into a blocking finding.
    if (status === 'still' && earlier.kind === 'question') status = 'unsure'
    settled.entries.push({
      key: earlier.key,
      title: earlier.title,
      path: earlier.path,
      severity: earlier.severity,
      status,
      cited,
    })
    if (status !== 'fixed') settled.open.push(carriedFinding(earlier, status === 'unsure'))
  }
  return settled
}

/** The earlier finding as a finding of this review: at its earlier severity, in the body's list, not inline (its line has moved). */
export function carriedFinding(earlier: EarlierFinding, question: boolean): PanelFinding {
  const verdict =
    question || earlier.kind === 'question'
      ? 'unsure'
      : earlier.kind === 'refuted'
        ? 'refuted'
        : earlier.verified
          ? 'confirmed'
          : 'unverified'
  return {
    id: earlier.id,
    severity: earlier.severity,
    category: earlier.category,
    path: earlier.path,
    ...outsideOf(earlier.outside),
    ...(earlier.wasOutside === true ? { wasOutside: true as const } : {}),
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
    verdict,
    verifierReason: '',
    split: false,
    lowered: earlier.kind === 'lowered',
    tiebreak: null,
  }
}

const fingerprintOfFinding = (finding: PanelFinding): string =>
  fingerprintOf(finding.path, finding.category, finding.title)

export type ReviewLists = {
  blocking: PanelFinding[]
  dropped: PanelFinding[]
  nits: PanelFinding[]
}

/**
 * Adds the open earlier findings to this review's lists, each where it held before: a standing finding in `blocking`,
 * a question or a refuted one that still holds in `dropped`, a lowered nit in `nits`. One that reports the same thing
 * as a blocking finding of this review (the same fingerprint and the same body: a carried finding is never linked to
 * a new one by the cross-examination, and another problem under the same title must keep its own entry) is folded into it: the entry keeps the higher severity, and the kind of weight (a
 * security or an intent finding, an unmet claim) the earlier one had, so folding never lowers what the mode sees.
 */
export function carryEarlier(settled: Settled, lists: ReviewLists): ReviewLists {
  const out: ReviewLists = {
    blocking: [...lists.blocking],
    dropped: [...lists.dropped],
    nits: [...lists.nits],
  }
  for (const earlier of settled.open) {
    const same = out.blocking.find(
      (finding) =>
        fingerprintOfFinding(finding) === fingerprintOfFinding(earlier) &&
        bodyWords(finding.body) === bodyWords(earlier.body),
    )
    if (same === undefined) {
      // A standing finding stays in `blocking` whether or not the verifier confirmed it: that is where it held before.
      const into = !isAboveNit(earlier.severity)
        ? out.nits
        : earlier.verdict === 'confirmed' || earlier.verdict === 'unverified'
          ? out.blocking
          : out.dropped
      into.push(earlier)
      continue
    }
    if (SEVERITIES.indexOf(earlier.severity) > SEVERITIES.indexOf(same.severity)) {
      same.severity = earlier.severity
    }
    if (earlier.claim === true) same.claim = true
    if (earlier.wasOutside === true) same.wasOutside = true
    if (earlier.lens === 'security' || earlier.lens === 'intent') same.lens = earlier.lens
  }
  return out
}

/** What the owner's live dismissal of a fingerprint says about the finding they dismissed. */
export type DismissedFacts = {
  /** When the owner dismissed it. */
  at: number
  /** The severity the dismissed finding had. */
  severity: Severity
  /** It was a security finding (security category or lens). */
  security: boolean
}

/**
 * Whether a dismissal reaches a finding with its fingerprint: only when the finding is not rated higher than the one
 * dismissed and is not a security finding unless the dismissed one was. Otherwise the answer says what went up.
 */
export function dismissalReach(
  dismissal: Pick<DismissedFacts, 'severity' | 'security'>,
  finding: { severity: Severity; security: boolean },
): 'covers' | 'severity' | 'security' {
  if (SEVERITIES.indexOf(finding.severity) > SEVERITIES.indexOf(dismissal.severity))
    return 'severity'
  return finding.security && !dismissal.security ? 'security' : 'covers'
}

export const HELD_OF_KIND: Record<EarlierKind, DismissedFinding['held']> = {
  blocking: 'blocking',
  question: 'dropped',
  refuted: 'dropped',
  lowered: 'nit',
}

/**
 * Splits the earlier findings into the ones the follow-up pass is asked about and the ones the owner dismissed that the
 * dismissal still reaches. The dismissed ones are not asked about and hold nothing; they come back as findings of this
 * review, set aside, so the record the review leaves keeps them whether or not the review reports them again, and
 * undoing the dismissal makes them hold at the next review. A finding rated higher than the dismissed one stays open.
 */
export function splitDismissedEarlier(
  earlier: readonly EarlierFinding[],
  dismissed: ReadonlyMap<string, DismissedFacts> | undefined,
): { open: EarlierFinding[]; aside: DismissedFinding[] } {
  const open: EarlierFinding[] = []
  const aside: DismissedFinding[] = []
  for (const finding of earlier) {
    const facts = dismissed?.get(finding.key)
    const reaches =
      facts !== undefined &&
      dismissalReach(facts, {
        severity: finding.severity,
        security: isSecurityFinding(finding.category, finding.lens),
      }) === 'covers'
    if (facts === undefined || !reaches) {
      open.push(finding)
      continue
    }
    aside.push({
      finding: { ...carriedFinding(finding, false), id: `D${aside.length + 1}` },
      held: HELD_OF_KIND[finding.kind],
      at: facts.at,
    })
  }
  return { open: open.map((finding, index) => ({ ...finding, id: `E${index + 1}` })), aside }
}

/**
 * The dismissed earlier findings that this review did not meet again: one is left out only when a finding already in
 * the lists or set aside has its fingerprint and its body, so the record keeps each once. A finding with the same title
 * and another body (a nit, a lowered nit that does not hold, a different problem) is not the same finding, and the
 * dismissed one stays in the record, so undoing the dismissal makes it hold at the next review.
 */
export function unmetDismissedEarlier<T extends { finding: PanelFinding }>(
  aside: readonly T[],
  lists: ReviewLists,
  already: readonly { finding: PanelFinding }[],
): T[] {
  const sameThing = (a: PanelFinding, b: PanelFinding): boolean =>
    fingerprintOfFinding(a) === fingerprintOfFinding(b) && bodyWords(a.body) === bodyWords(b.body)
  const seen = [
    ...lists.blocking,
    ...lists.dropped,
    ...lists.nits,
    ...already.map((one) => one.finding),
  ]
  return aside.filter((one) => !seen.some((finding) => sameThing(finding, one.finding)))
}

/**
 * The groups again after findings were set aside: a group whose only blocking members were set aside no longer blocks
 * (it is `dropped` when every member is a dropped finding, `clear` otherwise).
 */
export function restatusGroups(
  groups: readonly FindingGroup[],
  lists: Pick<ReviewLists, 'blocking' | 'dropped'>,
): FindingGroup[] {
  const standing = new Set(lists.blocking.map((finding) => finding.id))
  const parked = new Set(lists.dropped.map((finding) => finding.id))
  return groups.map((group) =>
    group.status !== 'blocking' || group.members.some((id) => standing.has(id))
      ? group
      : { ...group, status: group.members.every((id) => parked.has(id)) ? 'dropped' : 'clear' },
  )
}

/**
 * Walks the three lists of a review, each finding with where it stands. A finding is taken out of its list when
 * `holds` says it holds an approval there and `take` accepts it (`take` is where the caller records what it took).
 */
export function filterLists(
  lists: ReviewLists,
  holds: (finding: PanelFinding, held: DismissedFinding['held']) => boolean,
  take: (finding: PanelFinding, held: DismissedFinding['held']) => boolean,
): ReviewLists {
  const keep = (list: readonly PanelFinding[], held: DismissedFinding['held']): PanelFinding[] =>
    list.filter((finding) => !(holds(finding, held) && take(finding, held)))
  return {
    blocking: keep(lists.blocking, 'blocking'),
    dropped: keep(lists.dropped, 'dropped'),
    nits: keep(lists.nits, 'nit'),
  }
}

/**
 * Takes out of the lists the findings whose fingerprint the owner dismissed on this pull request and whose dismissal
 * reaches them (`dismissed` maps a fingerprint to what was dismissed): a standing finding, a refuted or question finding
 * that holds, and a nit the correction lowered (the ones that can hold an approval). They no longer hold it; they are
 * returned with where they stood, so the review still lists them as dismissed and the record keeps them. A finding the
 * dismissal does not reach (rated higher, or a security finding the dismissed one was not) stays in its list and is
 * returned in `raised`.
 */
export function setAsideDismissed(
  lists: ReviewLists,
  dismissed: ReadonlyMap<string, DismissedFacts> | undefined,
): { lists: ReviewLists; aside: DismissedFinding[]; raised: RaisedDismissal[] } {
  if (dismissed === undefined || dismissed.size === 0) return { lists, aside: [], raised: [] }
  const aside: DismissedFinding[] = []
  const raised: RaisedDismissal[] = []
  const kept = filterLists(
    lists,
    (finding, held) => held !== 'nit' || finding.lowered === true,
    (finding, held) => {
      const facts = dismissed.get(fingerprintOfFinding(finding))
      if (facts === undefined) return false
      const reach = dismissalReach(facts, {
        severity: finding.severity,
        security: isSecurityFinding(finding.category, finding.lens),
      })
      if (reach === 'covers') {
        aside.push({ finding, held, at: facts.at })
        return true
      }
      raised.push({ finding, at: facts.at, why: reach, was: facts.severity })
      return false
    },
  )
  return { lists: kept, aside, raised }
}
