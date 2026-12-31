// What the pull request page shows of the newest review PRowlet kept: its findings, its passes and the draft it left.
// Everything here is read from what PRowlet stored (the review record, the pass usage rows and the outcomes); nothing
// is fetched, and a value that was not stored is left out rather than guessed.
//
//   review record ──► findings (severity, place, title, explanation, which lenses reported it, the verifier's verdict)
//                 └─► lenses (found N, or why one did not run) ──┐
//   pass usage rows of the job's latest attempt ────────────────┴► one row per pass: result, time, cost
//   outcomes ──► the draft waiting for the owner (newest outcome is a draft with a review id), or null
//
// Not stored, so not shown: a code excerpt for a finding; what the trace, top-up and follow-up passes found on their
// own; why a pass other than a lens did not run; the number of lines each file changed; the attempt limit.

import type { OutsideDiff } from './outsideDiff.js'
import { outsideOf } from './outsideDiff.js'
import type { PassName } from './budget.js'
import { authorMarkdown } from './authorText.js'
import type { Standing } from './reviewText.js'
import { shapeSentence } from './bigPlan.js'
import { keyOfKept } from './earlierFindings.js'
import { NOTE_ID_PATTERN } from './memory.js'
import type {
  KeptBig,
  KeptFinding,
  StoredDismissal,
  StoredOutcome,
  StoredReviewRecord,
} from './watch-ports.js'
import type { ScanStops } from './pretrust.js'
import { postedView, postedViewOfRecord } from './postedFindings.js'
import type { PostedFinding, PostedRole, PostedView } from './postedFindings.js'
import { readRefusedTools, refusedToolSentences } from './refusedTools.js'
import { readScan } from './stopCard.js'
import { cleanText, splitFirstLine, unescapeMarkdown } from './views.js'
import { LIMITS } from './findings.js'
import { isUnreadWhy } from './lensLine.js'
import type { StoredPassUsage } from './watch-types.js'

/** The most findings, and the longest explanation, the page is sent. */
export const DETAIL_FINDINGS = 100
export const DETAIL_BODY_CHARS = 4000
export const DETAIL_TITLE_CHARS = 300
/** The most file names listed under "files read". */
export const DETAIL_FILES = 40

/** The passes in the order a review runs them. */
export const PASS_ORDER: readonly PassName[] = [
  'diagnosis',
  'trace',
  'correctness',
  'intent',
  'security',
  'scrutiny',
  'top-up',
  'lighter',
  'skimmed',
  'across',
  'followup',
  'cross',
  'verifier',
  'tiebreak',
  'second-check',
  'reading',
  'deep-trace',
]

export type DetailFinding = {
  id: string
  severity: string
  category: string
  file: string
  /** The diff did not change the file: it is shown labelled, with no line. */
  outside?: OutsideDiff
  line: number | null
  endLine: number | null
  title: string
  /** The explanation and then the diagram when it has one, cut to the length the page shows. */
  body: string
  /** The explanation alone, cut the same way; what `body` holds before the diagram. */
  explanation: string
  /** The diagram as it was kept; null when the finding has none. */
  diagram: string | null
  /** The one sentence that says what to change, as text; absent when the finding has none. */
  fix?: string
  /** Whether it stood after the verifier; a refuted finding is kept in the record and marked. */
  kept: boolean
  /** The lens that reported it, then the lenses of findings the cross-examiner linked to it as the same problem. */
  foundBy: string[]
  verdict: string
  tiebreak: { severity: string; reason: string } | null
  /** The id (`F1`...) it has among the findings that hold the approval, when it is one; the number `prowlet findings` shows for it. */
  holdId: string | null
  /** What the write-up did with it: listed, listed as a question, folded into another finding, or refuted. */
  posted: PostedRole
  /** The severity it was written up with (a question, or the set's highest when it absorbed another). */
  postedSeverity: string
  /** Set when it got no comment because its point was already answered in the pull request. */
  answered?: true
  /** The id (never the text) of the owner's note that set it aside; null for any other finding. */
  setAsideByNote: string | null
  /** For a folded finding: the id of the one that was listed in its place. */
  foldedInto: string | null
  /** For a listed finding: where the findings folded into it point. */
  alsoAt: { file: string; line: number | null; outside?: OutsideDiff }[]
}

