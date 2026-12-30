// A finding the owner dismissed: what the owner sees of the findings that hold a pull request's approval, and the
// pure rules behind a dismissal. Nothing here reads a store, a clock or GitHub.
//
//   newest review record ──earlierFindingsOf (nothing dismissed)──► every finding that holds the approval, E1, E2, ...
//        │                                                                 │ renamed F1, F2, ... (stable for that record)
//        ▼                                                                 ▼
//   dismissals of the pull request (live ones, by fingerprint) ──► holdingFindingsOf ──► HoldingFinding[] (each with its dismissal, if any)
//
// A dismissal is for one fingerprint of one pull request, and it remembers the severity of the finding dismissed and
// whether it was a security finding. While it is live, the earlier findings leave a finding it reaches out and a finding of
// a later review with the same fingerprint does not hold the approval (it is still posted, as dismissed); a finding rated
// higher than the one dismissed, or a security finding the dismissed one was not, is not reached and holds as usual.
// Undoing it (`revokedAt` set) puts both back.

import type { OutsideDiff } from './outsideDiff.js'
import { outsideOf } from './outsideDiff.js'
import { dismissalReach, earlierFindingsOf, fingerprintOf } from './earlierFindings.js'
import type { ProwletConfig } from './config.js'
import type { EarlierFinding, EarlierKind, HoldSettings } from './earlierFindings.js'
import { LIMITS, claimQuestionHolds, isSecurityFinding, weighsAsSecurity } from './findings.js'
import { NOTE_ID_PATTERN } from './memory.js'
import { MUST_FIX_LIMIT } from './prompts.js'
import { approvalModeOf } from './publication-policy.js'
import type { ApprovalMode } from './watch-scope.js'
import { plainTitle, unescapeMarkdown } from './views.js'
import { postedViewOfRecord } from './postedFindings.js'
import type { Category, Severity } from './findings.js'
import type { DismissedFinding } from './panelResult.js'
import { cleanLine } from './notifyEvent.js'
import { redactHomePaths, redactSecrets } from './redact.js'
import { plainOf, readScan, stopLines } from './stopCard.js'
import type { StoredDismissal, StoredReviewRecord } from './watch-ports.js'
import { resolveRepo } from './watch-scope.js'

/** The most characters of an owner's reason that are kept. */
export const REASON_MAX = 300

/** A finding id as the owner types it: `F` (a holding finding) or `D` (a dismissal the newest record no longer shows) and a number. */
const FINDING_ID_TEXT = /^[FfDd][1-9][0-9]{0,3}$/

/** Whether text is shaped like a finding id. */
export const isFindingId = (text: string): boolean => FINDING_ID_TEXT.test(text)

const FINDING_ID = /^[Ff]([1-9][0-9]{0,3})$/

/**
 * A short code for a finding as the owner saw it (32-bit FNV-1a, 8 hex digits, over its fingerprint, severity and
 * security flag): what an action carries to say which finding the owner was looking at, so a finding re-rated or
 * flagged as security since refuses. It guards against a changed list, not against anyone.
 */
