// PRowlet's own access to a repository, used by the review runner and by anything else that needs a
// pull request's code at two recorded commits: finds or makes the bare clone, makes sure the head and
// the base commit are in it, and reads the diff and the list of changed files from git.
//
//   dirFor(owner, name) ─► <state>/clones/<owner>/<name>.git
//   prepare(repo, number, head, base)     (takes a use of the clone; `release` gives it back, see below)
//        └► clone there? no ─► store over its cap? ─► refused
//        │                    └► git clone --bare --no-tags (temporary folder, renamed in)
//        └► git rev-parse --is-bare-repository  (a folder that is not a bare repository is refused)
//        └► head in the clone? no ─► git fetch origin +refs/pull/<n>/head   (size check first)
//        └► base in the clone? no ─► git fetch origin <base>               (size check first)
//   holdEarlier(pull, earlier)         ─► the earlier reviewed head and base in the clone (a follow-up in "reuse" mode):
//                                         held when there, else fetched once by id; refs go with `release`
//   diff(dir, base, head, ownerLimit)  ─► git diff <base>...<head>, ended once it cannot fit the limit
//   changedFiles(dir, base, head)      ─► git diff --name-only -z <base>...<head>
//   release(pull)                      ─► deletes the refs this prepare fetched into; the last use of a clone
//                                         ends ─► the clone is tidied in the background (see `tidy`)
//
// The clone is PRowlet's own, so git ignores the owner's global and system git configuration
// (GIT_CONFIG_GLOBAL=/dev/null, GIT_CONFIG_NOSYSTEM=1) and its attribute lookup (GIT_ATTR_NOSYSTEM=1,
// core.attributesFile=/dev/null). The clone and the fetches are signed in by a credential helper named
// for that one command (`credentialArgs`): the token is never in an argument, a file, the remote address
// or git's environment. Git has no standard input and runs in its own session. A fetch writes objects
// and refs under refs/prowlet/ and moves nothing else; the refs a fetch makes belong to that one `prepare`
// and are deleted by its `release`, so a clone keeps no ref for a pull request that is done with. A stop request during any git call returns the
// `aborted` failure, never a refusal.

import { randomBytes } from 'node:crypto'
import { lstat } from 'node:fs/promises'

import { USER_LOGIN } from '../core/github-parse.js'
import { formatSize } from '../core/history.js'
import type { PullCommits, RepoFailure, RepoOutcome, RepoReader } from '../core/repoPort.js'
import { HEX40 } from '../core/hex40.js'
import { pathEntries } from '../core/pathEnv.js'
import { DEFAULT_LIMITS as SCAN_LIMITS } from '../core/pretrust.js'
import type { ProcessPort, ProgramFinder } from '../core/ports.js'
import type { Timeouts } from '../core/giveUp.js'
import { cloneDirFor, folderBytes, isFolder, makeClone } from './cloneStore.js'
import { backOff, backedOff, enter, firstFailure, leave } from './cloneUse.js'

const GIT_TIMEOUT_MS = 2 * 60_000
/** The most bytes one UTF-8 character takes: a diff of `n` characters is never longer than this times `n`. */
const MAX_UTF8_BYTES = 4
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
/** A tidy may take this long; a use of the clone that starts meanwhile waits for it. */
const TIDY_TIMEOUT_MS = 5 * 60_000
/** Git's own gc threshold for the number of packs (its default is 50): each fetch can add a pack. */
const TIDY_PACK_LIMIT = 10
/**
 * Unreachable objects younger than this are kept, so a tidy never takes an object that was only just fetched.
 * A tidy runs only while nothing in this service is using the clone, so this window guards a second process.
 */
const TIDY_PRUNE_AFTER = '1.day.ago'
/** The refs a fetch for a pull request lives under, and the older names that earlier versions left behind. */
const HOLD_REFS = 'refs/prowlet/hold'
const STALE_REF_FOLDERS = [HOLD_REFS, 'refs/prowlet/pull', 'refs/prowlet/base']
/** A tidy that ran out of time is not tried again on that clone for this long. */
const TIDY_BACKOFF_MS = 24 * 60 * 60_000
/** The most refs one tidy removes; a clone with more is cleared over several tidies. */
const MAX_STALE_REFS = 5000
const GITHUB_HTTPS = 'https://github.com'
const GITHUB_HOST = 'github.com'
const SAFE_PATH = /^[A-Za-z0-9_./@+:-]+$/

