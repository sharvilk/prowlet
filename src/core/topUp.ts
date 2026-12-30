// How the top-up gets every unread file opened. A model given a long list opens part of it and answers, so the files
// go out in short lists, one pass after another, and what the coverage proof still shows unread is asked for once more.
//
//   unread files, most important first ─► lists of TOPUP_BATCH_FILES ─► one pass each
//        ─► still unread or read in part ─► a second set of lists, naming the changed lines nobody read
//
// It ends when every file is read, each has been asked for TOPUP_MAX_ASKS times, TOPUP_MAX_BATCHES passes have run,
// TOPUP_FAILURES_IN_A_ROW passes in a row did not finish, the caller says nothing more can be gained, or, where the
// reading is for an approval, a file asked for twice is still unread or the passes left cannot hold what is. What is read
// is never taken from a model's answer: the caller's `unread` works it out from the Reads every time.

import { passBudgetUsd } from './budget.js'
import type { PassName } from './budget.js'
import { noReadCanCover } from './coverage.js'
import type { Coverage } from './coverage.js'
import { comparablePath } from './diffParse.js'
import { isDocumentPath, isTestPath, READ_PASS_MAX_FILES } from './docsAndTests.js'
import { fingerprintOf } from './earlierFindings.js'
import { classifyPath } from './fileKinds.js'
import { overlap, SEVERITIES } from './findings.js'
import type { Finding } from './findings.js'
import type { TopUpTarget } from './prompts.js'
import { DEFAULT_BIG_MIN_FILES } from './reviewSettings.js'

/** The most files one pass is asked to open: with up to about this many it opens nearly all, with 20 or more few. */
export const TOPUP_BATCH_FILES = 8

/** Passes beyond one for every file, for asking again. */
const TOPUP_SPARE_BATCHES = 3

/**
 * The most passes the top-up of one review runs (of one part, in a large review): every file of the largest
 * ordinary review, one under the bar a large one starts at, is asked for once, with a few passes left to ask again.
 */
export const TOPUP_MAX_BATCHES =
  Math.ceil((DEFAULT_BIG_MIN_FILES - 1) / TOPUP_BATCH_FILES) + TOPUP_SPARE_BATCHES
/** The least one list should be given of a review's money, in dollars: 7 in 10 measured passes cost less. */
export const TOPUP_LEAST_USD = 0.25

/**
 * What a list after the first must leave of the review's money for what has to run after it, in dollars. In 97 of 100
 * measured reviews all of that cost less, and each check's share of it covers what 9 in 10 such checks cost. A
 * cross-examination or a verifier that runs out of money loses the whole review, and a follow-up check that does
 * leaves every earlier finding open; a list not run costs only an approval.
 */
export const CHECKS_LEAST_USD = 2.5

/** Whether a list that may spend `listUsd` of the `leftUsd` could leave the checks less than they need. */
export const starvesTheChecks = (listUsd: number, leftUsd: number): boolean =>
  leftUsd - listUsd < CHECKS_LEAST_USD

/** How often one file is asked for. A file still unread after that stays unread. */
export const TOPUP_MAX_ASKS = 2

/** This many passes in a row that did not finish: more of them would only cost time and money. */
export const TOPUP_FAILURES_IN_A_ROW = 2

/**
 * What the top-up must still open: each required file no Read covered in full, with the changed hunks no Read
 * covered. A file with no hunks at all (a rename or a mode change) gets an empty list, which means "all of it". A
 * file whose changed lines no Read can show (`noReadCanCover`) is not asked for.
 */
export function topUpTargets(coverage: Coverage): TopUpTarget[] {
  return coverage.required
    .filter((file) => !file.covered && file.unreadable === undefined && !noReadCanCover(file))
    .map((file) => ({
      path: file.path,
      hunks: file.hunks.filter((hunk) => !hunk.covered).map(({ start, end }) => ({ start, end })),
    }))
}

/** Risk files first and tests and documents last, so an end that comes early leaves what matters least. */
function rank(path: string): number {
  if (classifyPath(path).length > 0) return 0
  return isDocumentPath(path) || isTestPath(path) ? 2 : 1
}

const unreadLines = (target: TopUpTarget): number =>
  target.hunks.reduce((sum, hunk) => sum + hunk.end - hunk.start + 1, 0)

/** By rank, then the most unread lines first; files that tie keep the diff's order. */
function mostImportantFirst(targets: readonly TopUpTarget[]): TopUpTarget[] {
  return [...targets].sort((a, b) => rank(a.path) - rank(b.path) || unreadLines(b) - unreadLines(a))
}

/**
 * The passes a list shares the money with: the `lists` still to run of its round and `after`. Where that would give it
 * less than TOPUP_LEAST_USD, it shares as though fewer lists followed, down to itself alone, so the passes after the
 * top-up keep their weight against it. `money` is null where the review has no limit.
 */