export type DetailPass = {
  pass: string
  /** False for a lens that was left out or did not finish, with its stored reason in `result`. */
  ran: boolean
  result: string | null
  durationMs: number | null
  costUsd: number | null
}

export type PullDetail = {
  /** The job whose review record this is; a waiting draft carries its own job's id to compare. */
  jobId: number
  headSha: string
  gate: 'PASS' | 'REVISE' | 'STOP'
  reasons: string[]
  postedKind: StoredReviewRecord['postedKind']
  /** A request for changes was sent for this review and GitHub has not been found to hold it: it may stand there, so nothing says it was not posted. Absent otherwise. */
  requestUnconfirmed?: true
  reviewedAt: string
  model: string | null
  costUsd: number | null
  costPartial: boolean
  outputTokens: number | null
  /** The attempt the passes belong to, counting every attempt of the job; null when no pass was recorded. */
  attempt: number | null
  findings: DetailFinding[]
  /** The severity counts of the findings that stand (folded ones once, a refuted one never), over every finding kept, not only those shown. The header strip, the outcome line and the "why it needs you" card all read these. */
  counts: Record<string, number>
  /** The standing findings that stop an approval in every mode: blockers and majors, a question of that rating included. */
  blocking: { blocker: number; major: number }
  /** How many of `blocking` are questions, so no sentence calls a question a blocker or a major finding. */
  blockingQuestions: { blocker: number; major: number }
  /** How many findings the owner has dismissed since the review. */
  dismissed: number
  findingsCut: boolean
  passes: DetailPass[]
  /** The sum of the passes' own durations; null when none was recorded. */
  totalMs: number | null
  filesInFull: string[]
  filesDiffOnly: string[]
  /** The files in `filesDiffOnly` that the reading pass opened without the review reading them: the page says "opened, not reviewed". */
  filesOpenedOnly: string[]
  filesCut: boolean
  /** How a big pull request was read; null for an ordinary one. */
  big: (KeptBig & { planned?: string }) | null
  /** Which pass asked for which tool it may not use, one sentence for each tool; empty when none did. */
  refusedTools: string[]
  /** Where the pre-trust scan hit when it stopped this review; null when it did not, and on a record made before the places were kept. */
  scan: ScanStops | null
  /** The findings the author would be told, as Markdown to paste to them; null when the review wrote nothing for the author to be told or has none to tell. */
  forAuthor: string | null
}

export type DetailInput = {
  record: StoredReviewRecord | null
  /** Pass rows that may belong to the record's job; others are ignored. */
  usage: readonly StoredPassUsage[]
  /** The findings that hold the approval, with their fingerprints, to tell which card carries Dismiss. */
  holding?: readonly {
    id: string
    key: string
    storedIds?: readonly string[]
    /** The owner dismissed it (the record may be older than the dismissal). */
    dismissed?: boolean
    /** It is to fix before merging. */
    fixFirst?: boolean
  }[]
  /** The `fix_first` setting; false means nothing says what comes first. */
  fixFirst?: boolean
  /** The pull request has been merged, so what came first is now to fix after. */
  merged?: boolean
  /** The `fold_duplicates` setting as it is now (on unless it says otherwise); used only for a record that did not keep the one it was written with. */
  foldDuplicates?: boolean
  /** The pull request's dismissals, to mark the findings of a record made before the record carried the mark. */
  dismissals?: readonly StoredDismissal[]
}

const iso = (ms: number): string => new Date(ms).toISOString()

