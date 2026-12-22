// Runs the review engine on one queued job: finds PRowlet's own bare clone of the repository (making
// it the first time), makes sure the commits are in it, takes the pull request's diff and its list of
// changed files from git, and calls `runPanel`. The description and the commit messages are read from
// GitHub first, before anything is cloned. GitHub lists at most 250 commits of a pull request: for one with more,
// the messages are read with `git log` once the clone has the commits.
// Everything that goes wrong before the panel starts is returned as an engine failure with a sentence
// written here, so the caller handles it like any other failed review.
//
//   job ──► GET pull request, GET its commits  (description and commit messages, untrusted data for the intent lens;
//        │     a failed or short commit list fails the review; more than `max_commits` (when set) ─► too-big;
//        │     over 250 commits ─► git log --reverse base..head after the clone; commit text past the scan's sizes ─► too-big;
//        │     the prompt is cut only by the owner's limits, see pullTextCap.ts)
//        └► <state>/clones/<owner>/<name>.git exists?
//        │     no ─► store over its cap? ─► failure "the clone store is at its size limit ..."
//        │         └► git clone --bare --no-tags https://github.com/<owner>/<name>.git  (temporary folder, renamed in)
//        └► commit in the clone? no ─► git fetch origin +refs/pull/<n>/head (and the base commit by hash)
//        └► git diff <base>...<head>  (no external diff programs, no text conversion; git is ended once its output cannot fit
//        │     under the smaller of `max_diff_chars` (when set) and the size the pre-trust scan reads; past the scan's size the
//        │     review ends too-big, before any pass, since a cut scan is a hit that can never be posted)
//        └► git diff --name-only -z <base>...<head>  (the changed files, as git lists them)
//        └► `options.since` set (a follow-up in "reuse" mode)? hold the earlier reviewed head and base in the clone
//        │     (fetched once by id when absent), git diff --full-index <earlier base>...<earlier head> and the same for the
//        │     current pair (full-length blob ids, for the comparison only; the review reads the default diff above, so its
//        │     size is judged as in mode "full"), and compare those two file by
//        │     file (core/sinceLast.ts): same patches and base ─► `unchanged` (no pass, the earlier findings stand);
//        │     else the files whose patch changed plus the files the earlier findings are about ─► `delta`; any step
//        │     that fails, or a delta that is every changed file, ─► the whole pull request, as without `since`
//        └► pull request into the default branch only: git fetch the default branch's tip, then ls-tree / cat-file its REVIEW.md
//        │     (the correctness lens's repository rules, see baseReviewMd.ts); a failed fetch ─► checkout-failed;
//        │     steering or hidden text in it ends the review here, before any claude run;
//        │     then the repository's instruction files from the same tip (repoMemoryRead.ts): a file the scan refuses, or git
//        │     cannot read, is left out and named in the review's record, never a reason to end the review

//        └► runPanel(..)  ─► PanelReviewResult
//              a `delta` or `unchanged` result that is a PASS, or a REVISE the repository's approval would accept
//              (`options.wouldApprove`), or a failure a full review may not share ─► runPanel again over the whole
//              pull request in the same job, and the two results' cost, passes and usage are added up: only a full
//              review may approve. A STOP stands.
//
// The clone, the fetches, the diff and the list of changed files come from `repoAccess.ts`, which holds
// the rules for them (PRowlet's own git settings, the sign-in helper, the size checks, the bare-repository
// check). A stop request that lands during any git call returns the `aborted` failure, never a refusal, so
// the job goes back with no attempt counted.

import { fail } from '../core/engineTypes.js'
import { runPanel } from '../core/panel.js'
import { DEFAULT_LIMITS as SCAN_LIMITS, commitsPastScan, scanPreTrust } from '../core/pretrust.js'
import { decideSince, joinReviews, needsFullReview } from '../core/sinceLast.js'
import type { SinceDecision } from '../core/sinceLast.js'
import type { ProcessPort, ProgramFinder, Rng } from '../core/ports.js'
import type { Timeouts } from '../core/giveUp.js'
import type { Limits } from '../core/limits.js'
import {
  GITHUB_COMMIT_LIST_MAX,
  readCommitMessages,
  readPullDetails,
} from '../core/publishFacts.js'
import type { Sleep } from '../core/publishFacts.js'
import type { ReviewRunner } from '../core/reviewRecord.js'
import type { PassTracker, WorkspacePort } from '../core/runner.js'
import type { PassLedger } from './passLedger.js'
import type { GithubHttp } from '../core/watch-ports.js'
import type { ReviewJob, ReviewMd } from '../core/watch-types.js'
import { MAX_BASE_REF_CHARS } from '../core/github-parse.js'
import { HEX40 } from '../core/hex40.js'
import { regularFileId, reviewMdFrom } from './baseReviewMd.js'
import { readRepoMemory } from './repoMemoryRead.js'
import type { RepoMemory } from '../core/repoMemory.js'
import { capPullText } from './pullTextCap.js'
import { createRepoAccess } from './repoAccess.js'

