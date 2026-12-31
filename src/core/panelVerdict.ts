// The verdict the publication policy reads, built from the review panel's result. Pure: it reads the
// panel's counted facts and its own gate and invents nothing.
//
//   PanelResult ──► gate        the chair's gate, as it is
//                   reasons     the panel's reasons without `surviving_finding` (that one is what makes
//                               a REVISE and is counted in `blocking`) and without `severity_split` (information
//                               only: the split finding is counted in `blocking` at its higher severity);
//                               `forbidden_tool_attempt` is added
//                               when a tool call was refused, so the policy steers the pull request to
//                               its owner and writes no draft
//                   lensesRan   the lenses that ran, in order
//                   notOpened   deleted and exempt media files, plus every required file no Read opened
//                               in full
//                   unreadFiles required files no Read covered in full (information; it can hold an approval back)
//                   deletionsUnsearched   the change deletes files, has no required file and no pass ran a Grep or Glob:
//                               it is posted but not approved
//                   riskFiles   the changed files on the risk list
//                   blocking / questions / dropped / nits   the verified findings, as cleaned findings. A
//                   question is a dropped finding whose verdict is `unsure`, whatever the examiner said or
//                   whether it examined the finding: it is posted as a question. A refuted finding stays
//                   `dropped`: a draft lists it, a Comment never does
//                   blockingMinors / blockingMajors / blockingSecurity / blockingIntent
//                               `blocking` split by what an approval mode needs to know, counted after folding: an
//                               entry that absorbed others counts as the most serious of itself and them (a security
//                               finding: from the security lens at any severity, or a major or blocker of that
//                               category from any pass; then an intent finding (a major or blocker from the intent
//                               lens, or from any pass with the `claim` tag: the change does not do what the pull
//                               request says; as a minor it counts as a minor), then a major or blocker, then a minor), so folding
//                               never hides a finding from the mode
//                   findings    with `fold_duplicates` (on by default) findings the cross-examiner called the same
//                               problem, in one file or several, are one entry in these lists (the others are named by
//                               the publisher); `blocking` and its four parts are counted from these lists, and
//                               `questions`, `dropped` and `nits` from every finding
//                   earlierFixed / earlierStill / earlierUnsure   how the follow-up check settled the earlier findings
//                               (earlierFindings.ts); a still one is already counted in `blocking` and an unsure one in
//                               `questions`. An entry that is not one of the three, or a `fixed` that cites nothing, is
//                               not trusted and gives no verdict
//                   since       the same, as the titles a review's body and notice list (null when there were no earlier findings)
//                   redactions  secrets and home paths the cleaning replaced with markers in the model's text, with
//                               the same count by kind (`redactionKinds`); neither changes the decision
//                   tooBig      false: a diff too big for a review ends before the panel runs
//
// A result that contradicts itself (a PASS with a blocking finding, a blocking nit) is not trusted and
// gives no verdict. So does a finding whose text would change under the cleaning again. The findings
// leave as plain `CleanedFinding`s: the lens, the examiner and the verifier's remarks stay behind.

import { outsideOf } from './outsideDiff.js'
import { entryAsks, entryMayBeRequested } from './changeRequest.js'
import type { RequestLevels } from './changeRequest.js'
import { foldDuplicates, isQuestionVerdict } from './foldDuplicates.js'
import type { SamePair } from './foldDuplicates.js'
import {
  MAX_DISMISSED_LISTED,
  MAX_SINCE_LISTED,
  asCleanedFinding,
  noteAsideCount,
} from './publisher.js'
import type { CleanedFinding, DismissedNote, PublishFindings, Since } from './publisher.js'
import {
  SEVERITIES,
  isIntentFinding,
  claimQuestionHolds,
  isSecurityFinding,
  scrubText,
  weighsAsSecurity,
  withoutNote,
} from './findings.js'
import type { Finding, MustFix } from './findings.js'
import { inconsistencies } from './panelResult.js'
import type { PanelFinding, PanelResult } from './panelResult.js'
import type { ReviewVerdict } from './publication-types.js'