const cut = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max).trimEnd()}...` : text

/** The severities from the worst down; one the list does not know comes last. */
const SEVERITY_ORDER = ['blocker', 'major', 'minor', 'question', 'nit']
const severityRank = (severity: string): number => {
  const at = SEVERITY_ORDER.indexOf(severity)
  return at < 0 ? SEVERITY_ORDER.length : at
}

/** Findings from the worst down, then by file and line; a finding without a line comes before the lines of its file. */
export function bySeverity<T extends { severity: string; file: string; line: number | null }>(
  all: readonly T[],
): T[] {
  return [...all].sort(
    (a, b) =>
      severityRank(a.severity) - severityRank(b.severity) ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      (a.line ?? 0) - (b.line ?? 0),
  )
}

const UNPOSTED: PostedFinding = { role: 'listed', severity: '', foldedInto: null, alsoAt: [] }

function findingsOf(
  all: readonly KeptFinding[],
  holding: readonly { id: string; key: string; storedIds?: readonly string[] }[],
  posted: PostedView,
): DetailFinding[] {
  const claimed = new Set<string>()
  const named = holding.some((h) => (h.storedIds?.length ?? 0) > 0)
  const byId = new Map(all.map((f) => [f.id, f]))
  return bySeverity(all)
    .slice(0, DETAIL_FINDINGS)
    .map((f) => {
      const lenses = [f.lens]
      const partners = [
        ...(f.sameAs === undefined ? [] : [byId.get(f.sameAs)]),
        ...all.filter((g) => g.sameAs === f.id),
      ]
      for (const p of partners) if (p !== undefined && !lenses.includes(p.lens)) lenses.push(p.lens)
      // The diagram is drawn as it was kept: it was never escaped, so no backslash in it is undone.
      const diagram =
        f.diagram !== undefined && f.text.endsWith(`\n${f.diagram}`) ? f.diagram : null
      const prose = diagram === null ? f.text : f.text.slice(0, f.text.length - diagram.length - 1)
      const { first: title, rest: explanation } = splitFirstLine(prose, DETAIL_TITLE_CHARS)
      const body =
        diagram === null ? explanation : `${explanation}${explanation === '' ? '' : '\n'}${diagram}`
      // The holding finding that lists this stored id; two stored findings joined into one entry both carry its number,
      // since dismissing it covers both. Only a view that names no stored id at all is matched by fingerprint (file,
      // category, title), where findings that share one pair with the holding findings in order. Only a finding that
      // stood can hold the approval, so a refuted one never takes the id of its kept sibling.
      const hold = f.kept
        ? named
          ? holding.find((h) => h.storedIds?.includes(f.id) === true)
          : holding.find((h) => h.key === keyOfKept(f) && !claimed.has(h.id))
        : undefined
      if (hold !== undefined) claimed.add(hold.id)
      const wrote = posted.byId.get(f.id) ?? UNPOSTED
      return {
        holdId: hold?.id ?? null,
        posted: wrote.role,
        postedSeverity: wrote.severity === '' ? f.severity : wrote.severity,
        foldedInto: wrote.foldedInto,
        alsoAt: wrote.alsoAt,
        ...(f.answered === true ? { answered: true as const } : {}),
        setAsideByNote:
          f.noteAside !== undefined && NOTE_ID_PATTERN.test(f.noteAside) ? f.noteAside : null,
        id: f.id,
        severity: f.severity,
        category: f.category,
        file: f.file,
        ...outsideOf(f.outside),
        line: f.line,
        endLine: f.endLine,
        title,
        body: cut(body, DETAIL_BODY_CHARS),
        explanation: cut(explanation, DETAIL_BODY_CHARS),
        diagram,
        ...(typeof f.fix === 'string'
          ? { fix: cleanText(unescapeMarkdown(f.fix), LIMITS.fix) }
          : {}),
        kept: f.kept,
        foundBy: lenses,
        verdict: f.verdict,
        tiebreak: f.tiebreak === undefined ? null : { ...f.tiebreak },
      }
    })
}

const sum = (values: readonly (number | null)[]): number | null => {
  const known = values.filter((v): v is number => v !== null)
  return known.length === 0 ? null : known.reduce((a, b) => a + b, 0)
}

const found = (n: number): string => (n === 0 ? 'nothing found' : `${n} found`)

/** Why a pass has no result when it began and its answer never came or could not be used. */
const UNFINISHED = 'did not finish'

/** What a pass found, from what the record holds; null when the record says nothing about that pass. */
function resultOf(pass: string, record: StoredReviewRecord): string | null {
  const lens = record.lenses.find((l) => l.lens === pass)
  if (lens !== undefined) {
    // a pass that began and brought nothing usable did run, and may have cost something
    if (!lens.ran) {
      const why = lens.why ?? 'no reason kept'
      return why === UNFINISHED || isUnreadWhy(why) ? why : `not run: ${why}`
    }
    // it finds nothing of its own: what it says is how many of those shown to it it agreed on
    if (pass === 'second-check') {
      const agreed = record.findings.filter((f) => f.confirmedTwice === true).length
      return `agreed on ${agreed} of ${lens.findings ?? 0}`
    }
    return lens.why === null
      ? found(lens.findings ?? 0)
      : `${found(lens.findings ?? 0)}; ${lens.why}`
  }
  if (pass === 'verifier') {
    const dropped = record.findings.filter((f) => !f.kept).length
    const kept = record.findings.length - dropped
    return record.findings.length === 0 ? null : `kept ${kept}, dropped ${dropped}`
  }
  if (pass === 'cross') {
    const linked = record.findings.filter((f) => f.sameAs !== undefined).length
    return linked === 0 ? null : `linked ${linked} as repeats of another finding`
  }
  if (pass === 'tiebreak') {
    const settled = record.findings.filter((f) => f.tiebreak !== undefined).length
    return settled === 0 ? null : `settled ${settled}`
  }
  return null
}

function passesOf(record: StoredReviewRecord, usage: readonly StoredPassUsage[]) {
  const mine = usage.filter((u) => u.jobId === record.jobId)
  const attempt = mine.length === 0 ? null : Math.max(...mine.map((u) => u.attempt))
  const rows = mine.filter((u) => u.attempt === attempt)
  const passes: DetailPass[] = []
  for (const pass of PASS_ORDER) {
    const own = rows.filter((u) => u.pass === pass)
    if (own.length > 0) {
      passes.push({
        pass,
        ran: true,
        result: resultOf(pass, record),
        durationMs: sum(own.map((u) => u.durationMs)),
        costUsd: sum(own.map((u) => u.costUsd)),
      })
      continue
    }
    const lens = record.lenses.find((l) => l.lens === pass)
    if (lens !== undefined && !lens.ran) {
      passes.push({
        pass,
        ran: false,
        result: resultOf(pass, record),
        durationMs: null,
        costUsd: null,
      })
    }
  }
  return { attempt, passes }
}

/** The stored big-review facts, cut to what the page lists. */
const bigView = (big: KeptBig | undefined): PullDetail['big'] =>
  big === undefined
    ? null
    : {
        ...big,
        ...(big.shape === undefined
          ? {}
          : { planned: shapeSentence(big.shape, big.byFolder === true) }),
        notReached: big.notReached.slice(0, DETAIL_FILES),
        ...(big.inPart === undefined ? {} : { inPart: big.inPart.slice(0, DETAIL_FILES) }),
        skimmed: big.skimmed.slice(0, DETAIL_FILES),
      }

/**
 * How a finding stands, as its comment would say it (`standingOf` in reviewTextInput.ts): to fix first, or able to
 * wait. Nothing is said where it is not known: with `fix_first` off, with no view of the holding findings, or when a
 * serious finding stands and none was named.
 */
function standingFrom(
  input: DetailInput,
  shown: readonly DetailFinding[],
): (finding: DetailFinding) => Standing {
  const first = new Set((input.holding ?? []).filter((h) => h.fixFirst === true).map((h) => h.id))
  const unranked =
    input.fixFirst === false ||
    input.holding === undefined ||
    (first.size === 0 &&
      shown.some(
        (f) =>
          f.posted === 'listed' && (f.postedSeverity === 'major' || f.postedSeverity === 'blocker'),
      ))
  return (finding) => {
    if (finding.holdId !== null && first.has(finding.holdId) && input.fixFirst !== false) {
      return input.merged === true ? 'follow_up' : 'fix'
    }
    return unranked ? 'unknown' : 'wait'
  }
}

/** The page's account of the newest review; null when nothing was kept of one. */
export function pullDetail(input: DetailInput): PullDetail | null {
  const { record } = input
  if (record === null) return null
  const { attempt, passes } = passesOf(record, input.usage)
  const { all, posted } = postedViewOfRecord(record, input.dismissals ?? [], input.foldDuplicates)
  const inFull = record.coverage.readInFull
  const diffOnly = record.coverage.diffOnly
  const listed = findingsOf(all, input.holding ?? [], posted)
  // a finding the owner dismissed after the review was kept still stands in the record, but it holds nothing now: it is
  // in no count, and not in the text for the author
  const dismissedNow = new Set(
    (input.holding ?? []).filter((h) => h.dismissed === true).map((h) => h.id),
  )
  const since = new Set(
    listed
      .filter((f) => f.holdId !== null && dismissedNow.has(f.holdId) && f.posted !== 'dismissed')
      .map((f) => f.id),
  )
  const standing =
    since.size === 0
      ? posted
      : postedView(
          all.map((f) => (since.has(f.id) ? { ...f, dismissed: true as const } : f)),
          record.postedKind,
          record.coverage.foldDuplicates ?? input.foldDuplicates ?? true,
        )
  const shown = listed.filter((f) => !since.has(f.id))
  const requestUnconfirmed =
    record.coverage.requestIntent === true && record.postedKind === 'nothing'
  return {
    ...(requestUnconfirmed ? { requestUnconfirmed: true as const } : {}),
    jobId: record.jobId,
    headSha: record.headSha,
    gate: record.gate,
    reasons: record.reasons,
    postedKind: record.postedKind,
    reviewedAt: iso(record.createdAt),
    model: record.model,
    costUsd: record.costUsd,
    costPartial: record.costPartial,
    outputTokens: record.outputTokens,
    attempt,
    findings: listed,
    counts: standing.standing,
    blocking: standing.blocking,
    blockingQuestions: standing.blockingQuestions,
    dismissed: standing.dismissed,
    findingsCut: record.findings.length > DETAIL_FINDINGS,
    passes,
    totalMs: sum(passes.map((p) => p.durationMs)),
    filesInFull: inFull.slice(0, DETAIL_FILES),
    filesDiffOnly: diffOnly.slice(0, DETAIL_FILES),
    filesOpenedOnly: (record.coverage.openedOnly ?? []).slice(0, DETAIL_FILES),
    big: bigView(record.coverage.big),
    filesCut: inFull.length > DETAIL_FILES || diffOnly.length > DETAIL_FILES,
    refusedTools: refusedToolSentences(readRefusedTools(record.coverage.refusedTools)),
    scan: readScan(record.coverage.scan),
    forAuthor:
      !requestUnconfirmed && (record.postedKind === 'nothing' || record.postedKind === 'draft')
        ? authorMarkdown(shown, record.headSha, record.repo, {
            standing: standingFrom(input, shown),
            deleted: record.coverage.deleted,
          })
        : null,
  }
}

/**
 * The draft waiting for the owner: the newest outcome, when it is a private draft with its GitHub review id (and the
 * job that left it).
 */
export function waitingDraft(
  outcomes: readonly StoredOutcome[],
): { reviewId: number; headSha: string; jobId: number } | null {
  const newest = [...outcomes].sort((a, b) => b.outcomeAt - a.outcomeAt || b.jobId - a.jobId)[0]
  if (newest === undefined || newest.reviewId === null) return null
  return newest.kind === 'draft' || newest.kind === 'needs_you'
    ? { reviewId: newest.reviewId, headSha: newest.postedHead, jobId: newest.jobId }
    : null
}
