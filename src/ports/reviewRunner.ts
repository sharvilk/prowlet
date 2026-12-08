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
//        └► pull request into the default branch only: git fetch the default branch's tip, then ls-tree / cat-file its REVIEW.md
//        │     (the correctness lens's repository rules, see baseReviewMd.ts); a failed fetch ─► checkout-failed;
//        │     steering or hidden text in it ends the review here, before any claude run

//        └► runPanel(..)  ─► PanelReviewResult
//
// The clone is PRowlet's own, so git ignores the owner's global and system git configuration
// (GIT_CONFIG_GLOBAL=/dev/null, GIT_CONFIG_NOSYSTEM=1), and so does its attribute lookup
// (GIT_ATTR_NOSYSTEM=1, core.attributesFile=/dev/null), which would otherwise let the owner's
// `* -diff` turn every hunk into "Binary files differ". A folder under the clone's name must be a bare
// repository git can open, or the review fails and says so. The clone and the fetches are signed in by
// GitHub CLI's git credential helper, named for that one command with `-c credential.helper=!<gh>
// auth git-credential` (with an account pinned, a helper that asks `gh auth token --user=<login>`): the
// token is never in an argument, a file, the remote address or git's environment (GH_TOKEN and GITHUB_TOKEN are not passed on). Git is started with no standard input and
// in its own session, so it has no terminal to ask on, and GIT_TERMINAL_PROMPT=0 covers its own
// prompts. A fetch writes objects and refs under refs/prowlet/ in the clone and moves nothing else: no
// branch, no checkout, no submodules, no gc.
// A stop request that lands during any git call returns the `aborted` failure, never a refusal, so
// the job goes back with no attempt counted.

import { fail } from '../core/engineTypes.js'
import { USER_LOGIN } from '../core/github-parse.js'
import { formatSize } from '../core/history.js'
import { pathEntries } from '../core/pathEnv.js'
import { runPanel } from '../core/panel.js'
import { DEFAULT_LIMITS as SCAN_LIMITS, commitsPastScan, scanPreTrust } from '../core/pretrust.js'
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
import type { WorkspacePort } from '../core/runner.js'
import type { GithubHttp } from '../core/watch-ports.js'
import type { ReviewJob, ReviewMd } from '../core/watch-types.js'
import { MAX_BASE_REF_CHARS } from '../core/github-parse.js'
import { regularFileId, reviewMdFrom } from './baseReviewMd.js'
import { cloneDirFor, folderBytes, isFolder, makeClone } from './cloneStore.js'
import { capPullText } from './pullTextCap.js'

const GIT_TIMEOUT_MS = 2 * 60_000
/** The most bytes one UTF-8 character takes: a diff of `n` characters is never longer than this times `n`. */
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
const HEX40 = /^[0-9a-f]{40}$/
/** Git's own settings, over the clone's: nothing the clone names may start a program. */
const GIT_SAFE = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.attributesFile=/dev/null',
] as const
/**
 * Variables git needs, and where the owner's `gh` sign-in is (`gh` is git's credential helper and
 * inherits git's environment). No token variable is among them. `XDG_CONFIG_HOME` is not: it is given
 * to `gh` alone, inside the helper command, so git never reads the owner's files under it.
 */
const GIT_PASS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'USER', 'LOGNAME', 'GH_CONFIG_DIR']
const GITHUB_HTTPS = 'https://github.com'
const GITHUB_HOST = 'github.com'
const SAFE_PATH = /^[A-Za-z0-9_./@+:-]+$/

function gitEnvFor(source: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
  }
  for (const name of GIT_PASS) {
    const value = source[name]
    if (value === undefined) continue
    if (name === 'PATH') env[name] = pathEntries(value).join(':')
    else env[name] = value
  }
  return env
}

