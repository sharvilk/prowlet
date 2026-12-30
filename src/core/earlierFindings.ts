// The earlier findings of a pull request: what a review checks before it says anything new.
//
//   newest review record of the pull request ──earlierFindingsOf──► EarlierFinding[]   (every finding that held the approval)
//        │
//        ▼  joinLinkedEarlier: findings the record links as one problem become one entry, asked about once
//        │
//        ▼  the follow-up pass (panel.ts) answers the most severe ones at the commit being reviewed: fixed (cited), still, unsure
//   settleEarlier ──► entries (how each one stands) + the findings that stay open
//        │
//        ▼  carryEarlier: a finding that stays open joins this review's blocking findings, questions, holding refuted
//           findings or lowered nits (as it held before), folded into a finding of this review that reports the same thing
//
// A finding is cleared only by a `fixed` answer that cites a path the pass opened, for a finding whose own file (or the
// file it was renamed to) the pass opened, or whose file the diff shows deleted. A serious one also needs something to
// have changed since it was raised (`sinceRaised`). Otherwise it is carried: a missing
// answer, an answer with nothing cited, a finding the pass never mentioned or was never asked about, and a pass that
// gives no usable answer all leave it open. A finding the pass says is one problem with a new finding is linked to
// it (linkEarlier), so it counts once; a new finding takes in one earlier finding at most. A hard failure of the pass ends the review with no record, so the earlier
// record stays the newest. Pure code: the pass itself is in panel.ts.

import type { OutsideDiff } from './outsideDiff.js'
import { outsideFileNote, outsideOf } from './outsideDiff.js'
import type { EarlierForPrompt } from './prompts.js'
import { comparablePath, findDiffFile, findRenamedAway } from './diffParse.js'
import type { ParsedDiff } from './diffParse.js'
import {
  CATEGORIES,
  LIMITS,
  NO_SIGNALS,
  SEVERITIES,
  isAboveNit,
  isSecurityFinding,
  scrubText,
} from './findings.js'
import type { Category, MustFix, Severity } from './findings.js'
import { linkedSets } from './linkedSets.js'
import type { SamePair } from './linkedSets.js'
import type { FollowupAnswer } from './passOutput.js'
import type {
  DismissedFinding,
  EarlierEntry,
  EarlierStatus,
  FindingGroup,
  LensName,
  PanelFinding,
  Raised,
  RaisedDismissal,
  FixedCounts,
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
  /** The one sentence that says what to change, when that review kept one. Of two findings joined into one, only the kept one's. */
  fix?: string
  lens: LensName
  /** It said the change does not do what the pull request claims. */
  claim: boolean
  /** The verifier confirmed it when it was written: its stored verdict is `confirmed` in a record that says its verdicts are kept as they were. False for one never put to the verifier, one the verifier was unsure of or refuted, and any finding of a record made before that was said (it may have been relabelled `confirmed` without the verifier). */
  verified: boolean
  kind: EarlierKind
  /** The earlier review already listed this path as deleted, so a deletion now is not a fix of it. */
  deletedBefore: boolean
  /** Where it was first raised; absent when no record says, and then a serious finding is never cleared. */
  raised?: Raised
  /** The id of the owner's note that set this finding aside in that review, when one did. */
  asideNote?: string
  /** Its "must this be fixed before merging?" answer; absent when no record holds one. */
  mustFix?: MustFix
  /** The title or description named its risk as accepted; see `Finding.acceptedInText`. */
  acceptedInText?: { text: string }
  /** The ids the review record stored for the findings this entry stands for (more than one when findings were joined), in record order. */
  storedIds?: readonly string[]
  /**
   * Set when the record links findings with different titles as one problem (`joinLinkedEarlier`): each of them as it
   * stood, the first one first. The entry is asked about once, and each part is carried as its own finding, linked to
   * the first, so the record keeps every title, file and fingerprint and the posted review folds them again.
   */
  parts?: readonly EarlierFinding[]
}

/** The findings an entry stands for: its parts, or itself. */
export const partsOf = (earlier: EarlierFinding): readonly EarlierFinding[] =>
  earlier.parts ?? [earlier]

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