export function refOf(fingerprint: string, severity: Severity, security: boolean): string {
  const text = `${fingerprint}|${severity}|${security ? 'security' : 'plain'}`
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/** One finding that holds the approval in the newest review record, with the owner's dismissal of it when there is one. */
export type HoldingFinding = {
  /** `F1`, `F2`, ...: the position in that record's list of holding findings, most severe first. */
  id: string
  key: string
  severity: Severity
  category: Category
  path: string
  /** The diff of that review did not change the file. */
  outside?: OutsideDiff
  title: string
  /** The one sentence that says what to change, when the finding has one. */
  fix?: string
  kind: EarlierKind
  /** It is a security finding (security category or lens). */
  security: boolean
  /**
   * It is a plain minor question: rated minor, not from the security lens and not about whether the pull request does what
   * it says. An approval counts it as one minor toward the mode's limit; it does not hold the approval by itself.
   */
  countsAsMinor: boolean
  /** Set when it is to fix before merging, with the one sentence why (empty when there is none); null when it can follow, or the review did not say. */
  fixFirst: { why: string } | null
  /** Set when it, and every finding of its problem, was answered "it can follow" and holds nothing here. */
  canFollow?: true
  /** Set when its problem holds nothing here although not all of it was answered "it can follow" (`lenient`). */
  holdsNothing?: true
  /** `refOf` its fingerprint, severity and security flag. */
  ref: string
  /** The live dismissal that reaches this finding, or null. */
  dismissed: { reason: string; at: number } | null
  /** A live dismissal exists but does not reach it: this finding is rated higher than the one dismissed, or is a security finding the dismissed one was not. */
  raised: 'severity' | 'security' | null
  /** The id of the owner's note that set this finding aside in the newest review, or null. The finding is listed because it holds again once the note is removed. */
  setAsideByNote: string | null
  /** Set when the newest review posted no comment for it because it was already answered in the pull request. */
  answered?: true
  /** The ids the review record stored for the finding or findings this one stands for (`F5`, `F6`, ... in the order they were made). */
  storedIds: readonly string[]
  /** The ids of the other holding findings a dismissal of this one would also reach: the same title in the same file and category, rated the same or lower, with another body. */
  siblings: string[]
  /** The ids of the other holding findings the posted Comment shows as the same problem as this one (display only: each keeps its own number, rating and dismissal). */
  sameProblemWith: string[]
  /** The id of the first finding of the group when this is not the first one, else null. */
  sameProblemAs: string | null
  /** PRowlet's standing request for changes on the pull request rests on it (set by `findingsViewOf` from the request ledger; false here). */
  restsRequest: boolean
}

/** What a card says of a finding that holds nothing under the mode and was not answered "it can follow". */
export const HOLDS_NOTHING =
  'It does not hold the approval here: this repository approves with any number of minor findings.'

/** A review record as far as the owner's findings view reads it: what the page reads to show the same entries. */
export type ViewedRecord = Pick<StoredReviewRecord, 'findings' | 'createdAt' | 'postedKind'> &
  Partial<Pick<StoredReviewRecord, 'coverage'>>

/** The dismissals that stand: the ones not undone, by fingerprint. */
export function liveDismissals(all: readonly StoredDismissal[]): Map<string, StoredDismissal> {
  const live = new Map<string, StoredDismissal>()
  for (const entry of all)
    if (entry.revokedAt === null && !live.has(entry.fingerprint)) live.set(entry.fingerprint, entry)
  return live
}

/**
 * Whether an entry holds whatever "must it be fixed before merging?" was answered: a major, a blocker, a finding of the
 * security lens, a question of the security category about what the pull request says.
 */
const alwaysHolds = (finding: EarlierFinding): boolean =>
  finding.severity !== 'minor' ||
  weighsAsSecurity(finding.category, finding.lens, finding.severity) ||
  (finding.kind === 'question' && claimQuestionHolds(finding.category, finding.lens, finding.claim))

/** A standing finding or a question; a refuted or lowered one that holds is neither. */
const isStanding = (finding: EarlierFinding): boolean =>
  finding.kind === 'blocking' || finding.kind === 'question'

/**
 * Whether a holding finding is one to fix before merging. One the verifier refuted or lowered is not. Under `strict`
 * every standing finding is, as is one that always holds; any other minor is on a "yes", or when the review that kept it
 * recorded that nobody answered. A minor of a record made before the question was asked says nothing.
 */
function fixFirstOf(
  record: ViewedRecord,
  finding: EarlierFinding,
  mode: ApprovalMode,
): { why: string } | null {
  if (!isStanding(finding)) return null
  const answer = finding.mustFix
  if (answer?.must === true) return { why: answer.why }
  if (mode === 'strict' || alwaysHolds(finding)) return { why: '' }
  const ids = new Set(finding.storedIds ?? [])
  return record.findings.some((kept) => ids.has(kept.id) && kept.mustFix === null)
    ? { why: '' }
    : null
}

/** Whether a holding finding holds nothing under the mode: `lenient` carries any plain minor, `balanced` one answered "no". */
const followsUnder = (finding: EarlierFinding, mode: ApprovalMode): boolean =>
  mode !== 'strict' &&
  isStanding(finding) &&
  !alwaysHolds(finding) &&
  (mode === 'lenient' || finding.mustFix?.must === false)

/**
 * The findings that hold the approval in a pull request's newest review record, with their ids, most severe first.
 * A dismissed one stays in the list (with its dismissal), so the owner can see it and undo it, and keeps its id.
 */
export function holdingFindingsOf(
  record: ViewedRecord,
  settings: HoldSettings,
  dismissals: readonly StoredDismissal[],
  foldDuplicates?: boolean,
): HoldingFinding[] {
  const live = liveDismissals(dismissals)
  const mode = approvalModeOf(settings)
  const earlier = earlierFindingsOf(record, settings)
  const groups = problemGroupsOf(record, earlier, dismissals, foldDuplicates)
  /** A dismissed finding, or one a note set aside, holds nothing whatever its answer. */
  const heldBack = (finding: EarlierFinding): boolean => {
    const dismissal = live.get(finding.key)
    if (finding.asideNote !== undefined) return true
    const security = isSecurityFinding(finding.category, finding.lens)
    return (
      dismissal !== undefined &&
      dismissalReach(dismissal, { severity: finding.severity, security }) === 'covers'
    )
  }
  const own = earlier.map((finding) =>
    heldBack(finding) ? null : fixFirstOf(record, finding, mode),
  )
  /**
   * What the card says of a finding, read over its whole problem group, which the posted review shows as one entry:
   * it follows only when every standing member does, and is to fix first when any member is.
   */
  const standingIn = (index: number): number[] =>
    (groups[index] ?? [index]).filter((at) => {
      const member = earlier[at] as EarlierFinding
      return isStanding(member) && !heldBack(member)
    })
  const cardOf = (
    index: number,
  ): Pick<HoldingFinding, 'fixFirst' | 'canFollow' | 'holdsNothing'> => {
    const finding = earlier[index] as EarlierFinding
    if (heldBack(finding) || !isStanding(finding)) return { fixFirst: own[index] ?? null }
    const members = standingIn(index).map((at) => earlier[at] as EarlierFinding)
    if (members.every((member) => followsUnder(member, mode))) {
      const all = members.every((member) => member.mustFix?.must === false)
      return { fixFirst: null, ...(all ? { canFollow: true } : { holdsNothing: true }) }
    }
    const first = standingIn(index).find((at) => own[at] !== null)
    return { fixFirst: own[index] ?? (first === undefined ? null : (own[first] ?? null)) }
  }
  return earlier.map((finding, index) => {
    const group = groups[index] ?? [index]
    const others = group.filter((at) => at !== index).map((at) => `F${at + 1}`)
    const dismissal = live.get(finding.key)
    const security = isSecurityFinding(finding.category, finding.lens)
    const reach =
      dismissal === undefined
        ? 'covers'
        : dismissalReach(dismissal, { severity: finding.severity, security })
    return {
      id: `F${index + 1}`,
      storedIds: finding.storedIds ?? [],
      ...(record.findings.some(
        (kept) => kept.answered === true && finding.storedIds?.includes(kept.id) === true,
      )
        ? { answered: true as const }
        : {}),
      key: finding.key,
      severity: finding.severity,
      category: finding.category,
      path: finding.path,
      ...outsideOf(finding.outside),
      title: finding.title,
      ...(finding.fix === undefined ? {} : { fix: finding.fix }),
      kind: finding.kind,
      security,
      countsAsMinor:
        finding.kind === 'question' &&
        finding.severity === 'minor' &&
        !weighsAsSecurity(finding.category, finding.lens, finding.severity) &&
        !claimQuestionHolds(finding.category, finding.lens, finding.claim),
      ...cardOf(index),
      ref: refOf(finding.key, finding.severity, security),
      dismissed:
        dismissal === undefined || reach !== 'covers'
          ? null
          : { reason: dismissal.reason, at: dismissal.dismissedAt },
      raised: reach === 'covers' ? null : reach,
      setAsideByNote:
        finding.asideNote !== undefined && NOTE_ID_PATTERN.test(finding.asideNote)
          ? finding.asideNote
          : null,
      siblings: earlier
        .map((other, at) => ({ other, id: `F${at + 1}` }))
        .filter(
          ({ other, id }) =>
            other.key === finding.key &&
            id !== `F${index + 1}` &&
            dismissalReach(
              { severity: finding.severity, security },
              { severity: other.severity, security: isSecurityFinding(other.category, other.lens) },
            ) === 'covers',
        )
        .map(({ id }) => id),
      sameProblemWith: others,
      sameProblemAs: group[0] === index ? null : `F${(group[0] as number) + 1}`,
      restsRequest: false,
    }
  })
}

/**
 * For each holding finding, the positions of the holding findings that make up its problem (itself included, in list
 * order), as the owner's page shows it: the same view of the record (`postedViewOfRecord`, with the same dismissals and
 * the same fall-back for the fold setting), one entry with the others folded into it. A holding finding joins every
 * entry its stored findings are in, and findings that share any entry are one problem. Findings that stand alone, or
 * that the Comment does not fold (a refuted one, one that was already set aside), are a group of one. Display only.
 */
function problemGroupsOf(
  record: ViewedRecord,
  earlier: readonly { storedIds?: readonly string[] }[],
  dismissals: readonly StoredDismissal[],
  foldDuplicates: boolean | undefined,
): number[][] {
  const posted = postedViewOfRecord(record, dismissals, foldDuplicates).posted.byId
  // Only a finding that stood is shown under a holding finding's number on the page, so only those count here.
  const stood = new Set(record.findings.filter((f) => f.kept).map((f) => f.id))
  const entriesOf = (storedIds: readonly string[]): Set<string> => {
    const entries = new Set<string>()
    for (const id of storedIds) {
      const entry = stood.has(id) ? posted.get(id) : undefined
      if (entry?.role === 'folded' && entry.foldedInto !== null) entries.add(entry.foldedInto)
      else if (entry?.role === 'listed') entries.add(id)
    }
    return entries
  }
  const parent = earlier.map((_, index) => index)
  const find = (index: number): number => {
    let at = index
    while (parent[at] !== at) at = parent[at] as number
    return at
  }
  const owner = new Map<string, number>()
  earlier.forEach((finding, index) => {
    for (const entry of entriesOf(finding.storedIds ?? [])) {
      const seen = owner.get(entry)
      if (seen === undefined) owner.set(entry, index)
      else {
        const [low, high] = [find(seen), find(index)].sort((x, y) => x - y) as [number, number]
        parent[high] = low
      }
    }
  })
  return earlier.map((_, index) =>
    earlier.flatMap((__, at) => (find(at) === find(index) ? [at] : [])),
  )
}

/** The findings of the same problem as `finding` that still hold the approval, apart from the ones its dismissal reaches too (same title in the same file). */
export function linkedStillHolding(
  list: readonly HoldingFinding[],
  finding: HoldingFinding,
): HoldingFinding[] {
  return finding.sameProblemWith
    .filter((id) => !finding.siblings.includes(id))
    .flatMap((id) => list.filter((other) => other.id === id))
    .filter((other) => other.dismissed === null && other.setAsideByNote === null)
}

/** The most findings the same-problem sentence names; the rest are counted. */
const NAMED_MAX = 4

/**
 * The sentence a dismissal adds for the same-problem findings that still hold; '' when there are none. It starts with
 * the claim and its count, so a line cut short still says it; then at most four findings, a security one first and
 * named as such, then how many more.
 */
export function sameProblemSentence(others: readonly HoldingFinding[], own = false): string {
  if (others.length === 0) return ''
  const ordered = [...others.filter((o) => o.security), ...others.filter((o) => !o.security)]
  const names = ordered
    .slice(0, NAMED_MAX)
    .map((other) => `${other.id} (${other.severity}${other.security ? ', security' : ''})`)
  const rest = others.length - names.length
  const named =
    rest > 0
      ? `${names.join(', ')} and ${rest} more`
      : names.length === 1
        ? (names[0] as string)
        : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1] as string}`
  if (own) {
    return others.length === 1
      ? `1 more finding is the same problem and is still listed: ${named}; dismiss it too if it is not a problem.`
      : `${others.length} more findings are the same problem and are still listed: ${named}; dismiss them too if they are not a problem.`
  }
  return others.length === 1
    ? `1 more finding is the same problem and still holds the approval: ${named}; dismiss it too if it is not a problem.`
    : `${others.length} more findings are the same problem and still hold the approval: ${named}; dismiss them too if they are not a problem.`
}

/**
 * Why a held approval's findings hold it again, or null when none does: `dismissal` when a finding the owner had
 * dismissed (a dismissal exists for it, live or undone) holds again, `lowered` when what holds is a nit that was lowered
 * and no dismissal ever existed for it (the repository's setting now makes it hold), else `dismissal`. A finding one of
 * the owner's notes set aside is not counted: it rests on its note, which the held approval is checked against separately.
 */
export function holdAgainReason(
  record: ViewedRecord,
  settings: HoldSettings,
  dismissals: readonly StoredDismissal[],
): 'dismissal' | 'lowered' | null {
  const holding = holdingFindingsOf(record, settings, dismissals).filter(
    (finding) => finding.dismissed === null && finding.setAsideByNote === null,
  )
  if (holding.length === 0) return null
  const known = new Set(dismissals.map((entry) => entry.fingerprint))
  const dismissedBefore = holding.some((finding) => known.has(finding.key))
  return !dismissedBefore && holding.some((finding) => finding.kind === 'lowered')
    ? 'lowered'
    : 'dismissal'
}

/** Whether every finding a review set aside is still dismissed, and the dismissal still reaches it, in the dismissals as they are now. */
export function stillSetAside(
  aside: readonly DismissedFinding[],
  dismissals: readonly StoredDismissal[],
): boolean {
  const live = liveDismissals(dismissals)
  return aside.every(({ finding }) => {
    const dismissal = live.get(fingerprintOf(finding.path, finding.category, finding.title))
    return (
      dismissal !== undefined &&
      dismissalReach(dismissal, {
        severity: finding.severity,
        security: isSecurityFinding(finding.category, finding.lens),
      }) === 'covers'
    )
  })
}

/** The fingerprints of the findings that hold the approval in a review record: the ones a review that approved set aside. */
export function holdingKeysOf(
  record: Pick<StoredReviewRecord, 'findings'> & Partial<Pick<StoredReviewRecord, 'coverage'>>,
  settings: HoldSettings,
): Set<string> {
  return new Set(earlierFindingsOf(record, settings).map((finding) => finding.key))
}

/** A live dismissal whose finding is no longer in the newest review record (a later review did not report it again). */
export type GoneDismissal = {
  id: string
  key: string
  /** `refOf` its fingerprint and the severity and security flag it was dismissed at. */
  ref: string
  title: string
  reason: string
  at: number
}

/** What the owner sees of one pull request's findings: the holding ones and the dismissals the newest record no longer shows. */
export type FindingsView = {
  /** The pull request is the owner's own: nobody approves it, so no view speaks of holding an approval. */
  own?: true
  /** The head the newest review record was made at. */
  head: string
  /** Each holding finding, with whether PRowlet's standing request for changes on the pull request rests on it. */
  holding: HoldingFinding[]
  /** `D1`, `D2`, ...: live dismissals of findings the newest record does not have, oldest first; they can still be undone. */
  gone: GoneDismissal[]
  /** The first thing that stopped the review, in one line with where (the pre-trust scan's hit); absent when none is kept. */
  stop?: string
}

const SHOWN_MAX = 200

/** The findings view of a pull request, with every text cleaned for a screen or a page; null when there is no review record. */
export function findingsViewOf(
  record: (ViewedRecord & Pick<StoredReviewRecord, 'headSha'>) | null,
  settings: HoldSettings,
  dismissals: readonly StoredDismissal[],
  foldDuplicates?: boolean,
  requestKeys: readonly string[] = [],
  own = false,
): FindingsView | null {
  if (record === null) return null
  // `lenient` lets a colleague's minors follow; what the notice asks the owner to fix in their own counts them
  const rule: HoldSettings =
    own && settings.approvalMode === 'lenient'
      ? { ...settings, approvalMode: 'balanced' }
      : settings
  const holding = holdingFindingsOf(record, rule, dismissals, foldDuplicates).map((finding) => ({
    ...finding,
    restsRequest: requestKeys.includes(finding.key),
    path: cleanLine(finding.path, SHOWN_MAX),
    title: cleanLine(finding.title, SHOWN_MAX),
    ...(finding.fix === undefined
      ? {}
      : { fix: cleanLine(unescapeMarkdown(finding.fix), LIMITS.fix) }),
    fixFirst:
      finding.fixFirst === null
        ? null
        : { why: cleanLine(unescapeMarkdown(finding.fixFirst.why), MUST_FIX_LIMIT) },
    dismissed:
      finding.dismissed === null
        ? null
        : { ...finding.dismissed, reason: cleanLine(finding.dismissed.reason, REASON_MAX) },
  }))
  const shown = new Set(holding.map((finding) => finding.key))
  const gone = [...liveDismissals(dismissals).values()]
    .filter((entry) => !shown.has(entry.fingerprint))
    .sort((a, b) => a.dismissedAt - b.dismissedAt)
    .map((entry, index): GoneDismissal => ({
      id: `D${index + 1}`,
      key: entry.fingerprint,
      ref: refOf(entry.fingerprint, entry.severity, entry.security),
      title: cleanLine(entry.title, SHOWN_MAX),
      reason: cleanLine(entry.reason, REASON_MAX),
      at: entry.dismissedAt,
    }))
  const scan = readScan(record.coverage?.scan)
  const first = scan === null ? undefined : stopLines(scan)[0]
  return {
    head: record.headSha,
    ...(own ? { own: true as const } : {}),
    holding,
    gone,
    ...(first === undefined ? {} : { stop: cleanLine(plainOf(first), SHOWN_MAX) }),
  }
}

/** What a finding of a review record is called on a screen: the number the findings view gives it, or a label no command accepts. */
export type FindingLabel = {
  /** `F2` when the findings view numbers it; `U1`, `U2`, ... (in the record's order) when it does not. `isFindingId` is false for the second kind. */
  label: string
  /** The findings view lists it under that number, so `dismiss-finding` takes it. */
  numbered: boolean
}

/**
 * The label of every finding of a review record, by the id the record stored for it. A finding the findings view
 * lists (`holding`, from `holdingFindingsOf`) has that view's number; any other (a nit, a refuted finding that holds
 * nothing, one that folded into another) gets `U1`, `U2`, ... so it never borrows the number of a finding that is
 * listed.
 */
export function labelsOf(
  findings: readonly { id: string }[],
  holding: readonly Pick<HoldingFinding, 'id' | 'storedIds'>[],
): Map<string, FindingLabel> {
  const numbers = new Map<string, string>()
  for (const entry of holding)
    for (const storedId of entry.storedIds)
      if (!numbers.has(storedId)) numbers.set(storedId, entry.id)
  const labels = new Map<string, FindingLabel>()
  let unlisted = 0
  for (const finding of findings) {
    const number = numbers.get(finding.id)
    labels.set(
      finding.id,
      number === undefined
        ? { label: `U${++unlisted}`, numbered: false }
        : { label: number, numbered: true },
    )
  }
  return labels
}

/** The finding an id names, or undefined (the id is `F` and a number, in either case). */
export function findingById(
  list: readonly HoldingFinding[],
  id: string,
): HoldingFinding | undefined {
  const match = FINDING_ID.exec(id)
  return match === null ? undefined : list.find((finding) => finding.id === `F${match[1]}`)
}

const GONE_ID = /^[Dd]([1-9][0-9]{0,3})$/

/** What an id names: a holding finding (`F2`) or a dismissal the newest record no longer shows (`D1`); undefined when it names neither. */
export function entryById(
  view: FindingsView,
  id: string,
):
  | { kind: 'holding'; finding: HoldingFinding }
  | { kind: 'gone'; entry: GoneDismissal }
  | undefined {
  const finding = findingById(view.holding, id)
  if (finding !== undefined) return { kind: 'holding', finding }
  const match = GONE_ID.exec(id)
  const entry = match === null ? undefined : view.gone.find((gone) => gone.id === `D${match[1]}`)
  return entry === undefined ? undefined : { kind: 'gone', entry }
}

/**
 * An owner's reason as it is kept: one line, no control characters, secrets and home paths replaced, then cut short;
 * empty when nothing is left. The text is redacted before it is cut, so a secret that straddles the cut is still replaced.
 */
export function cleanReason(text: string): string {
  const redacted = redactHomePaths(redactSecrets(cleanLine(text, REASON_MAX * 20)).text).text
  return cleanLine(redacted, REASON_MAX)
}

/** How many characters a reason has after the same cleaning and redaction as `cleanReason`, before any cut. */
export function cleanedReasonLength(text: string): number {
  const all = Number.MAX_SAFE_INTEGER
  return Array.from(redactHomePaths(redactSecrets(cleanLine(text, all)).text).text).length
}

/** The repository's settings that decide which earlier findings held an approval. */
export function holdSettingsOf(config: ProwletConfig, repo: string): HoldSettings {
  const { settings } = resolveRepo(config.watch, repo)
  return {
    refutedHoldsApproval: settings.refutedHoldsApproval,
    loweredHoldsApproval: settings.loweredHoldsApproval,
    approvalMode: settings.approvalMode,
  }
}

/**
 * The view as a page draws it: each title without the escaping GitHub's Markdown needs. A copy: the stored record and
 * every key made from its text are left as they are.
 */
export function shownFindings(view: FindingsView | null): FindingsView | null {
  if (view === null) return null
  const shown = <T extends { title: string }>(entry: T): T => ({
    ...entry,
    title: plainTitle(entry.title),
  })
  return { ...view, holding: view.holding.map(shown), gone: view.gone.map(shown) }
}
