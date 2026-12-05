// Runs the review engine on one queued job: finds PRowlet's own bare clone of the repository (making
// it the first time), makes sure the commits are in it, takes the pull request's diff and its list of
// changed files from git, and calls `runPanel`. The description and the commit messages are read from
// GitHub first, before anything is cloned: a pull request with more than 250 commits ends as too big.
// Everything that goes wrong before the panel starts is returned as an engine failure with a sentence
// written here, so the caller handles it like any other failed review.
//
//   job ──► GET pull request, GET its commits  (description and commit messages, untrusted data for the intent lens;
//        │     a failed or short commit list fails the review; over 250 commits ─► too-big; capped, see pullTextCap.ts)
//        └► <state>/clones/<owner>/<name>.git exists?
//        │     no ─► store over its cap? ─► failure "the clone store is at its size limit ..."
//        │         └► git clone --bare --no-tags https://github.com/<owner>/<name>.git  (temporary folder, renamed in)
//        └► commit in the clone? no ─► git fetch origin +refs/pull/<n>/head (and the base commit by hash)
//        └► git diff <base>...<head>  (no external diff programs, no text conversion)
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
// auth git-credential`: the token is never in an argument, a file, the remote address or git's
// environment (GH_TOKEN and GITHUB_TOKEN are not passed on). Git is started with no standard input and
// in its own session, so it has no terminal to ask on, and GIT_TERMINAL_PROMPT=0 covers its own
// prompts. A fetch writes objects and refs under refs/prowlet/ in the clone and moves nothing else: no
// branch, no checkout, no submodules, no gc.
// A stop request that lands during any git call returns the `aborted` failure, never a refusal, so
// the job goes back with no attempt counted.

import { fail } from '../core/engineTypes.js'
import { formatSize } from '../core/history.js'
import { pathEntries } from '../core/pathEnv.js'
import { runPanel } from '../core/panel.js'
import { scanPreTrust } from '../core/pretrust.js'
import type { ProcessPort, ProgramFinder, Rng } from '../core/ports.js'
import { MAX_COMMIT_MESSAGES, readCommitMessages, readPullDetails } from '../core/publishFacts.js'
import type { Sleep } from '../core/publishFacts.js'
import type { ReviewRunner } from '../core/reviewRecord.js'
import { CLONE_TIMEOUT_MS, NETWORK_TIMEOUT_MS } from '../core/runner.js'
import type { WorkspacePort } from '../core/runner.js'
import type { GithubHttp } from '../core/watch-ports.js'
import type { ReviewJob, ReviewMd } from '../core/watch-types.js'
import { MAX_BASE_REF_CHARS } from '../core/github-parse.js'
import { regularFileId, reviewMdFrom } from './baseReviewMd.js'
import { cloneDirFor, folderBytes, isFolder, makeClone } from './cloneStore.js'
import { OUTPUT_CAP } from './process.js'
import { capPullText } from './pullTextCap.js'

const GIT_TIMEOUT_MS = 2 * 60_000
// A diff longer than this is not reviewed: at about 3.5 characters per token it would take most of
// a 200,000-token window, leaving no room for the instructions and the files the reviewer reads.
export const MAX_REVIEW_DIFF_CHARS = 500_000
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
 */
export function credentialArgs(gh: string, xdgConfigHome: string | undefined): string[] {
  // A shell prefix assignment, not `env`: `env` would read a `gh` path containing `=` as another assignment.
  const program =
    xdgConfigHome === undefined || xdgConfigHome === ''
      ? shellQuote(gh)
      : `XDG_CONFIG_HOME=${shellQuote(xdgConfigHome)} ${shellQuote(gh)}`
  return ['-c', 'credential.helper=', '-c', `credential.helper=!${program} auth git-credential`]
}

export function gitReviewRunner(deps: {
  processes: ProcessPort
  workspace: WorkspacePort
  programs: ProgramFinder
  env: Readonly<Record<string, string | undefined>>
  /** `<state folder>/clones`: the folder PRowlet's own clones live in. */
  clonesDir: string
  /** A new clone is refused when the folder already uses at least this many bytes. */
  maxClonesBytes: number
  /** GitHub, read-only: the description and the commit messages come from it. */
  github: () => GithubHttp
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
    options: { signal?: AbortSignal; credential?: string[]; cwd?: string; timeoutMs?: number } = {},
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
  async function pullText(
    job: ReviewJob,
  ): Promise<
    | { ok: true; body: string; commitMessages: string[] }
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
      // Past the 250 messages the endpoint lists, the list cannot be read in full: not reviewed.
      if (count !== null && count > MAX_COMMIT_MESSAGES) return { ...unreadable, commits: count }
      const commits = await readCommitMessages(http, repo, job.number, count, sleep)
      if (!commits.complete) return unreadable
      return { ok: true, body: read.details.rawBody, commitMessages: commits.messages }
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
        `the pull request's diff is too big for one review (${size}); review it yourself`,
      ),
    })
    const tooManyCommits = (count: number) => ({
      stage: 'workspace' as const,
      ...fail(
        'too-big',
        `the pull request has more commits than PRowlet can read for one review (${count} commits; it reads at most ${MAX_COMMIT_MESSAGES}); review it yourself`,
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

    /** Signed-in git settings for one network command, or the sentence to refuse with. */
    const signIn = async (): Promise<{ args: string[] } | { refusal: string }> => {
      const gh = await findGh()
      return gh === undefined
        ? {
            refusal:
              'GitHub CLI (gh) was not found on PATH; PRowlet uses it to sign git in to GitHub',
          }
        : { args: credentialArgs(gh, deps.env['XDG_CONFIG_HOME']) }
    }

    if (!(await isFolder(dir))) {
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
              timeoutMs: CLONE_TIMEOUT_MS,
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
      const auth = await signIn()
      if ('refusal' in auth) return auth
      return git(dir, fetchArgs(refspec), {
        ...(signal ? { signal } : {}),
        credential: auth.args,
        timeoutMs: NETWORK_TIMEOUT_MS,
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
      { ...(signal ? { signal } : {}) },
    )
    if (diff.aborted || signal?.aborted) return cancelled()
    if (diff.stdoutTruncated) return tooBig(`over ${formatSize(OUTPUT_CAP)}`)
    if (diff.truncated) return refuse('git printed more error text than the cap allows')
    if (diff.code !== 0) return refuse('git could not make the diff')
    if (diff.stdout.length > MAX_REVIEW_DIFF_CHARS) {
      return tooBig(formatSize(Buffer.byteLength(diff.stdout)))
    }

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
    if (names.truncated || names.stdoutTruncated || names.code !== 0) {
      return refuse('git could not list the changed files')
    }
    const changedFiles = names.stdout.split('\0').filter((path) => path !== '')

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
        reviewMd = reviewMdFrom(body.stdout, body.stdoutTruncated)
        // Steering or hidden text in the file ends the review here, before any paid pass.
        if (reviewMd !== null && scanPreTrust(reviewMdInput(body.stdout)).hit) {
          return {
            stage: 'workspace' as const,
            ...fail('review-md-hit', "the repository's REVIEW.md has steering or hidden text"),
          }
        }
      }
    }

    const capped = capPullText(text.body, text.commitMessages)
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
    return result.ok
      ? { ...result, pullText: { body: text.body, commitMessages: text.commitMessages } }
      : result
  }
}