/** A stored fix read again as it may be shown; absent when the record has none that can be. */
function storedFix(fix: unknown): { fix?: string } {
  const text = typeof fix === 'string' ? (scrubText(fix, 'line')?.text ?? '') : ''
  return text === '' || text.length > LIMITS.fix ? {} : { fix: text }
}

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
  // Findings joined into one entry count as accepted only when each of them was.
  if (other.acceptedInText === undefined) delete joined.acceptedInText
  const answer = joinedAnswer(base.mustFix, other.mustFix)
  if (answer === undefined) delete joined.mustFix
  else joined.mustFix = answer
  return joined
}

/** The answer of two records of one finding: "fix it first" from either, "it can follow" only from both. */
function joinedAnswer(a: MustFix | undefined, b: MustFix | undefined): MustFix | undefined {
  if (a?.must === true) return a
  if (b?.must === true) return b
  if (a === undefined || b === undefined) return undefined
  // Of two "no", one that does not say what it was given for is taken as out of date, for both.
  return a.at === undefined ? a : b.at === undefined ? b : a
}

/** The settings of the repository that decide which dropped findings and lowered nits held an approval. */
export type HoldSettings = {
  refutedHoldsApproval?: unknown
  loweredHoldsApproval?: unknown
  approvalMode?: unknown
}

/** The fingerprint a stored finding has among the findings that hold an approval (the same one `earlierFindingsOf` gives it). */
export function keyOfKept(
  kept: Pick<StoredReviewRecord['findings'][number], 'file' | 'category' | 'text'>,
): string {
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
 * `lowered_holds_approval` says they hold (only when it is true). Most severe first. A fingerprint can be listed more than once, when two findings with it have different bodies. The owner's dismissals
 * are not applied here (see `splitDismissedEarlier`), so the findings view can still list a dismissed finding.
 */
type EarlierRecord = Pick<StoredReviewRecord, 'findings'> &
  Partial<Pick<StoredReviewRecord, 'coverage' | 'headSha'>>

const COMMIT_ID = /^[0-9a-f]{40}$/

/**
 * Where a stored finding was first raised. A record made before this was kept does not say: then the oldest record of
 * the pull request that has a finding with its fingerprint does, and failing that the record it was read from.
 */
function raisedOf(
  kept: StoredReviewRecord['findings'][number],
  record: EarlierRecord,
  history: readonly EarlierRecord[],
): Raised | undefined {
  if (COMMIT_ID.test(kept.raised?.head ?? '')) return kept.raised
  const key = keyOfKept(kept)
  let from = record
  let found = kept
  // `history` is newest first.
  for (const older of [...history].reverse()) {
    const same = older.findings.find((candidate) => keyOfKept(candidate) === key)
    if (same === undefined) continue
    from = older
    found = same
    break
  }
  if (COMMIT_ID.test(found.raised?.head ?? '')) return found.raised
  if (from.headSha === undefined) return undefined
  const text = from.coverage?.textHash
  return { head: from.headSha, ...(text === undefined ? {} : { text }) }
}

/**
 * The "must_fix" a record holds; a record without one, or with something else there, gives no answer. A "yes" that does
 * not say what it was given for was given for its record's commit; a "no" that does not is taken as out of date.
 */
function storedAnswer(stored: unknown, record: EarlierRecord): { mustFix?: MustFix } {
  if (typeof stored !== 'object' || stored === null) return {}
  const { must, why, at } = stored as Record<string, unknown>
  if (typeof must !== 'boolean') return {}
  const mark = markOf(at) ?? (must ? markOf(reviewedAt(record)) : undefined)
  return {
    mustFix: {
      must,
      why: typeof why === 'string' ? line(why, '') : '',
      ...(mark === undefined ? {} : { at: mark }),
    },
  }
}

/** The mark a record holds that the pull request's text named the risk as accepted; anything else is none. */
function storedAccepted(stored: unknown): { acceptedInText?: { text: string } } {
  const text = (stored as { text?: unknown } | null | undefined)?.text
  return typeof text === 'string' ? { acceptedInText: { text } } : {}
}

const reviewedAt = (record: EarlierRecord): unknown => ({
  head: record.headSha,
  text: record.coverage?.textHash,
})

function markOf(value: unknown): Raised | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { head, text } = value as Record<string, unknown>
  if (typeof head !== 'string' || !COMMIT_ID.test(head)) return undefined
  return { head, ...(typeof text === 'string' ? { text } : {}) }
}