export { credentialArgs } from './repoAccess.js'

/** The most bytes one UTF-8 character takes: a log of `n` characters is never longer than this times `n`. */
const MAX_UTF8_BYTES = 4
/** The pre-trust scan's input for a `REVIEW.md` alone: it is its own source, with nothing else to read. */
const reviewMdInput = (text: string) => ({
  title: '',
  body: '',
  commitMessages: [],
  diff: '',
  reviewMd: text,
})
/** Where the default branch's tip is kept in the clone. */
const DEFAULT_TIP_REF = 'refs/prowlet/default'

/** The ledger as the runner sees it: each run noted with the job it belongs to. */
export function forJob(ledger: PassLedger, jobId: number | null): PassTracker {
  return { begin: (pgid, folder) => ledger.begin({ pgid, folder, jobId }) }
}

export function gitReviewRunner(deps: {
  processes: ProcessPort
  workspace: WorkspacePort
  programs: ProgramFinder
  env: Readonly<Record<string, string | undefined>>
  /** `<state folder>/clones`: the folder PRowlet's own clones live in. */
  clonesDir: string
  /** A new clone is refused when the folder already uses at least this many bytes; null for no limit. */
  maxClonesBytes: number | null
  /** The owner's `[limits]`: each null until set. */
  limits: Limits
  /** How long a first clone and a fetch may take before git is ended. */
  timeouts: Pick<Timeouts, 'gitNetworkMs' | 'cloneMs'>
  /** GitHub, read-only: the description and the commit messages come from it. */
  github: () => GithubHttp
  /** The pinned login now; null before the settings are read, when no network command may run. Read at each network command. */
  account: () => string | null
  /** The shuffle that hides which lens found what. */
  rng: Rng
  /** Waits before the one retry of a transient read; a timer unless a test hands in another. */
  sleep?: Sleep
  claudeFile?: string
  /** Where each `claude` run is written down while it runs, with the job it belongs to. */
  passes?: PassLedger
  /** PRowlet's state folder, which no pass may read; each pass is started with a deny rule for it. */
  stateFolder?: string
  /** The state folder's real path when it is a link (read at each review); it gets its own deny rule. */
  stateFolderReal?: () => Promise<string | undefined>
  remote?: string
  /** Where a repository is cloned from; GitHub over https unless a test says otherwise. */
  remoteUrl?: (owner: string, name: string) => string
  /** Told once per clone when tidying it fails. */
  warn?: (line: string) => void
}): ReviewRunner {
  const sleep: Sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const access = createRepoAccess({
    processes: deps.processes,
    programs: deps.programs,
    env: deps.env,
    clonesDir: deps.clonesDir,
    maxClonesBytes: deps.maxClonesBytes,
    timeouts: deps.timeouts,
    account: deps.account,
    ...(deps.warn === undefined ? {} : { warn: deps.warn }),
    ...(deps.remote === undefined ? {} : { remote: deps.remote }),
    ...(deps.remoteUrl === undefined ? {} : { remoteUrl: deps.remoteUrl }),
  })
  const git = access.git

  /**
   * The description and the commit messages, read with the same login the publish step uses. The
   * intent lens checks the change against them, so a review that could not read them is not run: a
   * lens that checked a description it never saw would be a pass that proved nothing.
   */
  async function pullText(job: ReviewJob): Promise<
    | {
        ok: true
        body: string
        commitMessages: string[]
        commitCount: number | null
        listed: boolean
      }
    | { ok: false; detail: string; commits?: number }
  > {
    const unreadable = {
      ok: false as const,
      detail: "the pull request's text could not be read from GitHub for the review",
    }
    try {
      const repo = `${job.repo.owner}/${job.repo.name}`.toLowerCase()
      const http = deps.github()
      const read = await readPullDetails(http, repo, job.number, sleep)
      if (!read.ok) return unreadable
      const count = read.details.commitCount
      const max = deps.limits.maxCommits
      if (count !== null && max !== null && count > max) return { ...unreadable, commits: count }
      const body = read.details.rawBody
      // Past the 250 messages the endpoint lists, the list is read from the clone, once it has the commits.
      if (count !== null && count > GITHUB_COMMIT_LIST_MAX) {
        return { ok: true, body, commitMessages: [], commitCount: count, listed: false }
      }
      const commits = await readCommitMessages(http, repo, job.number, count, sleep)
      if (!commits.complete) return unreadable
      return { ok: true, body, commitMessages: commits.messages, commitCount: count, listed: true }
    } catch {
      return unreadable
    }
  }

  return async (job, options, signal) => {
    const cancelled = () => ({
      stage: 'workspace' as const,
      ...fail('aborted', 'the review was cancelled'),
    })
    const tooBig = (size: string) => ({
      stage: 'workspace' as const,
      ...fail(
        'too-big',
        `the pull request's diff is too big for one review (${size}; your max_diff_chars is ${deps.limits.maxDiffChars}); review it yourself`,
      ),
    })
    // The pre-trust scan reads a fixed amount of each source and treats a cut as a hit, which can never
    // be posted. A pull request past those sizes is sent to its owner now, before any paid pass.
    const diffPastScan = (size: string) => ({
      stage: 'workspace' as const,
      ...fail(
        'too-big',
        `the pull request's diff is larger than PRowlet can scan for hidden or steering text (${size}); review it yourself`,
      ),
    })
    const commitsPastScanFailure = () => ({
      stage: 'workspace' as const,
      ...fail(
        'too-big',
        "the pull request's commit messages are larger than PRowlet can scan for hidden or steering text; review it yourself",
      ),
    })
    const tooManyFiles = () => ({
      stage: 'workspace' as const,
      ...fail(
        'too-big',
        'the pull request changes more files than PRowlet can list for one review; review it yourself',
      ),
    })
    const tooManyCommits = (count: number) => ({
      stage: 'workspace' as const,
      ...fail(
        'too-big',
        `the pull request has more commits than your max_commits allows for one review (${count} commits; the limit is ${deps.limits.maxCommits}); review it yourself`,
      ),
    })
    const refuse = (detail: string) => ({
      stage: 'workspace' as const,
      ...fail('checkout-failed', detail),
    })
    if (!HEX40.test(job.headSha) || !HEX40.test(job.baseSha)) {
      return refuse('the pull request has no usable commit ids')
    }
    if (!Number.isSafeInteger(job.number) || job.number <= 0) {
      return refuse('the pull request has no usable number')
    }
    if (signal?.aborted) return cancelled()
    const dir = access.dirFor(job.repo.owner, job.repo.name)
    if (dir === null) return refuse('the repository name cannot be used for a local clone')
    // The description and the commits are read first: a pull request with more commits than can be
    // read is refused before anything is cloned, fetched or paid for.
    const text = await pullText(job)
    if (signal?.aborted) return cancelled()
    if (!text.ok) {
      return text.commits === undefined
        ? { stage: 'workspace' as const, ...fail('pull-unreadable', text.detail) }
        : tooManyCommits(text.commits)
    }
    if (text.listed && commitsPastScan(text.commitMessages)) return commitsPastScanFailure()

    const pull = {
      owner: job.repo.owner,
      name: job.repo.name,
      number: job.number,
      headSha: job.headSha,
      baseSha: job.baseSha,
    }
    const repo = await access.prepare(pull, signal)
    if (!repo.ok) {
      const { failure } = repo
      if (failure.kind === 'aborted') return cancelled()
      if (failure.kind === 'moved') {
        return {
          stage: 'workspace' as const,
          ...fail('pull-request-moved', 'the pull request moved since it was claimed'),
        }
      }
      return refuse(failure.kind === 'refused' ? failure.detail : 'the clone could not be prepared')
    }

    // The clone is in use until the panel is done with its checkout; its refs and use are given back on every path.
    try {
      const diff = await access.diff(
        dir,
        job.baseSha,
        job.headSha,
        deps.limits.maxDiffChars,
        signal,
      )
      if (!diff.ok) {
        const { failure } = diff
        if (failure.kind === 'aborted') return cancelled()
        if (failure.kind === 'diff-past-limit') {
          return failure.ownerLimit ? tooBig(failure.size) : diffPastScan(failure.size)
        }
        return refuse(failure.kind === 'refused' ? failure.detail : 'git could not make the diff')
      }

      const names = await access.changedFiles(dir, job.baseSha, job.headSha, signal)
      if (!names.ok) {
        const { failure } = names
        if (failure.kind === 'aborted') return cancelled()
        if (failure.kind === 'too-many-files') return tooManyFiles()
        return refuse(
          failure.kind === 'refused' ? failure.detail : 'git could not list the changed files',
        )
      }
      const changedFiles = names.value

      // A follow-up in "reuse" mode: what changed since the last reviewed head. Anything that goes wrong in working it
      // out (the earlier commits cannot be had, its diff is too big) is a full review, never a review of nothing.
      let since: SinceDecision = { kind: 'full' }
      if (options.since !== undefined) {
        const held = await access.holdEarlier(pull, options.since, signal)
        if (!held.ok && held.failure.kind === 'aborted') return cancelled()
        if (held.ok) {
          // The comparison needs exact blob ids, so both heads are diffed again with full-length ids, for the
          // comparison only: the review itself reads the default diff above, whose size is what the limits judge.
          const before = await access.diff(
            dir,
            options.since.baseSha,
            options.since.headSha,
            deps.limits.maxDiffChars,
            signal,
            { fullIndex: true },
          )
          if (!before.ok && before.failure.kind === 'aborted') return cancelled()
          const after = before.ok
            ? await access.diff(dir, job.baseSha, job.headSha, deps.limits.maxDiffChars, signal, {
                fullIndex: true,
              })
            : before
          if (!after.ok && after.failure.kind === 'aborted') return cancelled()
          if (before.ok && after.ok) {
            since = decideSince({
              before: before.value,
              after: after.value,
              shown: diff.value,
              sameBase: options.since.baseSha === job.baseSha,
              findingFiles: options.since.files,
              changedFiles,
            })
          }
        }
      }

      // GitHub lists at most 250 commits: for a longer pull request every message comes from the clone.
      // Oldest first, as GitHub lists them. Git is ended past the size the scan reads (plus the two
      // separator bytes each commit adds), since a pull request past it can never be posted.
      let commitMessages = text.commitMessages
      if (!text.listed) {
        const logBytes =
          SCAN_LIMITS.commitsTotalChars * MAX_UTF8_BYTES + 2 * (text.commitCount ?? 0)
        const log = await git(
          dir,
          [
            'log',
            '--no-color',
            '--reverse',
            '-z',
            '--format=%B',
            `${job.baseSha}..${job.headSha}`,
            '--',
          ],
          { ...(signal ? { signal } : {}), stdoutCap: logBytes },
        )
        if (log.aborted || signal?.aborted) return cancelled()
        if (log.stdoutTruncated) return commitsPastScanFailure()
        if (log.truncated || log.code !== 0) return refuse('git could not list the commit messages')
        commitMessages = log.stdout
          .split('\0')
          .slice(0, -1)
          .map((m) => m.replace(/\n$/, ''))
        if (commitMessages.length !== text.commitCount) {
          return {
            stage: 'workspace' as const,
            ...fail(
              'pull-unreadable',
              'git listed a different number of commits than GitHub reports',
            ),
          }
        }
        if (commitsPastScan(commitMessages)) return commitsPastScanFailure()
      }

      // The repository's own review rules (`REVIEW.md`) and instruction files (AGENTS, CLAUDE, CONTRIBUTING, the
      // readme), from the default branch's current tip: the head is the author's, so a file the pull request adds or
      // changes is never read here, and a pull request into any other branch gets none because its author can have
      // written that branch. The tip is fetched each time, not the job's base commit, so a fixed file counts when the
      // review is asked for again. A base name at the length cap may be a longer name cut to it, so it cannot vouch
      // for the default branch.
      let reviewMd: ReviewMd | null = null
      let repoMemory: RepoMemory | null = null
      if (job.baseRef === job.defaultBranch && job.baseRef.length < MAX_BASE_REF_CHARS) {
        const tip = await access.fetchInto(
          dir,
          `+refs/heads/${job.defaultBranch}:${DEFAULT_TIP_REF}`,
          signal,
        )
        if ('refusal' in tip) return refuse(tip.refusal)
        if (tip.aborted || signal?.aborted) return cancelled()
        if (tip.code !== 0)
          return refuse(
            'the default branch could not be fetched for its REVIEW.md and instruction files',
          )
        const tree = await git(dir, ['ls-tree', '-z', DEFAULT_TIP_REF, '--', 'REVIEW.md'], {
          ...(signal ? { signal } : {}),
        })
        if (tree.aborted || signal?.aborted) return cancelled()
        if (tree.truncated || tree.code !== 0)
          return refuse("git could not read the default branch's tree")
        const blob = regularFileId(tree.stdout)
        if (blob !== null) {
          const body = await git(dir, ['cat-file', 'blob', blob], { ...(signal ? { signal } : {}) })
          if (body.aborted || signal?.aborted) return cancelled()
          // A file past git's output cap arrives cut (stdoutTruncated): it is capped below, not refused.
          if (body.code !== 0 && !body.stdoutTruncated) {
            return refuse("git could not read the default branch's REVIEW.md")
          }
          reviewMd = reviewMdFrom(
            body.stdout,
            body.stdoutTruncated,
            deps.limits.promptReviewMdChars,
          )
          // Steering or hidden text in the file ends the review here, before any paid pass.
          if (reviewMd !== null && scanPreTrust(reviewMdInput(body.stdout)).hit) {
            return {
              stage: 'workspace' as const,
              ...fail('review-md-hit', "the repository's REVIEW.md has steering or hidden text"),
            }
          }
        }
        // The instruction files, from the same tip: a file the scan refuses, or git cannot read, is left out, not the review.
        const memory = await readRepoMemory(
          git,
          dir,
          DEFAULT_TIP_REF,
          deps.limits.promptRepoMemoryChars,
          signal,
        )
        if (!memory.ok) return memory.kind === 'aborted' ? cancelled() : refuse(memory.detail)
        repoMemory = memory.memory
      }

      const capped = capPullText(text.body, commitMessages, deps.limits)
      const ledger = deps.passes
      const real = await deps.stateFolderReal?.().catch(() => undefined)
      const panelDeps = {
        processes: deps.processes,
        workspace: deps.workspace,
        env: deps.env,
        programs: deps.programs,
        rng: deps.rng,
        ...(deps.claudeFile === undefined ? {} : { claudeFile: deps.claudeFile }),
        ...(deps.stateFolder === undefined ? {} : { stateFolder: deps.stateFolder }),
        ...(real === undefined ? {} : { stateFolderReal: real }),
        ...(ledger === undefined ? {} : { passes: forJob(ledger, job.jobId) }),
      }
      const wholeRequest = {
        repoDir: dir,
        commit: job.headSha,
        title: job.title,
        body: capped.body,
        commitMessages: capped.commitMessages,
        bodyCut: capped.bodyCut,
        commitsCut: capped.commitsCut,
        diff: diff.value,
        changedFiles,
        reviewMd,
        repoMemory,
        ...(signal === undefined ? {} : { signal }),
      }
      const partial =
        since.kind === 'unchanged'
          ? { unchanged: true as const }
          : since.kind === 'delta'
            ? { delta: { files: since.files, diff: since.diff } }
            : null
      let result = await runPanel(panelDeps, { ...wholeRequest, ...(partial ?? {}) }, options)
      // A review that read less than the whole pull request never approves: when nothing holds after it, when
      // approval would accept what it found, or when it failed in a way a full review may not share, the head gets a
      // full review in the same job, and only that one may approve. No full review follows a STOP, the owner's stop
      // or the tripwires (see NO_SECOND_TRY).
      if (
        partial !== null &&
        signal?.aborted !== true &&
        needsFullReview(result, options.wouldApprove)
      ) {
        result = joinReviews(result, await runPanel(panelDeps, wholeRequest, options))
      }
      // The full text goes on to the publish step, whose pre-trust scan must see what was cut.
      return result.ok ? { ...result, pullText: { body: text.body, commitMessages } } : result
    } finally {
      await access.release(pull)
    }
  }
}
