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

import { dismissalReach, earlierFindingsOf, fingerprintOf } from './earlierFindings.js'
import type { ProwletConfig } from './config.js'
import type { EarlierFinding, EarlierKind, HoldSettings } from './earlierFindings.js'
import { foldLists } from './foldDuplicates.js'
import type { FoldLists, SamePair } from './foldDuplicates.js'
import { isSecurityFinding } from './findings.js'
import { NOTE_ID_PATTERN } from './memory.js'
import type { Category, Severity } from './findings.js'
import type { DismissedFinding } from './panelResult.js'
import { cleanLine } from './notifyEvent.js'
import { redactHomePaths, redactSecrets } from './redact.js'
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
  title: string
  kind: EarlierKind
  /** It is a security finding (security category or lens), or one of the findings it stands for is. */
  security: boolean
  /** `refOf` its fingerprint, severity and security flag. */
  ref: string
  /** The live dismissal that reaches this finding, or null. */
  dismissed: { reason: string; at: number } | null
  /** A live dismissal exists but does not reach it: this finding is rated higher than the one dismissed, or is a security finding the dismissed one was not. */
  raised: 'severity' | 'security' | null
  /** The id of the owner's note that set this finding aside in the newest review, or null. The finding is listed because it holds again once the note is removed. */
  setAsideByNote: string | null
  /** The ids the review record stored for the finding or findings this one stands for (`F5`, `F6`, ... in the order they were made). */
  storedIds: readonly string[]
  /** The ids of the other holding findings a dismissal of this one would also reach: the same title in the same file and category, rated the same or lower, with another body. */
  siblings: string[]
  /** The other places of the same problem (the cross-examiner linked them to this one), which a dismissal of this one also covers. */
  places: { path: string; title: string }[]
  /** The fingerprints of those other places; they are dismissed and undone together with this one. */
  memberKeys: string[]
}

/** The dismissals that stand: the ones not undone, by fingerprint. */
export function liveDismissals(all: readonly StoredDismissal[]): Map<string, StoredDismissal> {
  const live = new Map<string, StoredDismissal>()
  for (const entry of all)
    if (entry.revokedAt === null && !live.has(entry.fingerprint)) live.set(entry.fingerprint, entry)
  return live
}

/**
 * The findings that hold the approval in a pull request's newest review record, with their ids, most severe first.
 * A dismissed one stays in the list (with its dismissal), so the owner can see it and undo it, and keeps its id.
 */
export function holdingFindingsOf(
  record: Pick<StoredReviewRecord, 'findings'> & Partial<Pick<StoredReviewRecord, 'coverage'>>,
  settings: HoldSettings,
  dismissals: readonly StoredDismissal[],
): HoldingFinding[] {
  const live = liveDismissals(dismissals)
  const earlier = grouped(record, earlierFindingsOf(record, settings))
  return earlier.map(({ finding, absorbed }, index) => {
    const dismissal = live.get(finding.key)
    const security =
      isSecurityFinding(finding.category, finding.lens) ||
      absorbed.some((member) => isSecurityFinding(member.category, member.lens))
    const reach =
      dismissal === undefined
        ? 'covers'
        : dismissalReach(dismissal, { severity: finding.severity, security })
    return {
      id: `F${index + 1}`,
      storedIds: [...(finding.storedIds ?? []), ...absorbed.flatMap((m) => m.storedIds ?? [])],
      key: finding.key,
      severity: finding.severity,
      category: finding.category,
      path: finding.path,
      title: finding.title,
      kind: finding.kind,
      security,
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
        .map((other, at) => ({ other: other.finding, id: `F${at + 1}` }))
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
      places: absorbed.map((member) => ({ path: member.path, title: member.title })),
      memberKeys: [...new Set(absorbed.map((member) => member.key))].filter(
        (key) => key !== finding.key,
      ),
    }
  })
}

const SECTION_OF: Record<EarlierKind, keyof FoldLists<Fold>> = {
  blocking: 'blocking',
  question: 'questions',
  lowered: 'nits',
  refuted: 'dropped',
}