/** A tidy ran past its deadline (git ended, or no time left for the next call). */
class TidyTimeout extends Error {
  constructor() {
    super('the tidy ran out of time')
  }
}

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
 * The helper answers only `get`, with the pinned login's token (`gh auth token --user=<login>`) and
 * the login as the username, so switching the active account in `gh` changes nothing for clones and
 * fetches. The login is put into the shell text only when it passes the one login rule (letters,
 * digits, `-` and `_`, never first `-`); anything else throws.
 */
export function credentialArgs(
  gh: string,
  xdgConfigHome: string | undefined,
  account: string,
): string[] {
  // A shell prefix assignment, not `env`: `env` would read a `gh` path containing `=` as another assignment.
  const program =
    xdgConfigHome === undefined || xdgConfigHome === ''
      ? shellQuote(gh)
      : `XDG_CONFIG_HOME=${shellQuote(xdgConfigHome)} ${shellQuote(gh)}`
  if (!USER_LOGIN.test(account)) throw new Error('the GitHub account is not a valid login')
  const helper =
    `f() { test "$1" = get || exit 0; t=$(${program} auth token --hostname ${GITHUB_HOST} --user=${account}) || exit 1; ` +
    `printf 'username=%s\\npassword=%s\\n' ${account} "$t"; }; f`
  return ['-c', 'credential.helper=', '-c', `credential.helper=!${helper}`]
}

export type Git = {
  code: number | null
  stdout: string
  truncated: boolean
  stdoutTruncated: boolean
  aborted: boolean
}

export type RepoAccessDeps = {
  processes: ProcessPort
  programs: ProgramFinder
  env: Readonly<Record<string, string | undefined>>
  /** `<state folder>/clones`: the folder PRowlet's own clones live in. */
  clonesDir: string
  /** A new clone is refused when the folder already uses at least this many bytes; null for no limit. */
  maxClonesBytes: number | null
  /** How long a first clone and a fetch may take before git is ended. */
  timeouts: Pick<Timeouts, 'gitNetworkMs' | 'cloneMs'>
  /** The pinned login now; null before the settings are read, when no network command may run. Read at each network command. */
  account: () => string | null
  remote?: string
  /** Where a repository is cloned from; GitHub over https unless a test says otherwise. */
  remoteUrl?: (owner: string, name: string) => string
  /** Told once per clone, with a sentence, when tidying it fails; the review that ran is not affected. */
  warn?: (line: string) => void
  /** How long one tidy of a clone may take in all; five minutes unless a test says otherwise. */
  tidyTimeoutMs?: number
}

export type RepoAccess = RepoReader & {
  /** The clone's folder, or null when the repository name cannot be used for one. */
  dirFor(owner: string, name: string): string | null
  /** One git command, run the way every clone command is. `dir` is null for a command naming its own target. */
  git(
    dir: string | null,
    args: readonly string[],
    options?: {
      signal?: AbortSignal
      credential?: string[]
      cwd?: string
      timeoutMs?: number
      stdoutCap?: number
      stdin?: string
      /** Name the clone with `--git-dir` instead of `-C`, so git never searches the folders above it for a repository. */
      bare?: boolean
    },
  ): Promise<Git>
  /** Holds the earlier reviewed head and base in the clone for the pull request's current `prepare` (see `holdEarlier` below). */
  holdEarlier(
    pull: PullCommits,
    earlier: { headSha: string; baseSha: string },
    signal?: AbortSignal,
  ): Promise<RepoOutcome<string>>
  /** A signed-in fetch of one refspec into the clone, after the clone store's size check. */
  fetchInto(dir: string, refspec: string, signal?: AbortSignal): Promise<Git | { refusal: string }>
}