export function listAhead(
  lists: number,
  after: readonly PassName[],
  money: { totalUsd: number; spentUsd: number } | null,
): PassName[] {
  const sharing = (count: number): PassName[] => [
    ...Array<PassName>(count).fill('top-up'),
    ...after,
  ]
  let count = lists
  while (
    money !== null &&
    count > 1 &&
    passBudgetUsd({ ...money, ahead: sharing(count) }) < TOPUP_LEAST_USD
  ) {
    count--
  }
  return sharing(count)
}

/** `stop` ends the top-up: the review is over, or no later pass could get more than this one did. */
export type BatchOutcome = 'read' | 'failed' | 'stop'

/** Set where the reading is for an approval, which needs every required file read in full. */
export type ForApproval = {
  /** Whether a pass other than the top-up can still open the file, up to READ_PASS_MAX_FILES such files. */
  readElsewhere: (path: string) => boolean
}

/** How many of `targets` only the top-up can still get read. */
function needingTopUp(targets: readonly TopUpTarget[], approval: ForApproval): number {
  const elsewhere = targets.filter(({ path }) => approval.readElsewhere(path)).length
  return targets.length - Math.min(elsewhere, READ_PASS_MAX_FILES)
}

/** Resolves to true when it leaves unread what no approval can do without. */
export async function inBatches(spec: {
  approval?: ForApproval | undefined
  /** What is unread now, by the coverage proof. */
  unread: () => TopUpTarget[]
  /**
   * Asked before every pass, with the lists still to run of this round: whether no more reading can change anything,
   * or there is no money for it.
   */
  gainless: (left: number) => Promise<boolean>
  /** Runs one pass. `left` counts the lists still to run of this round, this one included. */
  ask: (batch: TopUpTarget[], left: number) => Promise<BatchOutcome>
}): Promise<boolean> {
  const asks = new Map<string, number>()
  let batches = 0
  let failures = 0
  /**
   * No approval can come of further passes: more is unread than the passes left can be asked to open, or a file
   * stayed unread though it has been asked for as often as any is.
   */
  const outOfReach = (): boolean => {
    if (spec.approval === undefined) return false
    const unread = spec.unread()
    const given = unread.filter(({ path }) => (asks.get(path) ?? 0) >= TOPUP_MAX_ASKS)
    const room = (TOPUP_MAX_BATCHES - batches) * TOPUP_BATCH_FILES
    return needingTopUp(unread, spec.approval) > room || needingTopUp(given, spec.approval) > 0
  }
  for (let round = 0; round < TOPUP_MAX_ASKS; round++) {
    const list = mostImportantFirst(
      spec.unread().filter((target) => (asks.get(target.path) ?? 0) === round),
    )
    const lists = Math.ceil(list.length / TOPUP_BATCH_FILES)
    for (let at = 0; at < lists; at++) {
      const left = Math.min(lists - at, TOPUP_MAX_BATCHES - batches)
      if (batches >= TOPUP_MAX_BATCHES || outOfReach() || (await spec.gainless(left)))
        return outOfReach()
      // a pass before this one may have opened some of these without being asked
      const still = new Map(spec.unread().map((target) => [target.path, target]))
      const batch = list
        .slice(at * TOPUP_BATCH_FILES, (at + 1) * TOPUP_BATCH_FILES)
        .flatMap(({ path }) => still.get(path) ?? [])
      if (batch.length === 0) continue
      for (const { path } of batch) asks.set(path, round + 1)
      batches++
      const outcome = await spec.ask(batch, left)
      failures = outcome === 'failed' ? failures + 1 : 0
      if (outcome === 'stop' || failures >= TOPUP_FAILURES_IN_A_ROW) return outOfReach()
    }
  }
  return outOfReach()
}

const lastLine = (finding: Finding): number | null => finding.endLine ?? finding.line

/** One report made twice says it about the same lines, or in the same words about lines that touch. */
function saidTwice(a: Finding, b: Finding): boolean {
  const general = a.line === null && b.line === null
  if (!general && !overlap(a, b)) return false
  const sameLines = !general && a.line === b.line && lastLine(a) === lastLine(b)
  return sameLines || a.body === b.body
}

/**
 * The findings of a later pass without those an earlier one already reported: the same file, category and title on the
 * same lines, or on overlapping ones (or both without one) in the same words, no more severe. One rated higher is kept and checked on its own.
 */
export function unrepeated(findings: readonly Finding[], earlier: readonly Finding[]): Finding[] {
  return findings.filter((finding) => {
    const key = fingerprintOf(finding.path, finding.category, finding.title)
    return !earlier.some(
      (one) =>
        comparablePath(one.path) === comparablePath(finding.path) &&
        fingerprintOf(one.path, one.category, one.title) === key &&
        saidTwice(one, finding) &&
        SEVERITIES.indexOf(one.severity) >= SEVERITIES.indexOf(finding.severity),
    )
  })
}
