// What a follow-up review reads when `[rereview] mode` is "reuse": only what changed since the last reviewed head.
// Pure: the diffs are text handed in, and git is run elsewhere (ports/reviewRunner.ts).
//
//   earlier review (head A, base a)         this review (head B, base b)
//   git diff --full-index a...A  ──┐        git diff --full-index b...B  ──┐   (compared only; the review itself reads
//                                           git's default diff, and a delta's text is cut from that one)
//                     ▼                                       ▼
//              patchesByPath                            patchesByPath      one patch per file, `index` lines left out (a binary's kept)
//                     └──────────────┬────────────────────────┘
//                                    ▼  decideSince
//      same base and every patch the same, no file gone ─► unchanged   (no pass runs; the earlier findings stand)
//      else the files whose patch differs, plus the files the earlier findings are about
//                                    ─► delta { files, diff }          (the lenses read only these)
//      nothing to read, or every changed file ─► full                  (a delta that saves nothing is a full review)
//
// Patches are compared, never commit ranges: a merge of the base or a rebase moves commits and blob ids but leaves the
// pull request's own patch of a file as it was, and that file is not read again. The `index` line names blobs, which
// a moved base changes without the patch changing, so it is left out of the comparison.

import { comparablePath, parseDiff } from './diffParse.js'
import type { FailureKind } from './engineTypes.js'
import { HEX40 } from './hex40.js'
import type { PanelReviewResult } from './panel.js'
import { panelVerdict } from './panelVerdict.js'
import type { PanelResult, ReviewScope } from './panelResult.js'
import { approvesWithMinors } from './publication-policy.js'
import type { MinorsSettings } from './publication-types.js'
import type { RereviewMode } from './retention.js'
import type { PublishMode } from './watch-scope.js'
import type { StoredReviewRecord } from './watch-ports.js'

/** The earlier reviewed head, as far as the delta needs it. */
export type SinceLast = {
  /** The head the last review read. */
  headSha: string
  /** The base commit that review diffed against. */
  baseSha: string
  /** The paths its findings are about, which are read again whatever changed. */
  files: readonly string[]
}

/** An `index` line's new-side blob id (full length: the compared diffs are made with `--full-index`), and its mode if it has one. */
const NEW_BLOB = /^index [0-9a-f,]+\.\.([0-9a-f]+)( \d+)?$/

/**
 * One file's patch: its text as git wrote it, the text compared (without the `index` line, except a binary's mode),
 * and the new blob id of each section that has no hunk (a binary), compared for equality (the ids are full length).
 */
type Patch = { raw: string; compared: string; blobs: string[] }

const samePatch = (a: Patch | undefined, b: Patch): boolean =>
  a !== undefined &&
  a.compared === b.compared &&
  a.blobs.length === b.blobs.length &&
  a.blobs.every((blob, at) => blob === b.blobs[at])

/** A diff cut into one patch per file, keyed by the file's path in its comparable form. */
export function patchesByPath(diff: string): Map<string, Patch> {
  const patches = new Map<string, Patch>()
  const lines = diff.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  const sections: string[][] = []
  for (const line of lines) {
    // A hunk line always starts with a space, a plus, a minus or a backslash, so this only ever starts a file.
    if (line.startsWith('diff --git ')) sections.push([line])
    else sections[sections.length - 1]?.push(line)
  }
  sections.forEach((section, index) => {
    const raw = section.join('\n')
    const path = parseDiff(`${raw}\n`).files[0]?.path
    // A section whose path cannot be read is never equal to anything, so it always counts as changed.
    const key = path === undefined ? `\0unread:${index}` : comparablePath(path)
    const header = section.findIndex((line) => line.startsWith('@@'))
    // The `index` line is left out where hunks show what changed. A section with no hunk (a binary file) is shown by
    // nothing else, so its new blob and mode are kept: a push that swaps the file is a change.
    let blob = ''
    const compared = section
      .flatMap((line, at) => {
        if (!line.startsWith('index ') || (header !== -1 && at > header)) return [line]
        if (header !== -1) return []
        const match = NEW_BLOB.exec(line)
        if (match === null) return [line]
        blob = match[1] ?? ''
        return [`index ..${match[2] ?? ''}`]
      })
      .join('\n')
    const seen = patches.get(key)
    patches.set(
      key,
      seen === undefined
        ? { raw, compared, blobs: [blob] }
        : {
            raw: `${seen.raw}\n${raw}`,
            compared: `${seen.compared}\n${compared}`,
            blobs: [...seen.blobs, blob],
          },
    )
  })
  return patches
}