export type PanelVerdict =
  | {
      ok: true
      verdict: ReviewVerdict
      /** The highest severity a finding the checks rated on both sides of the nit line is counted at; null when there was none. The owner is told once. */
      splitSeverity: 'minor' | 'major' | 'blocker' | null
      /** How many surviving findings the checks rated on both sides of the nit line; 0 when there was none. */
      splitCount: number
      /** The listed entries a request may be made for: those that ask for changes and passed the second check. */
      requestable?: readonly string[]
      /** No entry asks for changes, and one would if the pull request's text did not name its risk as accepted. */
      unasked?: readonly string[]
      findings: PublishFindings
      /** How the earlier findings stand, for the body's "since the last review" section and the owner's notice; null when there were none. */
      since: Since | null
      /** The parts of `verdict.notOpened`, for the review's footer: required files no Read covered in full, deleted files, and exempt binary files. */
      notRead: string[]
      /** Required files only the reading pass opened: the review worked from the diff alone for them, so the footer and the window say so. */
      openedNotReviewed: string[]
      deleted: string[]
      binary: string[]
    }
  | { ok: false }

const FORBIDDEN_TOOL_REASON = 'forbidden_tool_attempt'

/** The panel's own bookkeeping on a finding; none of it is shown. */
const PANEL_ONLY = [
  'lens',
  'group',
  'lensSeverity',
  'examiner',
  'verdict',
  'verifierReason',
  'split',
  'lowered',
  'tiebreak',
  'confirmedTwice',
  'secondAnswer',
] as const

function plain(finding: PanelFinding): Finding {
  const copy: Record<string, unknown> = { ...finding }
  for (const key of PANEL_ONLY) delete copy[key]
  // A finding that took an earlier one in weighs by that one's lens, so what says why it holds names that lens too.
  if (finding.lens === 'security' || finding.lens === 'intent') {
    copy.source = { ...finding.source, lens: finding.lens }
  }
  return withoutNote(copy as unknown as Finding) as Finding
}

/** The verifier could not disprove it; the cross-examination's stance and the finding's group do not matter. */
const isQuestion = (finding: PanelFinding): boolean => isQuestionVerdict(finding.verdict)

function cleaned(list: readonly PanelFinding[]): CleanedFinding[] | null {
  const out: CleanedFinding[] = []
  for (const finding of list) {
    const clean = asCleanedFinding(plain(finding))
    if (clean === null) return null
    out.push(clean)
  }
  return out
}

/** The files the review did not open in full, each once: the exempt ones, then the required ones no Read covered. */
function notOpenedOf(panel: PanelResult): string[] {
  const { coverage } = panel
  const paths = [
    ...coverage.notOpened.map((file) => file.path),
    ...coverage.filesNotRead,
    ...coverage.filesPartial,
  ]
  return [...new Set(paths)]
}

type Weight = 'security' | 'intent' | 'major' | 'minor'
const WEIGHTS: readonly Weight[] = ['security', 'intent', 'major', 'minor']

/**
 * What an approval mode sees in one finding: a security finding (one the security lens reported, or a major or blocker
 * of the security category from any pass) first, then a major or blocker from the intent lens or tagged as an unmet claim of the
 * pull request's text, then any other major or blocker, then a minor (whatever lens or tag it has, the security lens's apart).
 */
function weightOf(finding: PanelFinding): Weight {
  if (weighsAsSecurity(finding.category, finding.lens, finding.severity)) return 'security'
  if (isIntentFinding(finding.lens, finding.claim, finding.severity)) return 'intent'
  return finding.severity === 'major' || finding.severity === 'blocker' ? 'major' : 'minor'
}

/**
 * The listed findings counted by weight. An entry that absorbed others the examiner called the same problem weighs as
 * the most serious of them, so a security finding folded into a minor still counts as a security finding.
 */
function weighed(
  listed: readonly CleanedFinding[],
  panelBlocking: readonly PanelFinding[],
  folded: Readonly<Record<string, readonly CleanedFinding[]>>,
): Record<Weight, number> {
  const byId = new Map(panelBlocking.map((finding) => [finding.id, finding]))
  const counts: Record<Weight, number> = { security: 0, intent: 0, major: 0, minor: 0 }
  for (const entry of listed) counts[entryWeight(entry, byId, folded)] += 1
  return counts
}