const shellQuote = (text: string): string =>
  SAFE_PATH.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`

/**
 * The settings that make git ask `gh` for the credential, for one command. Git runs the helper
 * through `sh`; `xdgConfigHome`, when the owner has one, is set for `gh` alone.
 *
 * With `account` the helper answers only `get`, with that login's token (`gh auth token --user=<login>`)
 * and the login as the username, so switching the active account in `gh` changes nothing for clones
 * and fetches either. The login is put into the shell text only when it passes the one login rule
 * (letters, digits, `-` and `_`, never first `-`); anything else throws.
 */
export function credentialArgs(
  gh: string,
  xdgConfigHome: string | undefined,
  account: string | null = null,
): string[] {
  // A shell prefix assignment, not `env`: `env` would read a `gh` path containing `=` as another assignment.
  const program =
    xdgConfigHome === undefined || xdgConfigHome === ''
      ? shellQuote(gh)
      : `XDG_CONFIG_HOME=${shellQuote(xdgConfigHome)} ${shellQuote(gh)}`
  if (account === null) {
    return ['-c', 'credential.helper=', '-c', `credential.helper=!${program} auth git-credential`]
  }
  if (!USER_LOGIN.test(account)) throw new Error('the pinned account is not a valid login')
  const helper =
    `f() { test "$1" = get || exit 0; t=$(${program} auth token --hostname ${GITHUB_HOST} --user=${account}) || exit 1; ` +
    `printf 'username=%s\\npassword=%s\\n' ${account} "$t"; }; f`
  return ['-c', 'credential.helper=', '-c', `credential.helper=!${helper}`]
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
  /** The pinned login now, or null for the account `gh` has active. Read at each network command. */
  account?: () => string | null
  /** The shuffle that hides which lens found what. */
  rng: Rng
  /** Waits before the one retry of a transient read; a timer unless a test hands in another. */
  sleep?: Sleep
  claudeFile?: string
  /** PRowlet's state folder, which no pass may read; each pass is started with a deny rule for it. */
  stateFolder?: string
  /** The state folder's real path when it is a link (read at each review); it gets its own deny rule. */
  stateFolderReal?: () => Promise<string | undefined>
  remote?: string
  /** Where a repository is cloned from; GitHub over https unless a test says otherwise. */
  remoteUrl?: (owner: string, name: string) => string
}): ReviewRunner {
  const env = gitEnvFor(deps.env)
  const sleep: Sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const remote = deps.remote ?? 'origin'
  const remoteUrl =
    deps.remoteUrl ?? ((owner: string, name: string) => `${GITHUB_HTTPS}/${owner}/${name}.git`)

  type Git = {
    code: number | null
    stdout: string
    truncated: boolean
    stdoutTruncated: boolean
    aborted: boolean
  }

  /** `dir` is where git runs (`-C`), or null for a command that names its own target (clone). */
  async function git(
    dir: string | null,
    args: readonly string[],
    options: {
      signal?: AbortSignal
      credential?: string[]
      cwd?: string
      timeoutMs?: number
      stdoutCap?: number
    } = {},
  ): Promise<Git> {
    const where = dir === null ? [] : ['-C', dir]
    try {
      const ran = await deps.processes.run(
        'git',
        [...GIT_SAFE, ...(options.credential ?? []), ...where, ...args],
        {
          cwd: dir ?? options.cwd ?? deps.clonesDir,
          env,
          timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
          endAtCap: true,
          group: true,
          ...(options.stdoutCap === undefined ? {} : { stdoutCap: options.stdoutCap }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
      )
      return {
        code: ran.timedOut ? null : ran.exit.code,
        stdout: ran.stdout,
        truncated: ran.truncated,
        stdoutTruncated: ran.stdoutTruncated ?? ran.truncated,
        aborted: ran.aborted,
      }
    } catch {
      return { code: null, stdout: '', truncated: false, stdoutTruncated: false, aborted: false }
    }
  }

  const fetchArgs = (refspec: string): string[] => [
    'fetch',
    '--no-tags',
    '--no-recurse-submodules',
    '--no-auto-gc',
    '--quiet',
    remote,
    refspec,
  ]

  const has = async (dir: string, commit: string, signal?: AbortSignal): Promise<boolean> =>
    (await git(dir, ['cat-file', '-e', `${commit}^{commit}`], { ...(signal ? { signal } : {}) }))
      .code === 0

  /** GitHub CLI's absolute path, looked up in the cleaned PATH; undefined when it is not installed. */
  const findGh = (): Promise<string | undefined> =>
    deps.programs.find('gh', env['PATH'] ?? '').catch(() => undefined)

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
    const dir = cloneDirFor(deps.clonesDir, job.repo.owner, job.repo.name)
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

    /** Signed-in git settings for one network command, or the sentence to refuse with. */
    const signIn = async (): Promise<{ args: string[] } | { refusal: string }> => {
      const gh = await findGh()
      if (gh === undefined) {
        return {
          refusal:
            'GitHub CLI (gh) was not found on PATH; PRowlet uses it to sign git in to GitHub',
        }
      }
      try {
        return { args: credentialArgs(gh, deps.env['XDG_CONFIG_HOME'], deps.account?.() ?? null) }
      } catch {
        return {
          refusal: 'the pinned GitHub account is not a valid login; run `prowlet init` again',
        }
      }
    }

    if (!(await isFolder(dir))) {
      if (deps.maxClonesBytes !== null) {
        let used: number
        try {
          used = await folderBytes(deps.clonesDir)
        } catch {
          return refuse(
            'the clone store could not be measured: not making a new clone; check that every folder under the clones folder is readable',
          )
        }
        if (used >= deps.maxClonesBytes) {
          return refuse(
            `the clone store is at its size limit (${formatSize(deps.maxClonesBytes)}): not making a new clone; raise [clones] max_gib in config.toml or remove clones you no longer need`,
          )
        }
      }
      const auth = await signIn()
      if ('refusal' in auth) return refuse(auth.refusal)
      if (signal?.aborted) return cancelled()
      let aborted = false
      let made: boolean
      try {
        made = await makeClone(deps.clonesDir, dir, async (tempDir, ownerDir) => {
          const cloned = await git(
            null,
            [
              'clone',
              '--bare',
              '--no-tags',
              '--quiet',
              '--',
              remoteUrl(job.repo.owner.toLowerCase(), job.repo.name.toLowerCase()),
              tempDir,
            ],
            {
              ...(signal ? { signal } : {}),
              credential: auth.args,
              cwd: ownerDir,
              timeoutMs: deps.timeouts.cloneMs,
            },
          )
          aborted = cloned.aborted || signal?.aborted === true
          return !aborted && cloned.code === 0
        })
      } catch {
        return refuse('the clone store could not be prepared')
      }
      if (aborted || signal?.aborted) return cancelled()
      if (!made) return refuse('the repository could not be cloned')
    }

    const checked = await git(null, ['--git-dir', dir, 'rev-parse', '--is-bare-repository'], {
      ...(signal ? { signal } : {}),
      cwd: deps.clonesDir,
    })
    if (checked.aborted || signal?.aborted) return cancelled()
    if (checked.code === null) return refuse('git could not check the local clone')
    if (checked.code !== 0 || checked.stdout.trim() !== 'true') {
      return refuse(
        `the clone of ${job.repo.owner}/${job.repo.name} is damaged; remove ${dir} and PRowlet makes a new one`,
      )
    }

    const fetchInto = async (refspec: string): Promise<Git | { refusal: string }> => {
      // Fetches add objects and nothing prunes them, so the size check that guards a first clone runs
      // before every fetch too.
      if (deps.maxClonesBytes !== null) {
        let used: number
        try {
          used = await folderBytes(deps.clonesDir)
        } catch {
          return {
            refusal:
              'the clone store could not be measured: not fetching; check that every folder under the clones folder is readable',
          }
        }
        if (used >= deps.maxClonesBytes) {
          return {
            refusal: `the clone store is at its size limit (${formatSize(deps.maxClonesBytes)}): not fetching; raise [clones] max_gib in config.toml or remove clones you no longer need`,
          }
        }
      }
      const auth = await signIn()
      if ('refusal' in auth) return auth
      return git(dir, fetchArgs(refspec), {
        ...(signal ? { signal } : {}),
        credential: auth.args,
        timeoutMs: deps.timeouts.gitNetworkMs,
      })
    }

    if (!(await has(dir, job.headSha, signal))) {
      if (signal?.aborted) return cancelled()
      const fetched = await fetchInto(
        `+refs/pull/${job.number}/head:refs/prowlet/pull/${job.number}`,
      )
      if ('refusal' in fetched) return refuse(fetched.refusal)
      if (fetched.aborted || signal?.aborted) return cancelled()
      if (fetched.code !== 0)
        return refuse('the pull request could not be fetched into the local clone')
      if (!(await has(dir, job.headSha, signal))) {
        if (signal?.aborted) return cancelled()
        const now = await git(
          dir,
          ['rev-parse', '--verify', '--quiet', `refs/prowlet/pull/${job.number}^{commit}`],
          { ...(signal ? { signal } : {}) },
        )
        const seen = now.stdout.trim()
        if (now.code === 0 && HEX40.test(seen) && seen !== job.headSha) {
          return {
            stage: 'workspace' as const,
            ...fail('pull-request-moved', 'the pull request moved since it was claimed'),
          }
        }
        return refuse('the commit is not in the local clone after fetching')
      }
    }
    if (!(await has(dir, job.baseSha, signal))) {
      if (signal?.aborted) return cancelled()
      const fetched = await fetchInto(`${job.baseSha}:refs/prowlet/base/${job.baseSha}`)
      if ('refusal' in fetched) return refuse(fetched.refusal)
      if (fetched.aborted || signal?.aborted) return cancelled()
      if (!(await has(dir, job.baseSha, signal))) {
        if (signal?.aborted) return cancelled()
        return refuse('the base commit is not in the local clone')
      }
    }
    // The diff is the text under review, so its output is not held to the port's 1 MiB cap. Git is ended
    // once its output cannot fit under the smaller of `max_diff_chars` and the size the pre-trust scan
    // reads (past that the scan cuts the diff, which is a hit and can never be posted), so the read has an
    // end and the model is never paid for a diff that could not be posted.
    const maxDiff = deps.limits.maxDiffChars
    const ownerLimit = maxDiff !== null && maxDiff <= SCAN_LIMITS.diffChars ? maxDiff : null
    const diffChars = ownerLimit ?? SCAN_LIMITS.diffChars
    const diffBytes = diffChars * MAX_UTF8_BYTES
    const pastLimit = (size: string) => (ownerLimit === null ? diffPastScan(size) : tooBig(size))
    const diff = await git(
      dir,
      [
        'diff',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        `${job.baseSha}...${job.headSha}`,
        '--',
      ],
      { ...(signal ? { signal } : {}), stdoutCap: diffBytes },
    )
    if (diff.aborted || signal?.aborted) return cancelled()
    if (diff.stdoutTruncated) return pastLimit(`over ${formatSize(diffBytes)}`)
    if (diff.truncated) return refuse('git printed more error text than the cap allows')
    if (diff.code !== 0) return refuse('git could not make the diff')
    if (diff.stdout.length > diffChars) return pastLimit(formatSize(Buffer.byteLength(diff.stdout)))

    const names = await git(
      dir,
      [
        'diff',
        '--name-only',
        '-z',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        `${job.baseSha}...${job.headSha}`,
        '--',
      ],
      { ...(signal ? { signal } : {}) },
    )
    if (names.aborted || signal?.aborted) return cancelled()
    // A name list cut at the output cap means thousands of changed files, more than one review can take.
    if (names.stdoutTruncated) return tooManyFiles()
    if (names.truncated || names.code !== 0) {
      return refuse('git could not list the changed files')
    }
    const changedFiles = names.stdout.split('\0').filter((path) => path !== '')

    // GitHub lists at most 250 commits: for a longer pull request every message comes from the clone.
    // Oldest first, as GitHub lists them. Git is ended past the size the scan reads (plus the two
    // separator bytes each commit adds), since a pull request past it can never be posted.
    let commitMessages = text.commitMessages
    if (!text.listed) {
      const logBytes = SCAN_LIMITS.commitsTotalChars * MAX_UTF8_BYTES + 2 * (text.commitCount ?? 0)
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

    // The repository's own review rules, from the default branch's current tip: the head is the
    // author's, so a REVIEW.md the pull request adds or changes is never read here, and a pull request
    // into any other branch gets none because its author can have written that branch. The tip is
    // fetched each time, not the job's base commit, so a fixed file counts when the review is asked for
    // again. A base name at the length cap may be a longer name cut to it, so it cannot vouch for the
    // default branch.
    let reviewMd: ReviewMd | null = null
    if (job.baseRef === job.defaultBranch && job.baseRef.length < MAX_BASE_REF_CHARS) {
      const tip = await fetchInto(`+refs/heads/${job.defaultBranch}:${DEFAULT_TIP_REF}`)
      if ('refusal' in tip) return refuse(tip.refusal)
      if (tip.aborted || signal?.aborted) return cancelled()
      if (tip.code !== 0) return refuse('the default branch could not be fetched for its REVIEW.md')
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
        reviewMd = reviewMdFrom(body.stdout, body.stdoutTruncated, deps.limits.promptReviewMdChars)
        // Steering or hidden text in the file ends the review here, before any paid pass.
        if (reviewMd !== null && scanPreTrust(reviewMdInput(body.stdout)).hit) {
          return {
            stage: 'workspace' as const,
            ...fail('review-md-hit', "the repository's REVIEW.md has steering or hidden text"),
          }
        }
      }
    }

    const capped = capPullText(text.body, commitMessages, deps.limits)
    const real = await deps.stateFolderReal?.().catch(() => undefined)
    const result = await runPanel(
      {
        processes: deps.processes,
        workspace: deps.workspace,
        env: deps.env,
        programs: deps.programs,
        rng: deps.rng,
        ...(deps.claudeFile === undefined ? {} : { claudeFile: deps.claudeFile }),
        ...(deps.stateFolder === undefined ? {} : { stateFolder: deps.stateFolder }),
        ...(real === undefined ? {} : { stateFolderReal: real }),
      },
      {
        repoDir: dir,
        commit: job.headSha,
        title: job.title,
        body: capped.body,
        commitMessages: capped.commitMessages,
        bodyCut: capped.bodyCut,
        commitsCut: capped.commitsCut,
        diff: diff.stdout,
        changedFiles,
        reviewMd,
        ...(signal === undefined ? {} : { signal }),
      },
      options,
    )
    // The full text goes on to the publish step, whose pre-trust scan must see what was cut.
    return result.ok ? { ...result, pullText: { body: text.body, commitMessages } } : result
  }
}