export function earlierFindingsOf(
  record: EarlierRecord | null,
  settings: HoldSettings = {},
  /** Every review record of the pull request, newest first. */
  history: readonly EarlierRecord[] = [],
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
    const raised = raisedOf(kept, record, history)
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
      ...storedFix(kept.fix),
      lens: FINDING_LENSES.find((candidate) => candidate === kept.lens) ?? 'correctness',
      claim: kept.claim === true,
      verified: verdictsKept && kept.verdict === 'confirmed',
      kind,
      deletedBefore: deleted.has(comparablePath(kept.file)),
      ...(raised === undefined ? {} : { raised }),
      ...(kept.noteAside === undefined ? {} : { asideNote: kept.noteAside }),
      ...storedAnswer(kept.mustFix, record),
      ...storedAccepted(kept.acceptedInText),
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
    // A record from before `lowered` was kept has no such field: its nit may have been lowered, so it holds where the repository's setting says lowered ones do.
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

const lensOfSet = (set: readonly { lens: LensName }[], own: LensName): LensName => {
  if (set.some((one) => one.lens === 'security')) return 'security'
  return set.some((one) => one.lens === 'intent') ? 'intent' : own
}

/** Where a kind is shown, best first: the order the fold keeps one member of a set by. */
const KIND_SECTION: Record<EarlierKind, number> = {
  blocking: 0,
  question: 1,
  lowered: 2,
  refuted: 3,
}

const bySeverityThenKind = (a: EarlierFinding, b: EarlierFinding): number =>
  SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity) ||
  KIND_RANK[b.kind] - KIND_RANK[a.kind]

/** One entry for the findings of one problem: the highest severity and the firmest kind. Each part keeps its own lens, claim tag and verdict. */
function oneProblem(entries: readonly EarlierFinding[]): EarlierFinding {
  const [first, ...rest] = [...entries].sort(
    (a, b) => KIND_SECTION[a.kind] - KIND_SECTION[b.kind] || bySeverityThenKind(a, b),
  ) as [EarlierFinding, ...EarlierFinding[]]
  if (rest.length === 0) return first
  const parts = [first, ...rest]
  const firmest = [...parts].sort((a, b) => KIND_RANK[b.kind] - KIND_RANK[a.kind])[0]
  return {
    ...first,
    severity: [...parts].sort(bySeverityThenKind)[0]?.severity ?? first.severity,
    kind: firmest?.kind ?? first.kind,
    storedIds: parts.flatMap((part) => part.storedIds ?? []),
    parts,
  }
}

/**
 * Joins the earlier findings the record links as one problem, whatever their titles, by the rules posting folds by
 * (see linkedSets.ts). A chain may run through a finding that is not listed here (a plain nit, a dismissed one). Call
 * it after the owner's dismissals and notes are taken out, so a problem is set aside only finding by finding: what is
 * left of it still holds.
 */