export type SinceDecision =
  { kind: 'unchanged' } | { kind: 'delta'; files: string[]; diff: string } | { kind: 'full' }

export type SinceInput = {
  /** The pull request's diff at the earlier reviewed head, against its own base. */
  before: string
  /** The pull request's diff now. */
  after: string
  /** The base commit is the same as in the earlier review. */
  sameBase: boolean
  /** The paths the earlier findings are about. */
  findingFiles: readonly string[]
  /** The files git lists as changed now, in git's order. */
  changedFiles: readonly string[]
  /**
   * The diff the review itself reads (git's default ids), which the delta's text is cut from. `before` and `after`
   * are only compared, and carry full-length blob ids. Left out, the delta is cut from `after`.
   */
  shown?: string
}

/** What a follow-up review reads: nothing (the diff is the same), the files that changed, or the whole pull request. */
export function decideSince(input: SinceInput): SinceDecision {
  const before = patchesByPath(input.before)
  const after = patchesByPath(input.after)
  const gone = [...before.keys()].some((key) => !after.has(key))
  const changed = new Set<string>()
  for (const [key, patch] of after) {
    if (!samePatch(before.get(key), patch)) changed.add(key)
  }
  if (input.sameBase && !gone && changed.size === 0) return { kind: 'unchanged' }

  const wanted = new Set(changed)
  for (const path of input.findingFiles) wanted.add(comparablePath(path))
  const files = input.changedFiles.filter((path) => wanted.has(comparablePath(path)))
  if (files.length === 0 || files.length >= input.changedFiles.length) return { kind: 'full' }
  // A file git lists that the diff text does not show is not something a delta can vouch for.
  const shown = input.shown === undefined ? after : patchesByPath(input.shown)
  if (files.some((path) => !after.has(comparablePath(path)) || !shown.has(comparablePath(path)))) {
    return { kind: 'full' }
  }
  const diff = files.map((path) => shown.get(comparablePath(path))?.raw ?? '').join('\n')
  return { kind: 'delta', files, diff: `${diff}\n` }
}

/**
 * Failures a full review would only repeat or fight, so none follows: the owner's stop, the tripwires (a path outside
 * the checkout, a forbidden tool), the limits that pause the service, a review budget spent (it caps one review) and a
 * prompt too large (the whole pull request's is larger still).
 */
export const NO_SECOND_TRY: ReadonlySet<FailureKind> = new Set([
  'aborted',
  'outside-read',
  'forbidden-tool',
  'usage-limit',
  'throttle',
  'admin-pause',
  'budget',
  'prompt-too-large',
])

/**
 * Whether the head, with approval switched on, would be approved on this reduced review's result: the repository's
 * approval switches are open and the review holds nothing or only minors its approval mode accepts. The same
 * `approvesWithMinors` the publish step uses decides the minors.
 */
export type WouldApprove = (panel: PanelResult) => boolean

export type ApprovalOutlook = MinorsSettings & {
  /** The repository's `approve`. */
  approve: boolean
  /** The repository's `publish`: only `post` approves. */
  publish: PublishMode
  /** The owner's approval switch. */
  ownerSwitch: boolean
  /** `[publishing] fold_duplicates`, which changes how the verdict counts findings. */
  foldDuplicates: boolean
}

/** The predicate for a repository's settings: false whenever no approval is possible there. */
export function wouldApproveUnder(outlook: ApprovalOutlook): WouldApprove {
  return (panel) => {
    // The switch in code is read only where an approval is decided; it is on, and a full review that finds it off
    // is only a wasted review, never an approval.
    if (!outlook.approve || outlook.publish !== 'post' || !outlook.ownerSwitch) return false
    const verdict = panelVerdict(panel, { foldDuplicates: outlook.foldDuplicates })
    return verdict.ok && approvesWithMinors(verdict.verdict, outlook)
  }
}