export function createRepoAccess(deps: RepoAccessDeps): RepoAccess {
  const env = gitEnvFor(deps.env)
  const remote = deps.remote ?? 'origin'
  const remoteUrl =
    deps.remoteUrl ?? ((owner: string, name: string) => `${GITHUB_HTTPS}/${owner}/${name}.git`)

  const refuse = (detail: string): { ok: false; failure: RepoFailure } => ({
    ok: false,
    failure: { kind: 'refused', detail },
  })
  const cancelled = { ok: false as const, failure: { kind: 'aborted' as const } }

  /** `dir` is where git runs (`-C`), or null for a command that names its own target (clone). */
  const git: RepoAccess['git'] = async (dir, args, options = {}) => {
    const where = dir === null ? [] : options.bare === true ? ['--git-dir', dir] : ['-C', dir]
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
          ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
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

  /** Signed-in git settings for one network command, or the sentence to refuse with. */
  const signIn = async (): Promise<{ args: string[] } | { refusal: string }> => {
    const gh = await findGh()
    if (gh === undefined) {
      return {
        refusal: 'GitHub CLI (gh) was not found on PATH; PRowlet uses it to sign git in to GitHub',
      }
    }
    const refusal =
      'the GitHub account PRowlet acts as is not a valid login; run `prowlet init` again'
    const account = deps.account()
    if (account === null) return { refusal }
    try {
      return { args: credentialArgs(gh, deps.env['XDG_CONFIG_HOME'], account) }
    } catch {
      return { refusal }
    }
  }

  const fetchInto: RepoAccess['fetchInto'] = async (dir, refspec, signal) => {
    // The size check that guards a first clone runs before every fetch too.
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

  /** What one `prepare` fetched into, so its `release` deletes exactly those refs. */
  type Claim = { dir: string; refs: string[] }
  const claims = new Map<string, Claim[]>()
  const claimKey = (pull: PullCommits): string =>
    [pull.owner, pull.name, pull.number, pull.headSha, pull.baseSha].join('\0').toLowerCase()

  /**
   * Points a hold ref at a commit the clone already has, so every object a review uses is referenced while it
   * runs. That protects against a gc that starts after the pin; a gc already repacking read the refs before it,
   * and writing a ref does not refresh an object's age, so such a gc can still drop an old unreachable head (the
   * review then fails once and is retried with a fetch). Null when held.
   */
  const pin = async (
    dir: string,
    claim: Claim,
    ref: string,
    commit: string,
    signal: AbortSignal | undefined,
  ): Promise<{ ok: false; failure: RepoFailure } | null> => {
    claim.refs.push(ref)
    const held = await git(dir, ['update-ref', ref, commit], {
      bare: true,
      ...(signal ? { signal } : {}),
    })
    if (held.aborted || signal?.aborted) return cancelled
    return held.code === 0 ? null : refuse('the commit could not be held in the local clone')
  }

  const prepareIn = async (
    pull: PullCommits,
    dir: string,
    claim: Claim,
    signal: AbortSignal | undefined,
  ): ReturnType<RepoAccess['prepare']> => {
    const holdId = randomBytes(6).toString('hex')
    const pullRef = `${HOLD_REFS}/${holdId}-pull`
    const baseRef = `${HOLD_REFS}/${holdId}-base`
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
      if (signal?.aborted) return cancelled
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
              remoteUrl(pull.owner.toLowerCase(), pull.name.toLowerCase()),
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
      if (aborted || signal?.aborted) return cancelled
      if (!made) return refuse('the repository could not be cloned')
    }

    const checked = await git(null, ['--git-dir', dir, 'rev-parse', '--is-bare-repository'], {
      ...(signal ? { signal } : {}),
      cwd: deps.clonesDir,
    })
    if (checked.aborted || signal?.aborted) return cancelled
    if (checked.code === null) return refuse('git could not check the local clone')
    if (checked.code !== 0 || checked.stdout.trim() !== 'true') {
      return refuse(
        `the clone of ${pull.owner}/${pull.name} is damaged; remove ${dir} and PRowlet makes a new one`,
      )
    }

    if (await has(dir, pull.headSha, signal)) {
      const pinned = await pin(dir, claim, pullRef, pull.headSha, signal)
      if (pinned !== null) return pinned
    } else {
      if (signal?.aborted) return cancelled
      claim.refs.push(pullRef)
      const fetched = await fetchInto(dir, `+refs/pull/${pull.number}/head:${pullRef}`, signal)
      if ('refusal' in fetched) return refuse(fetched.refusal)
      if (fetched.aborted || signal?.aborted) return cancelled
      if (fetched.code !== 0)
        return refuse('the pull request could not be fetched into the local clone')
      if (!(await has(dir, pull.headSha, signal))) {
        if (signal?.aborted) return cancelled
        const now = await git(dir, ['rev-parse', '--verify', '--quiet', `${pullRef}^{commit}`], {
          ...(signal ? { signal } : {}),
        })
        const seen = now.stdout.trim()
        if (now.code === 0 && HEX40.test(seen) && seen !== pull.headSha) {
          return { ok: false, failure: { kind: 'moved' } }
        }
        return refuse('the commit is not in the local clone after fetching')
      }
    }
    if (await has(dir, pull.baseSha, signal)) {
      const pinned = await pin(dir, claim, baseRef, pull.baseSha, signal)
      if (pinned !== null) return pinned
    } else {
      if (signal?.aborted) return cancelled
      claim.refs.push(baseRef)
      const fetched = await fetchInto(dir, `${pull.baseSha}:${baseRef}`, signal)
      if ('refusal' in fetched) return refuse(fetched.refusal)
      if (fetched.aborted || signal?.aborted) return cancelled
      if (!(await has(dir, pull.baseSha, signal))) {
        if (signal?.aborted) return cancelled
        return refuse('the base commit is not in the local clone')
      }
    }
    return { ok: true, value: dir }
  }

  const prepare: RepoAccess['prepare'] = async (pull, signal) => {
    if (!HEX40.test(pull.headSha) || !HEX40.test(pull.baseSha)) {
      return refuse('the pull request has no usable commit ids')
    }
    if (!Number.isSafeInteger(pull.number) || pull.number <= 0) {
      return refuse('the pull request has no usable number')
    }
    const dir = cloneDirFor(deps.clonesDir, pull.owner, pull.name)
    if (dir === null) return refuse('the repository name cannot be used for a local clone')
    // A stop request ends the wait for a tidy that is running; nothing was taken then.
    if (!(await enter(dir, signal))) return cancelled
    const claim: Claim = { dir, refs: [] }
    let result: Awaited<ReturnType<RepoAccess['prepare']>>
    try {
      result = await prepareIn(pull, dir, claim, signal)
    } catch {
      result = refuse('the clone could not be prepared')
    }
    if (!result.ok) {
      // A prepare that did not succeed gives back exactly its own claim; the caller releases a successful one.
      await giveBack(claim)
      return result
    }
    const key = claimKey(pull)
    claims.set(key, [...(claims.get(key) ?? []), claim])
    return result
  }

  /**
   * Makes sure the earlier reviewed head and its base commit are in the clone, after a successful `prepare` of the same
   * pull request: held while they are there, fetched by their ids once when they are not (a head a push replaced is
   * no longer the pull request's ref). The refs belong to that `prepare` and go with its `release`. A commit the
   * remote will not give (a rewritten history) is a refusal, and the caller reviews in full.
   */
  const holdEarlier: RepoAccess['holdEarlier'] = async (pull, earlier, signal) => {
    if (!HEX40.test(earlier.headSha) || !HEX40.test(earlier.baseSha)) {
      return refuse('the earlier review has no usable commit ids')
    }
    const claim = claims.get(claimKey(pull))?.at(-1)
    if (claim === undefined) return refuse('the clone is not held for this pull request')
    const holdId = randomBytes(6).toString('hex')
    const wanted = [
      { commit: earlier.headSha, ref: `${HOLD_REFS}/${holdId}-earlier-head` },
      { commit: earlier.baseSha, ref: `${HOLD_REFS}/${holdId}-earlier-base` },
    ]
    for (const { commit, ref } of wanted) {
      if (await has(claim.dir, commit, signal)) {
        const pinned = await pin(claim.dir, claim, ref, commit, signal)
        if (pinned !== null) return pinned
        continue
      }
      if (signal?.aborted) return cancelled
      claim.refs.push(ref)
      const fetched = await fetchInto(claim.dir, `${commit}:${ref}`, signal)
      if ('refusal' in fetched) return refuse(fetched.refusal)
      if (fetched.aborted || signal?.aborted) return cancelled
      if (fetched.code !== 0 || !(await has(claim.dir, commit, signal))) {
        return refuse('the earlier reviewed commit is not in the local clone')
      }
    }
    return { ok: true, value: claim.dir }
  }

  /**
   * Deletes the refs this `prepare` fetched into, then gives back its use of the clone. When it was the last
   * use, the clone is tidied in the background: this never waits for that and never fails.
   */
  const release: RepoAccess['release'] = async (pull) => {
    const key = claimKey(pull)
    const held = claims.get(key)
    const claim = held?.pop()
    if (held !== undefined && held.length === 0) claims.delete(key)
    if (claim !== undefined) await giveBack(claim)
  }

  const giveBack = async (claim: Claim): Promise<void> => {
    for (const ref of claim.refs) {
      await git(claim.dir, ['update-ref', '-d', ref], { bare: true }).catch(() => undefined)
    }
    leave(claim.dir, () => tidy(claim.dir))
  }

  /**
   * Run with nobody using the clone, inside one deadline of `tidyTimeoutMs` for everything it does (a `prepare`
   * waiting for it waits no longer). Every git call names the clone with `--git-dir`, and the folder must first
   * say it is a bare repository: a damaged clone folder inside some other work tree (a home folder kept in git)
   * would otherwise make git tidy that repository instead. Removes the refs an earlier run left behind (a crash,
   * or an older version that kept one per pull request) in one `update-ref --stdin` call, then lets git's own
   * threshold decide whether the packs need repacking: `gc --auto` does nothing until there are more than
   * `TIDY_PACK_LIMIT` packs or too many loose objects, and then repacks and prunes what is unreachable and older
   * than `TIDY_PRUNE_AFTER`. A tidy that runs out of its time is not tried again on that clone for
   * `TIDY_BACKOFF_MS`, since every try would be killed and a review that starts meanwhile would wait for it.
   * A failure is reported once per clone and never reaches a review.
   */
  const tidy = async (dir: string): Promise<void> => {
    // A review refused before a clone existed leaves nothing to tidy.
    if (!(await isFolder(dir))) return
    if (backedOff(dir, Date.now())) return
    const limit = deps.tidyTimeoutMs ?? TIDY_TIMEOUT_MS
    const deadline = Date.now() + limit
    const step = (): { timeoutMs: number; bare: true } => {
      const timeoutMs = deadline - Date.now()
      if (timeoutMs <= 0) throw new TidyTimeout()
      return { timeoutMs, bare: true }
    }
    try {
      // A clone folder that is a link to a repository elsewhere is not PRowlet's to tidy.
      if ((await lstat(dir)).isSymbolicLink()) throw new Error('the folder is a link')
      const checked = await git(dir, ['rev-parse', '--is-bare-repository'], step())
      if (checked.code === null) throw new TidyTimeout()
      if (checked.code !== 0 || checked.stdout.trim() !== 'true') {
        throw new Error('the folder is not a bare repository')
      }
      const listed = await git(
        dir,
        ['for-each-ref', '--format=%(refname)', ...STALE_REF_FOLDERS],
        step(),
      )
      // A list cut at the output cap ends git (no exit code): the whole lines before the cut are removed now, the rest at the next tidy.
      if (listed.code !== 0 && !listed.stdoutTruncated) {
        if (listed.code === null) throw new TidyTimeout()
        throw new Error('git could not list the refs')
      }
      const lines = listed.stdout.split('\n')
      if (listed.stdoutTruncated) lines.pop()
      const stale = lines.filter((ref) => ref.startsWith('refs/prowlet/')).slice(0, MAX_STALE_REFS)
      if (stale.length > 0) {
        const removed = await git(dir, ['update-ref', '--stdin'], {
          ...step(),
          stdin: stale.map((ref) => `delete ${ref}\n`).join(''),
        })
        if (removed.code === null) throw new TidyTimeout()
        if (removed.code !== 0) throw new Error('git could not remove the stale refs')
      }
      const gc = await git(
        dir,
        [
          '-c',
          `gc.autoPackLimit=${TIDY_PACK_LIMIT}`,
          '-c',
          `gc.pruneExpire=${TIDY_PRUNE_AFTER}`,
          '-c',
          'gc.autoDetach=false',
          'gc',
          '--auto',
          '--quiet',
        ],
        step(),
      )
      if (gc.code === null) throw new TidyTimeout()
      if (gc.code !== 0) throw new Error('git gc did not finish')
    } catch (error) {
      if (error instanceof TidyTimeout) backOff(dir, Date.now() + TIDY_BACKOFF_MS)
      if (firstFailure(dir)) {
        const why =
          error instanceof TidyTimeout
            ? `git did not finish in ${Math.round((limit / 60_000) * 10) / 10} minutes, or could not start; not tried again for 24 hours`
            : error instanceof Error
              ? error.message
              : 'unknown error'
        deps.warn?.(`prowlet: could not tidy the clone ${dir} (${why}); reviews go on\n`)
      }
    }
  }

  const diff: RepoAccess['diff'] = async (dir, base, head, maxDiffChars, signal, options) => {
    // The diff is the text under review, so its output is not held to the port's 1 MiB cap. Git is ended
    // once its output cannot fit under the smaller of `max_diff_chars` and the size the pre-trust scan
    // reads (past that the scan cuts the diff, which is a hit and can never be posted), so the read has an
    // end and the model is never paid for a diff that could not be posted.
    const ownerLimit =
      maxDiffChars !== null && maxDiffChars <= SCAN_LIMITS.diffChars ? maxDiffChars : null
    const diffChars = ownerLimit ?? SCAN_LIMITS.diffChars
    const diffBytes = diffChars * MAX_UTF8_BYTES
    const pastLimit = (size: string): { ok: false; failure: RepoFailure } => ({
      ok: false,
      failure: { kind: 'diff-past-limit', size, ownerLimit: ownerLimit !== null },
    })
    const ran = await git(
      dir,
      [
        'diff',
        ...(options?.fullIndex === true ? ['--full-index'] : []),
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        `${base}...${head}`,
        '--',
      ],
      { ...(signal ? { signal } : {}), stdoutCap: diffBytes },
    )
    if (ran.aborted || signal?.aborted) return cancelled
    if (ran.stdoutTruncated) return pastLimit(`over ${formatSize(diffBytes)}`)
    if (ran.truncated) return refuse('git printed more error text than the cap allows')
    if (ran.code !== 0) return refuse('git could not make the diff')
    if (ran.stdout.length > diffChars) return pastLimit(formatSize(Buffer.byteLength(ran.stdout)))
    return { ok: true, value: ran.stdout }
  }

  const changedFiles: RepoAccess['changedFiles'] = async (dir, base, head, signal) => {
    const names = await git(
      dir,
      [
        'diff',
        '--name-only',
        '-z',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        `${base}...${head}`,
        '--',
      ],
      { ...(signal ? { signal } : {}) },
    )
    if (names.aborted || signal?.aborted) return cancelled
    // A name list cut at the output cap means thousands of changed files, more than one review can take.
    if (names.stdoutTruncated) return { ok: false, failure: { kind: 'too-many-files' } }
    if (names.truncated || names.code !== 0) return refuse('git could not list the changed files')
    return { ok: true, value: names.stdout.split('\0').filter((path) => path !== '') }
  }

  return {
    dirFor: (owner, name) => cloneDirFor(deps.clonesDir, owner, name),
    git,
    fetchInto,
    prepare,
    release,
    holdEarlier,
    diff,
    changedFiles,
  }
}