export function joinLinkedEarlier(
  earlier: readonly EarlierFinding[],
  record: Pick<StoredReviewRecord, 'findings'> | null,
): EarlierFinding[] {
  const stored = (record?.findings ?? []).map((kept) => {
    const severity = SEVERITIES.find((candidate) => candidate === kept.severity) ?? HEAVIEST
    const section = kept.kept ? (isAboveNit(severity) ? 0 : 2) : kept.verdict === 'unsure' ? 1 : 3
    return {
      finding: { id: kept.id, severity, anchor: 'general' as const, line: null },
      section,
    }
  })
  const pairs: SamePair[] = (record?.findings ?? []).flatMap((kept) =>
    kept.sameAs === undefined ? [] : [[kept.id, kept.sameAs] as const],
  )
  const parent = earlier.map((_, index) => index)
  const root = (index: number): number => {
    let at = index
    while (parent[at] !== at) at = parent[at] as number
    return at
  }
  for (const set of linkedSets(stored, pairs)) {
    const ids = new Set(set.map((member) => member.finding.id))
    const holding = earlier.flatMap((entry, index) =>
      (entry.storedIds ?? []).some((id) => ids.has(id)) ? [index] : [],
    )
    for (const index of holding) parent[root(index)] = root(holding[0] as number)
  }
  const groups = new Map<number, EarlierFinding[]>()
  earlier.forEach((entry, index) => {
    groups.set(root(index), [...(groups.get(root(index)) ?? []), entry])
  })
  const joined = [...groups.values()].map(oneProblem).sort(bySeverityThenKind)
  // The other parts of a joined entry are numbered after the entries: each is a finding of its own when carried.
  let next = joined.length
  return joined.map((entry, index) => {
    const id = `E${index + 1}`
    if (entry.parts === undefined) return { ...entry, id }
    const parts = entry.parts.map((part, at) => ({ ...part, id: at === 0 ? id : `E${++next}` }))
    return { ...entry, id, parts }
  })
}

/** What the follow-up pass is shown of each earlier finding. */
export const forFollowup = (earlier: readonly EarlierFinding[]): EarlierForPrompt[] =>
  earlier.map(({ id, severity, category, path, title, body, fix, outside, parts }) => ({
    id,
    severity,
    category,
    path,
    title,
    body,
    ...(fix === undefined ? {} : { fix }),
    ...(outside === undefined ? {} : { file: outsideFileNote(outside) }),
    ...(parts === undefined
      ? {}
      : {
          also: parts.slice(1).map(({ severity, path, title, body, fix, outside }) => ({
            severity,
            path,
            title,
            body,
            ...(fix === undefined ? {} : { fix }),
            ...(outside === undefined ? {} : { file: outsideFileNote(outside) }),
          })),
        }),
  }))

const allAnswered = (earlier: EarlierFinding): boolean =>
  partsOf(earlier).every((part) => part.mustFix !== undefined)

/**
 * The earlier findings the follow-up pass is asked about: the most severe ones, up to the cap. Among equals, one that
 * nobody answered "must it be fixed first?" for comes first (one of linked findings is enough): with more findings than
 * the cap it would never be asked.
 */
export const askedOf = (earlier: readonly EarlierFinding[]): EarlierFinding[] =>
  [...earlier]
    .sort(
      (a, b) =>
        SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity) ||
        Number(allAnswered(a)) - Number(allAnswered(b)),
    )
    .slice(0, MAX_EARLIER_ASKED)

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