/** The heaviest weight of everything one entry stands for. */
function entryWeight(
  entry: CleanedFinding,
  byId: ReadonlyMap<string, PanelFinding>,
  folded: Readonly<Record<string, readonly CleanedFinding[]>>,
): Weight {
  const ids = [entry.id, ...(folded[entry.id] ?? []).map((member) => member.id)]
  const weights = ids.flatMap((id) => {
    const finding = byId.get(id)
    return finding === undefined ? [] : [weightOf(finding)]
  })
  return WEIGHTS.find((weight) => weights.includes(weight)) ?? 'major'
}

/**
 * The ids of the listed entries an author has to fix before an approval: every standing entry and question except a
 * plain minor one that was answered "it can follow". A standing entry is plain by what it weighs as; a question only
 * when it and every question folded into it is a plain minor one.
 */
function firstList(
  listed: PublishFindings,
  plainMinors: readonly CleanedFinding[],
  minorQuestions: readonly PanelFinding[],
): string[] {
  const standing = new Set(plainMinors.map((one) => one.id))
  const asked = new Set(minorQuestions.map((one) => one.id))
  const plainQuestion = (entry: CleanedFinding): boolean =>
    [entry, ...(listed.folded?.[entry.id] ?? [])].every((one) => asked.has(one.id))
  const holds = (entry: CleanedFinding, plain: boolean): boolean =>
    !plain || entry.mustFix?.must !== false
  return [
    ...listed.blocking.filter((entry) => holds(entry, standing.has(entry.id))),
    ...listed.questions.filter((entry) => holds(entry, plainQuestion(entry))),
  ].map((entry) => entry.id)
}

const isMinorEntry = (
  entry: CleanedFinding,
  blocking: readonly PanelFinding[],
  listed: PublishFindings,
): boolean =>
  entryWeight(entry, new Map(blocking.map((f) => [f.id, f])), listed.folded ?? {}) === 'minor'

/**
 * The "must this be fixed before merging?" answer of one entry of the review. It must when any finding it stands for
 * must, with the sentence of the most severe of those; it can follow only when every one was answered "no"; else
 * nobody answered. Findings the verifier refuted are folded silently and are not asked.
 */
function answerOf(members: readonly PanelFinding[]): MustFix | undefined {
  const bySeverity = [...members].sort(
    (a, b) => SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity),
  )
  const yes = bySeverity.find((member) => member.mustFix?.must === true)
  if (yes !== undefined) return yes.mustFix
  if (bySeverity.some((member) => member.mustFix === undefined)) return undefined
  return bySeverity[0]?.mustFix
}

/** The listed lists with each standing and question entry carrying the answer of everything it stands for. */
function withAnswers(
  listed: PublishFindings,
  asked: readonly PanelFinding[],
): PublishFindings | null {
  const byId = new Map(asked.map((finding) => [finding.id, finding]))
  let broken = false
  const answered = (entry: CleanedFinding): CleanedFinding => {
    const ids = [entry.id, ...(listed.folded?.[entry.id] ?? []).map((member) => member.id)]
    const members = ids.flatMap((id) => byId.get(id) ?? [])
    const answer = answerOf(members)
    if (answer === entry.mustFix) return entry
    const copy: Finding = { ...entry, ...(answer === undefined ? {} : { mustFix: answer }) }
    if (answer === undefined) delete copy.mustFix
    const clean = asCleanedFinding(copy)
    if (clean === null) broken = true
    return clean ?? entry
  }
  const out = {
    ...listed,
    blocking: listed.blocking.map(answered),
    questions: listed.questions.map(answered),
  }
  return broken ? null : out
}

/**
 * The ids of the listed standing entries that ask for changes (`may`: those a request may be made for). Each finding is judged by its own verdict, kind and
 * severity as the panel kept it (not by the listed entry's raised severity), and an entry that absorbed others asks
 * when it or any member does.
 */