type Entry = { finding: EarlierFinding; absorbed: EarlierFinding[] }

/**
 * The holding findings with the ones the cross-examiner linked as one problem folded into one entry, by the same fold
 * the posted Comment and the window use (`foldLists`): the entry that ranks first stays and the others are its
 * `absorbed` places. A link between two findings the review did not hold (a nit, a finding of no weight) joins nothing.
 */
function grouped(
  record: Pick<StoredReviewRecord, 'findings'>,
  earlier: readonly EarlierFinding[],
): Entry[] {
  const owner = new Map<string, EarlierFinding>()
  for (const entry of earlier) for (const id of entry.storedIds ?? []) owner.set(id, entry)
  const pairs: SamePair[] = []
  for (const kept of record.findings) {
    const from = owner.get(kept.id)
    const to = kept.sameAs === undefined ? undefined : owner.get(kept.sameAs)
    if (from !== undefined && to !== undefined && from !== to) pairs.push([from.id, to.id])
  }
  const kinds: Record<keyof FoldLists<Fold>, Fold[]> = {
    blocking: [],
    questions: [],
    nits: [],
    dropped: [],
  }
  for (const entry of earlier) {
    kinds[SECTION_OF[entry.kind]].push({
      id: entry.id,
      severity: entry.severity,
      anchor: 'general',
      line: null,
      entry,
    })
  }
  const result = foldLists(kinds, pairs, (item, severity) => ({ ...item, severity }))
  const kept = new Map(
    [
      ...result.lists.blocking,
      ...result.lists.questions,
      ...result.lists.nits,
      ...result.lists.dropped,
    ].map((item) => [item.id, item]),
  )
  return earlier.flatMap((entry) => {
    const item = kept.get(entry.id)
    return item === undefined
      ? []
      : [
          {
            finding: { ...entry, severity: item.severity },
            absorbed: (result.folded[entry.id] ?? []).map((absorbed) => absorbed.entry),
          },
        ]
  })
}

type Fold = {
  id: string
  severity: Severity
  anchor: 'general'
  line: null
  entry: EarlierFinding
}

/**
 * Whether a review record has a finding that holds the approval and that no live dismissal reaches now. A review that
 * approved (or would have) because the owner dismissed every finding it holds leaves a record like that once one of
 * the dismissals is undone, or no longer reaches its finding. A finding one of the owner's notes set aside is not
 * counted: it rests on its note, which the held approval is checked against separately.
 */
export function holdsWithoutDismissal(
  record: Pick<StoredReviewRecord, 'findings'> & Partial<Pick<StoredReviewRecord, 'coverage'>>,
  settings: HoldSettings,
  dismissals: readonly StoredDismissal[],
): boolean {
  return holdingFindingsOf(record, settings, dismissals).some(
    (finding) => finding.dismissed === null && finding.setAsideByNote === null,
  )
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
  /** The head the newest review record was made at. */
  head: string
  holding: HoldingFinding[]
  /** `D1`, `D2`, ...: live dismissals of findings the newest record does not have, oldest first; they can still be undone. */
  gone: GoneDismissal[]
}

const SHOWN_MAX = 200

/** The findings view of a pull request, with every text cleaned for a screen or a page; null when there is no review record. */
export function findingsViewOf(
  record:
    | (Pick<StoredReviewRecord, 'findings' | 'headSha'> &
        Partial<Pick<StoredReviewRecord, 'coverage'>>)
    | null,
  settings: HoldSettings,
  dismissals: readonly StoredDismissal[],
): FindingsView | null {
  if (record === null) return null
  const holding = holdingFindingsOf(record, settings, dismissals).map((finding) => ({
    ...finding,
    path: cleanLine(finding.path, SHOWN_MAX),
    title: cleanLine(finding.title, SHOWN_MAX),
    places: finding.places.map((place) => ({
      path: cleanLine(place.path, SHOWN_MAX),
      title: cleanLine(place.title, SHOWN_MAX),
    })),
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
  return { head: record.headSha, holding, gone }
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
  }
}