const OPENING_BRACKETS = /^[([{<]+/
const TRAILING_PUNCTUATION = '.,;:!?'
const CLOSING_MARKS = `)]}>${TRAILING_PUNCTUATION}`

// The two below read a word once, from its end: a pattern anchored at the end is tried again from every character, and
// the words are a model's, of any length.

/** `word` without the characters of `marks` at its end. */
function withoutEnd(word: string, marks: string): string {
  let end = word.length
  while (end > 0 && marks.includes(word.charAt(end - 1))) end--
  return word.slice(0, end)
}

/** `word` without a line or a range at its end: `:42`, `:42-44`, `:42:7`. */
function withoutLines(word: string): string {
  let at = word.length
  let end = word.length
  for (;;) {
    let digits = at
    while (digits > 0 && /\d/.test(word.charAt(digits - 1))) digits--
    const before = word.charAt(digits - 1)
    if (digits === at || digits === 0 || (before !== ':' && before !== '-'))
      return word.slice(0, end)
    at = digits - 1
    if (before === ':') end = at
  }
}

const withoutLocation = (word: string): string =>
  withoutEnd(withoutLines(withoutEnd(word, TRAILING_PUNCTUATION)), '.:')

/**
 * The words of a citation that may be paths. It is split twice: at brackets too, and keeping the brackets inside a
 * word, which some paths have (`app/[id]/page.tsx`).
 */
function pathWords(cited: string): string[] {
  const plain = cited.split(/[\s"'`()[\]{},;]+/).map(withoutLocation)
  const bracketed = cited
    .split(/[\s"'`,;]+/)
    .map((word) => withoutLocation(withoutEnd(word.replace(OPENING_BRACKETS, ''), CLOSING_MARKS)))
  return [...plain, ...bracketed].filter((word) => word !== '')
}

/**
 * The files the follow-up pass opened that a citation names: by their full path, or by the end of their path or their
 * name alone when that fits exactly one of the files the diff changes and the pass opened.
 */
function citedFiles(
  cited: string,
  opened: ReadonlySet<string>,
  changed: readonly string[],
): string[] {
  const known = new Set([...opened, ...changed.map(comparablePath)])
  return pathWords(cited).flatMap((word) => {
    const path = comparablePath(word)
    if (opened.has(path)) return [path]
    const fits = [...known].filter((file) => file === path || file.endsWith(`/${path}`))
    return fits.length === 1 && opened.has(fits[0] as string) ? [fits[0] as string] : []
  })
}

/**
 * Whether a `fixed` answer with this citation may stand. `opened` holds the files (comparable paths) a Read of the
 * follow-up pass opened, whole or in part. A finding on a path the diff deletes may be cleared without opening it,
 * unless the earlier review already saw that path deleted; any other needs its own path (or the path it was renamed to) opened, and a citation that names a file the pass opened (see `citedFiles`).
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
  /** The files the diff changes, which a shortened path must not be mistaken between. */
  changed?: readonly string[]
}): boolean {
  if (input.cited === '') return false
  if (input.wasOutside === true && (input.fate.kind === 'deleted' || input.missing === true)) {
    return false
  }
  if (input.fate.kind === 'deleted' && input.deletedBefore !== true) return true
  const own = input.fate.kind === 'renamed' ? input.fate.to : input.path
  return (
    input.opened.has(comparablePath(own)) &&
    citedFiles(input.cited, input.opened, input.changed ?? []).length > 0
  )
}

/** A finding about what the pull request says it does. */
const aboutText = (part: EarlierFinding): boolean => part.claim || part.lens === 'intent'

/**
 * A finding that a `fixed` clears only when something changed since it was raised. One that was outside the diff is
 * among them at every severity: what is posted about it says that it clears when its file is changed.
 */
export const isSerious = (part: EarlierFinding): boolean =>
  part.wasOutside === true ||
  part.severity === 'major' ||
  part.severity === 'blocker' ||
  isSecurityFinding(part.category, part.lens) ||
  aboutText(part)

export type SinceRaised = 'changed' | 'unchanged' | 'unread'

/**
 * Whether anything a `fixed` could rest on changed since a finding was raised: a file it names, a file the citation
 * names, or, for a finding about what the pull request says, the title or description. Always `changed` for a finding
 * that is not serious. Findings linked as one problem have one cause, so a cited fix in one of their files counts for each.
 * A finding that was outside the diff is stricter: its own file must have changed, because what is posted about
 * it says so, and neither another file nor a corrected description supplies what that file was missing.
 */
export function sinceRaised(input: {
  /** Look for a change whatever the finding is, not only for a serious one. */
  whatever?: boolean
  part: EarlierFinding
  cited: string
  opened: ReadonlySet<string>
  fate: PathFate
  /** The files the diff changes, as in `fixStands`. */
  diffPaths: readonly string[]
  /** The hash of the title and description as they are now. */
  textHash: string | undefined
  /** The paths git lists as changed since the finding was raised (comparable); null when it could not say. */
  changed: ReadonlySet<string> | null
}): SinceRaised {
  const { part, changed, textHash, fate } = input
  if (input.whatever !== true && !isSerious(part)) return 'changed'
  if (changed === null) return 'unread'
  const own = [part.path, ...(fate.kind === 'renamed' ? [fate.to] : [])].map(comparablePath)
  if (part.wasOutside === true) {
    return own.some((path) => changed.has(path)) ? 'changed' : 'unchanged'
  }
  const named = citedFiles(input.cited, input.opened, input.diffPaths)
  if ([...own, ...named].some((path) => changed.has(path))) return 'changed'
  const before = part.raised?.text
  const edited = before !== undefined && textHash !== undefined && before !== textHash
  return aboutText(part) && edited ? 'changed' : 'unchanged'
}

export type Settled = {
  entries: EarlierEntry[]
  /** The findings that are still there, as findings of this review: they join its blocking findings, questions, refuted findings or nits as they held before. */
  open: PanelFinding[]
  /** The open findings the follow-up pass called one problem with a finding of this review (`from` in `open`, `to` among the new ones); see `linkEarlier`. */
  links: EarlierLink[]
  /** The findings of this review that already took an earlier one in, filled by `carryEarlier`. */
  taken: string[]
}

export type EarlierLink = {
  from: string
  to: string
  /** Every file the earlier finding names. */
  paths: readonly string[]
}

/**
 * Whether what an answer was given for has changed: a file the finding names, or, for a finding about what the pull
 * request says, the title or description. `unread` when git could not say, or the text then or now is not known.
 */
export function sinceAnswered(input: {
  part: EarlierFinding
  fate: PathFate
  textHash: string | undefined
  /** The paths changed since the answer's commit (comparable); null when unknown. */
  changed: ReadonlySet<string> | null
}): SinceRaised {
  const { part, fate, textHash, changed } = input
  if (changed === null) return 'unread'
  const own = [part.path, ...(fate.kind === 'renamed' ? [fate.to] : [])].map(comparablePath)
  if (own.some((path) => changed.has(path))) return 'changed'
  if (!aboutText(part)) return 'unchanged'
  const before = part.mustFix?.at?.text
  if (before === undefined || textHash === undefined) return 'unread'
  return before === textHash ? 'unchanged' : 'changed'
}

/**
 * The "must this be fixed before merging?" answer of an earlier finding that is still open: an answer counts for the
 * code it was given for. A fresh "yes" always wins. A stored "yes" stays until a fresh "no" comes after a change. A
 * stored "no" that nobody repeats stays only while nothing changed. What cannot be read is no change for a "yes" and a
 * change for a "no".
 */
export function answerAfter(
  stored: MustFix | undefined,
  fresh: MustFix | undefined,
  since: () => SinceRaised,
): MustFix | undefined {
  if (fresh !== undefined) {
    if (fresh.must || stored?.must !== true) return fresh
    return since() === 'changed' ? fresh : stored
  }
  if (stored === undefined || stored.must) return stored
  return since() === 'unchanged' ? stored : undefined
}

/**
 * The accepted-risk mark of an earlier finding that is still open. Asked again, only the sentence this answer copied
 * counts; not asked, a mark stays while the title and description are the ones that held the sentence.
 */
function acceptedAfter(
  part: EarlierFinding,
  given: FollowupAnswer | undefined,
  input: { mark?: Raised; accepts?: (quote: string | undefined) => boolean },
): { text: string } | undefined {
  const now = input.mark?.text
  if (given !== undefined) {
    return input.accepts?.(given.acceptedQuote) === true ? { text: now ?? '' } : undefined
  }
  return now !== undefined && part.acceptedInText?.text === now ? part.acceptedInText : undefined
}

/**
 * How each earlier finding stands. `answers` is null when the follow-up pass did not run or finished without a usable
 * answer, which leaves every finding open. `founded` says whether a `fixed` with that citation, as the pass wrote it,
 * may stand for the finding (see `fixStands`).
 */
export function settleEarlier(input: {
  earlier: readonly EarlierFinding[]
  answers: ReadonlyMap<string, FollowupAnswer> | null
  founded: (earlier: EarlierFinding, cited: string) => boolean
  /** Whether what a part's stored answer was given for changed (`sinceAnswered`); absent means unknown. */
  answered?: (part: EarlierFinding) => SinceRaised
  /** The commit, and the title and description, a fresh answer is given for. */
  mark?: Raised
  /** Whether the sentence an answer copied names an accepted risk in the title or description (`namesAcceptedRisk`). */
  accepts?: (quote: string | undefined) => boolean
}): Settled {
  const settled: Settled = { entries: [], open: [], links: [], taken: [] }
  for (const earlier of input.earlier) {
    const given = input.answers?.get(earlier.id)
    const cited = given === undefined ? '' : citedText(given.cited)
    const parts = partsOf(earlier)
    let status: EarlierStatus = 'still'
    // A problem found in several places is fixed only when the fix stands for every one of them.
    if (
      given?.answer === 'fixed' &&
      cited !== '' &&
      parts.every((part) => input.founded(part, given.citedAsWritten ?? cited))
    )
      status = 'fixed'
    else if (given?.answer === 'unsure' && earlier.kind === 'blocking') status = 'unsure'
    // An earlier question stays a question: the check never turns it into a blocking finding.
    if (status === 'still' && earlier.kind === 'question') status = 'unsure'
    const alsoKeys = [...new Set(parts.map((part) => part.key))].filter(
      (key) => key !== earlier.key,
    )
    settled.entries.push({
      key: earlier.key,
      ...(alsoKeys.length === 0 ? {} : { alsoKeys }),
      title: earlier.title,
      path: earlier.path,
      severity: earlier.severity,
      status,
      cited,
    })
    if (status === 'fixed') continue
    for (const part of parts) {
      const carried = carriedFinding(part, status === 'unsure')
      const said = given?.mustFix
      const fresh =
        said === undefined || input.mark === undefined ? said : { ...said, at: input.mark }
      const answer = answerAfter(part.mustFix, fresh, () => input.answered?.(part) ?? 'unread')
      if (answer === undefined) delete carried.mustFix
      else carried.mustFix = answer
      const accepted = acceptedAfter(part, given, input)
      if (accepted === undefined) delete carried.acceptedInText
      else carried.acceptedInText = accepted
      // The parts are linked, not rewritten: posting folds them and weighs the entry as the heaviest of them.
      if (part.id !== earlier.id) carried.sameAs = earlier.id
      settled.open.push(carried)
    }
    // A question never joins a finding that stands, so only an answer of "still there" can link one.
    if (status === 'still' && given?.sameAs !== undefined) {
      settled.links.push({
        from: earlier.id,
        to: given.sameAs,
        paths: parts.map((part) => part.path),
      })
    }
  }
  return settled
}

/** Whether `path`, or the name the diff renamed it to, is `other`. */
function sameFile(diff: ParsedDiff, path: string, other: string): boolean {
  const fate = fateOf(diff, path)
  return [path, ...(fate.kind === 'renamed' ? [fate.to] : [])].some(
    (name) => comparablePath(name) === comparablePath(other),
  )
}

/**
 * Links an open earlier finding the follow-up pass matched to a new one, when that one still stands in `blocking` and is
 * in a file the earlier one names; the posted review then folds the two into one entry, which weighs as the heaviest of
 * them. Neither finding changes. A new finding takes in one earlier finding at most (the most severe that names it, then
 * the first), so a pass that calls many findings the same as one cannot make them count as one. Every other link does
 * nothing and its finding keeps its own entry.
 */
export function linkEarlier(
  lists: ReviewLists,
  settled: Pick<Settled, 'links' | 'taken'>,
  diff: ParsedDiff,
): void {
  const all = [...lists.blocking, ...lists.dropped, ...lists.nits]
  const taken = new Set(settled.taken)
  // The links are in the order of the earlier findings, most severe first, so the first one to a finding wins.
  for (const { from, to, paths } of settled.links) {
    const target = lists.blocking.find((finding) => finding.id === to)
    const source = all.find((finding) => finding.id === from)
    if (target === undefined || source === undefined || taken.has(to)) continue
    if (!paths.some((path) => sameFile(diff, path, target.path))) continue
    source.sameAs = to
    taken.add(to)
  }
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
    ...(earlier.fix === undefined ? {} : { fix: earlier.fix }),
    evidence: null,
    suggestion: null,
    ...(earlier.claim ? { claim: true } : {}),
    ...(earlier.mustFix === undefined ? {} : { mustFix: earlier.mustFix }),
    ...(earlier.acceptedInText === undefined ? {} : { acceptedInText: earlier.acceptedInText }),
    anchor: 'general',
    ...(earlier.raised === undefined ? {} : { raised: earlier.raised }),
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

/**
 * Counts what became of the "fixed" answers, one per earlier finding. `first` and `final` are the answers of the first
 * try and after the second; `accepted` says whether the final citation stands; `notOpened` whether a file the finding
 * names was left unopened.
 */
export function countFixed(input: {
  asked: readonly EarlierFinding[]
  first: ReadonlyMap<string, FollowupAnswer>
  final: ReadonlyMap<string, FollowupAnswer>
  askedAgain: number
  accepted: (earlier: EarlierFinding, cited: string) => boolean
  notOpened: (earlier: EarlierFinding) => boolean
  /** The same for the first try's Reads alone. */
  notOpenedAtFirst: (earlier: EarlierFinding) => boolean
  /** For a citation that stands: whether something changed since the finding was raised. */
  since: (earlier: EarlierFinding, cited: string) => SinceRaised
}): FixedCounts {
  const counts: FixedCounts = {
    answeredFixed: 0,
    accepted: 0,
    noFileOpened: 0,
    nothingCited: 0,
    contradicted: 0,
    askedAgain: input.askedAgain,
    unchanged: 0,
    headUnread: 0,
  }
  for (const earlier of input.asked) {
    const first = input.first.get(earlier.id)
    const final = input.final.get(earlier.id)
    const contradicted = first?.contradicted === true || final?.contradicted === true
    if (first?.answer !== 'fixed' && final?.answer !== 'fixed' && !contradicted) continue
    counts.answeredFixed++
    const cited = final === undefined ? '' : citedText(final.cited)
    if (
      final?.answer === 'fixed' &&
      cited !== '' &&
      input.accepted(earlier, final.citedAsWritten ?? cited)
    ) {
      const since = input.since(earlier, final.citedAsWritten ?? cited)
      if (since === 'changed') counts.accepted++
      else if (since === 'unchanged') counts.unchanged++
      else counts.headUnread++
    } else if (contradicted) counts.contradicted++
    // Only a second try changes an answer: the first one is counted for why it was asked again.
    else if (first?.answer === 'fixed' && final?.answer !== 'fixed') {
      if (input.notOpenedAtFirst(earlier)) counts.noFileOpened++
      else counts.nothingCited++
    } else if (cited !== '' && input.notOpened(earlier)) counts.noFileOpened++
    else counts.nothingCited++
  }
  return counts
}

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
  // A finding folded into an identical new one here takes its parts' links with it.
  const foldedInto = new Map<string, string>()
  for (const earlier of settled.open) {
    const to = earlier.sameAs === undefined ? undefined : foldedInto.get(earlier.sameAs)
    if (to !== undefined) earlier.sameAs = to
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
    foldedInto.set(earlier.id, same.id)
    settled.taken.push(same.id)
    if (SEVERITIES.indexOf(earlier.severity) > SEVERITIES.indexOf(same.severity)) {
      same.severity = earlier.severity
    }
    if (earlier.claim === true) same.claim = true
    if (earlier.wasOutside === true) same.wasOutside = true
    // "Fix it first" from either is kept, the new finding's before the earlier one's, since it was given for this commit;
    // else the one answer there is, in the same order.
    const answer =
      earlier.mustFix?.must === true && same.mustFix?.must !== true
        ? earlier.mustFix
        : (same.mustFix ?? earlier.mustFix)
    if (answer !== undefined) same.mustFix = answer
    // The same problem reported again was still first raised when the earlier one was.
    if (earlier.raised !== undefined) same.raised = earlier.raised
    same.lens = lensOfSet([same, earlier], same.lens)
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