function requestingEntries(
  listed: PublishFindings,
  panelBlocking: readonly PanelFinding[],
  levels: RequestLevels,
  may: typeof entryAsks = entryAsks,
): string[] {
  const byId = new Map(panelBlocking.map((finding) => [finding.id, finding]))
  return listed.blocking
    .filter((entry) => {
      const ids = [entry.id, ...(listed.folded?.[entry.id] ?? []).map((member) => member.id)]
      return may(
        ids.flatMap((id) => byId.get(id) ?? []),
        levels,
      )
    })
    .map((entry) => entry.id)
}

/** The surviving findings that were rated on both sides of the nit line. */
const splitFindingsOf = (panel: PanelResult): PanelFinding[] =>
  panel.reasons.includes('severity_split') ? panel.blocking.filter((finding) => finding.split) : []

/** The highest severity among the surviving findings that were rated on both sides of the nit line. */
function splitSeverityOf(panel: PanelResult): 'minor' | 'major' | 'blocker' | null {
  const split = splitFindingsOf(panel)
  if (split.length === 0) return null
  const severities = split.map((f) => f.severity)
  if (severities.includes('blocker')) return 'blocker'
  return severities.includes('major') ? 'major' : 'minor'
}

const EARLIER_STATUSES: readonly string[] = ['fixed', 'still', 'unsure']

/**
 * The earlier findings' entries as the titles the body lists (at most `MAX_SINCE_LISTED`, the open ones first, the rest
 * counted), or undefined when the entries cannot be trusted: a status that is not one of the three, a title that is
 * empty or does not settle, a fixed one that cites nothing, or open ones that are not among the findings carried into
 * this review's lists. Null when there were no earlier findings.
 */
function sinceOf(panel: PanelResult): Since | null | undefined {
  const entries = panel.earlier?.entries ?? []
  const dismissed = dismissedNotes(panel)
  const noteAside = noteAsideCount(panel.noteAside)
  if (entries.length === 0 && dismissed.length === 0 && noteAside === 0) return null
  const fixed: { title: string; cited: string }[] = []
  const open: { title: string; status: 'still' | 'unsure' }[] = []
  for (const entry of entries) {
    if (!EARLIER_STATUSES.includes(entry.status)) return undefined
    const title = scrubText(entry.title, 'line')
    if (title === null || title.text === '') return undefined
    if (entry.status === 'fixed') {
      if (entry.cited.trim() === '') return undefined
      fixed.push({ title: title.text, cited: entry.cited })
    } else {
      open.push({ title: title.text, status: entry.status as 'still' | 'unsure' })
    }
  }
  const unsure = open.filter((entry) => entry.status === 'unsure').length
  const questions = panel.dropped.filter(isQuestion).length
  const carried = panel.blocking.length + panel.dropped.length + panel.nits.length
  if (open.length > carried || unsure > questions + panel.blocking.length) return undefined
  const listedOpen = open.slice(0, MAX_SINCE_LISTED)
  const listedFixed = fixed.slice(0, MAX_SINCE_LISTED - listedOpen.length)
  const listedDismissed = dismissed.slice(0, MAX_DISMISSED_LISTED)
  return {
    fixed: listedFixed,
    open: listedOpen,
    moreFixed: fixed.length - listedFixed.length,
    moreOpen: open.length - listedOpen.length,
    ...(listedDismissed.length === 0
      ? {}
      : {
          dismissed: listedDismissed,
          moreDismissed: dismissed.length - listedDismissed.length,
        }),
    ...(noteAside === 0 ? {} : { noteAside }),
  }
}

/** The findings of this review the owner had dismissed, as the body lists them: the most severe first, each with the day it was dismissed (UTC). */
function dismissedNotes(panel: PanelResult): DismissedNote[] {
  const line = (text: string, fallback: string): string => {
    const done = scrubText(text, 'line')
    return done === null || done.text === '' ? fallback : done.text
  }
  const note = (finding: PanelFinding, at: number): DismissedNote => ({
    severity: finding.severity,
    path: line(finding.path, 'a file'),
    ...outsideOf(finding.outside),
    title: line(finding.title, 'a finding'),
    date: new Date(at).toISOString().slice(0, 10),
    security: isSecurityFinding(finding.category, finding.lens),
  })
  const bySeverity = (a: DismissedNote, b: DismissedNote): number =>
    SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity)
  // The dismissals that no longer reach their finding come first: they hold the approval.
  const raised = (panel.dismissedRaised ?? [])
    .map(({ finding, at, why, was }): DismissedNote => ({ ...note(finding, at), raised: why, was }))
    .sort(bySeverity)
  const reached = (panel.dismissed ?? [])
    .map(({ finding, at }) => note(finding, at))
    .sort(bySeverity)
  return [...raised, ...reached]
}