/**
 * Whether a reduced review's result is followed by a full review of the head, because only a full review may approve:
 * the review held nothing (PASS), or held only minors that approval, where it is possible, would accept, or it failed
 * in a way a full review may not share. Any other REVISE stands as a Comment, and a STOP always stands: a forbidden
 * tool attempt is a safety signal, and the other stops come from the whole diff and would stop again.
 */
export function needsFullReview(result: PanelReviewResult, wouldApprove?: WouldApprove): boolean {
  if (!result.ok) return !NO_SECOND_TRY.has(result.failure.kind)
  if (result.panel.gate === 'PASS') return true
  return result.panel.gate === 'REVISE' && wouldApprove?.(result.panel) === true
}

/**
 * The result of a full review that follows a delta or unchanged one which held nothing, could have been approved or
 * failed: the full review's panel with what both reviews spent added up (cost, passes and pass records), so the
 * owner's usage and the record show both, and `afterReduced` set so the history line can say why the passes are
 * doubled. A failure of the full review keeps what the first review spent too, and so does a first review that
 * failed. A first review that refused a forbidden tool call is returned as it is.
 */
export function joinReviews(
  first: PanelReviewResult,
  second: PanelReviewResult,
): PanelReviewResult {
  if (first.ok && first.panel.forbiddenRefused > 0) return first
  const usage = [...(first.passUsage ?? []), ...(second.passUsage ?? [])]
  const passUsage = usage.length === 0 ? {} : { passUsage: usage }
  const spent = first.ok ? first.panel.costUsd : (first.failure.spentUsd ?? 0)
  if (!second.ok) {
    const failure =
      spent > 0
        ? { ...second.failure, spentUsd: spent + (second.failure.spentUsd ?? 0) }
        : second.failure
    return { ...second, failure, ...passUsage, afterReduced: true }
  }
  const passRecords = [...(first.ok ? first.panel.passRecords : []), ...second.panel.passRecords]
  return {
    ...second,
    afterReduced: true,
    panel: {
      ...second.panel,
      costUsd: spent + second.panel.costUsd,
      passRecords,
      passes: passRecords.length,
    },
    ...passUsage,
  }
}

/**
 * What a follow-up may reuse, or undefined for a review of the whole pull request: only in "reuse" mode, only when
 * the newest record is of another head, was a review that held findings (REVISE) and was not handed to the owner
 * unread, and only when the owner did not ask for this head again. `held` is every finding that record held, before
 * the owner's dismissals, so the files they are about are read again.
 */
export function sinceFrom(input: {
  mode: RereviewMode
  job: { headSha: string; asked: number }
  record: StoredReviewRecord | null
  held: readonly { path: string }[]
}): SinceLast | undefined {
  const { record } = input
  if (input.mode !== 'reuse' || record === null) return undefined
  if (record.findingsUnreadable === true || record.gate !== 'REVISE') return undefined
  if (record.coverage.handedOver === true) return undefined
  if (record.headSha === input.job.headSha || input.job.asked > 0) return undefined
  if (!HEX40.test(record.headSha) || !HEX40.test(record.baseSha)) return undefined
  if (input.held.length === 0) return undefined
  return {
    headSha: record.headSha,
    baseSha: record.baseSha,
    files: [...new Set(input.held.map((finding) => finding.path))],
  }
}

/** What the history line says about a job that ran a reduced review and then a full one, so its pass count has a reason. */
export const AFTER_REDUCED_SENTENCE =
  'a reduced review ran first and a full review of the head followed, so the passes count both'

/** What the history line says about a review that read less than the whole pull request; nothing for a full one. */
export function scopeSentence(scope: ReviewScope | undefined): string {
  if (scope === 'delta') {
    return 'read only the files changed since the last review and the files its findings are about'
  }
  if (scope === 'unchanged') {
    return 'nothing changed in the pull request since the last review, so no review was run and its findings stand'
  }
  return ''
}