const unique = (paths: readonly string[]): string[] => [...new Set(paths)]

/** Every "this is the same problem as that" the cross-examiner or the follow-up check gave, as pairs of finding ids. */
function samePairs(panel: PanelResult): SamePair[] {
  const pairs: SamePair[] = []
  for (const finding of [...panel.blocking, ...panel.nits, ...panel.dropped]) {
    for (const other of [finding.examiner?.sameAs, finding.sameAs]) {
      if (typeof other === 'string') pairs.push([finding.id, other])
    }
  }
  return pairs
}

/**
 * Whether the review rests on a light reading: a deeper one was due and did not finish, or a trace or a list of the
 * top-up was not read whole and no deeper reading followed, whoever asked for this verdict.
 */
function readLightly({ deepTrace, lenses }: PanelResult): boolean {
  if (deepTrace === 'done') return false
  return (
    deepTrace !== undefined ||
    lenses.some(
      (record) =>
        (record.lens === 'trace' || record.lens === 'top-up') &&
        (record.leftOut !== undefined || record.unusable !== undefined),
    )
  )
}

/** The top-up's lists that did not finish beside others that answered, for the footer. */
function unfinishedListsOf(panel: PanelResult): { unfinishedLists?: number } {
  const record = panel.lenses.find((lens) => lens.lens === 'top-up')
  return record?.ran === true && record.unfinished !== undefined
    ? { unfinishedLists: record.unfinished }
    : {}
}

/**
 * `foldDuplicates` (on unless a caller says otherwise) posts findings the examiner linked as one problem, in one
 * file or several, as one entry: only the lists in `findings` get shorter. `questions`, `dropped` and `nits` in
 * `verdict` are taken from all of them either way; `blocking` and its parts are counted from the entries that are left.
 */
export function panelVerdict(
  panel: PanelResult,
  options: { foldDuplicates?: boolean; requestLevels?: RequestLevels } = {},
): PanelVerdict {
  if (inconsistencies(panel).length > 0) return { ok: false }
  const since = sinceOf(panel)
  if (since === undefined) return { ok: false }
  const entries = panel.earlier?.entries ?? []
  const counts = {
    fixed: entries.filter((entry) => entry.status === 'fixed').length,
    still: entries.filter((entry) => entry.status === 'still').length,
    unsure: entries.filter((entry) => entry.status === 'unsure').length,
  }
  const blocking = cleaned(panel.blocking)
  const questions = cleaned(panel.dropped.filter(isQuestion))
  const dropped = cleaned(panel.dropped.filter((finding) => !isQuestion(finding)))
  const nits = cleaned(panel.nits)
  if (blocking === null || questions === null || dropped === null || nits === null) {
    return { ok: false }
  }
  const reasons: string[] = panel.reasons.filter(
    (reason) => reason !== 'surviving_finding' && reason !== 'severity_split',
  )
  if (panel.forbiddenRefused > 0 && !reasons.includes(FORBIDDEN_TOOL_REASON)) {
    reasons.push(FORBIDDEN_TOOL_REASON)
  }
  const { secrets, homePaths } = panel.signals
  const all: PublishFindings = { blocking, questions, dropped, nits }
  const folded = options.foldDuplicates === false ? null : foldDuplicates(all, samePairs(panel))
  const entriesListed: PublishFindings =
    folded === null
      ? all
      : Object.keys(folded.folded).length === 0
        ? folded.lists
        : { ...folded.lists, folded: folded.folded }
  const listed = withAnswers(entriesListed, [
    ...panel.blocking,
    ...panel.dropped.filter(isQuestion),
  ])
  if (listed === null) return { ok: false }
  const weights = weighed(listed.blocking, panel.blocking, listed.folded ?? {})
  const requesting =
    options.requestLevels === undefined
      ? undefined
      : requestingEntries(listed, panel.blocking, options.requestLevels)
  const findings: PublishFindings = requesting === undefined ? listed : { ...listed, requesting }
  const requestable =
    options.requestLevels === undefined
      ? undefined
      : requestingEntries(listed, panel.blocking, options.requestLevels, entryMayBeRequested)
  // the entries that would ask but for the sentence that accepts the risk, when nothing else asks
  const unasked =
    options.requestLevels !== undefined && requesting?.length === 0
      ? requestingEntries(
          listed,
          panel.blocking.map(({ acceptedInText: _, ...finding }) => finding),
          options.requestLevels,
        )
      : []
  const minorQuestions = panel.dropped.filter(
    (finding) =>
      isQuestion(finding) &&
      weightOf(finding) === 'minor' &&
      !claimQuestionHolds(finding.category, finding.lens, finding.claim),
  )
  const plainMinors = listed.blocking.filter((entry) => isMinorEntry(entry, panel.blocking, listed))
  const fixFirst = firstList(listed, plainMinors, minorQuestions)
  const answers = [...plainMinors.map((e) => e.mustFix), ...minorQuestions.map((f) => f.mustFix)]
  return {
    ok: true,
    splitSeverity: splitSeverityOf(panel),
    splitCount: splitFindingsOf(panel).length,
    ...(unasked.length === 0 ? {} : { unasked }),
    ...(requestable === undefined ? {} : { requestable }),
    findings: fixFirst.length === 0 ? findings : { ...findings, fixFirst },
    since,
    notRead: unique([...panel.coverage.filesNotRead, ...panel.coverage.filesPartial]),
    openedNotReviewed: unique(panel.openedNotReviewed ?? []),
    deleted: unique(
      panel.coverage.notOpened.filter((file) => file.reason === 'deleted').map((file) => file.path),
    ),
    binary: unique(
      panel.coverage.notOpened.filter((file) => file.reason === 'binary').map((file) => file.path),
    ),
    verdict: {
      gate: panel.gate,
      reasons,
      reviewedHead: panel.head,
      blocking: findings.blocking.length,
      blockingMinors: weights.minor,
      blockingMajors: weights.major,
      blockingSecurity: weights.security,
      blockingIntent: weights.intent,
      ...(requesting === undefined ? {} : { requesting: requesting.length }),
      ...(requestable === undefined ? {} : { requestable: requestable.length }),
      dropped: dropped.length,
      refutedTrace: panel.dropped.filter(
        (finding) =>
          !isQuestion(finding) && finding.lens === 'trace' && finding.verdict === 'refuted',
      ).length,
      questions: questions.length,
      questionMinors: minorQuestions.length,
      minorsCleared: answers.filter((answer) => answer?.must === false).length,
      minorsUnanswered: answers.filter((answer) => answer === undefined).length,
      nits: nits.length,
      earlierFixed: counts.fixed,
      earlierStill: counts.still,
      earlierUnsure: counts.unsure,
      lowered: panel.nits.filter((finding) => finding.lowered).length,
      ...(noteAsideCount(panel.noteAside) === 0
        ? {}
        : { heldByNote: noteAsideCount(panel.noteAside) }),
      notOpened: notOpenedOf(panel),
      unreadFiles: panel.coverage.required.filter((file) => !file.covered).length,
      deletionsUnsearched:
        panel.coverage.required.length === 0 &&
        panel.coverage.notOpened.some((file) => file.reason === 'deleted') &&
        panel.coverage.grepCalls === 0 &&
        panel.coverage.globCalls === 0,
      riskFiles: panel.riskFiles.map((file) => file.path),
      // the second check is no reading of the change: nothing posted says it ran
      lensesRan: panel.lenses
        .filter((lens) => lens.ran && lens.lens !== 'second-check')
        .map((lens) => lens.lens),
      ...unfinishedListsOf(panel),
      ...(readLightly(panel) ? { lightRead: true } : {}),
      ...(panel.deepTrace === 'failed' ? { unfinishedRead: true } : {}),
      redactions: secrets + homePaths,
      redactionKinds: panel.signals.redactionKinds,
      tooBig: false,
      ...(panel.big?.hold == null ? {} : { bigHold: panel.big.hold }),
    },
  }
}
