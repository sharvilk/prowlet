// PRowlet's own access to a repository, used by the review runner and by anything else that needs a
// pull request's code at two recorded commits: finds or makes the bare clone, makes sure the head and
// the base commit are in it, and reads the diff and the list of changed files from git.
//
//   dirFor(owner, name) ─► <state>/clones/<owner>/<name>.git
//   prepare(repo, number, head, base)
//        └► clone there? no ─► store over its cap? ─► refused
//        │                    └► git clone --bare --no-tags (temporary folder, renamed in)
//        └► git rev-parse --is-bare-repository  (a folder that is not a bare repository is refused)
//        └► head in the clone? no ─► git fetch origin +refs/pull/<n>/head   (size check first)
//        └► base in the clone? no ─► git fetch origin <base>               (size check first)
//   diff(dir, base, head, ownerLimit)  ─► git diff <base>...<head>, ended once it cannot fit the limit
//   changedFiles(dir, base, head)      ─► git diff --name-only -z <base>...<head>
//
// The clone is PRowlet's own, so git ignores the owner's global and system git configuration
// (GIT_CONFIG_GLOBAL=/dev/null, GIT_CONFIG_NOSYSTEM=1) and its attribute lookup (GIT_ATTR_NOSYSTEM=1,
// core.attributesFile=/dev/null). The clone and the fetches are signed in by a credential helper named
// for that one command (`credentialArgs`): the token is never in an argument, a file, the remote address
// or git's environment. Git has no standard input and runs in its own session. A fetch writes objects
// and refs under refs/prowlet/ and moves nothing else. A stop request during any git call returns the
// `aborted` failure, never a refusal.

import { USER_LOGIN } from '../core/github-parse.js'
import { formatSize } from '../core/history.js'
import { pathEntries } from '../core/pathEnv.js'
import { DEFAULT_LIMITS as SCAN_LIMITS } from '../core/pretrust.js'
import type { ProcessPort, ProgramFinder } from '../core/ports.js'
import type { Timeouts } from '../core/giveUp.js'
import { cloneDirFor, folderBytes, isFolder, makeClone } from './cloneStore.js'

const GIT_TIMEOUT_MS = 2 * 60_000
/** The most bytes one UTF-8 character takes: a diff of `n` characters is never longer than this times `n`. */
const MAX_UTF8_BYTES = 4
export const HEX40 = /^[0-9a-f]{40}$/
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
}

/** Why a step could not finish: a stop request, a sentence to refuse with, or the pull request having moved. */
export type RepoFailure =
  | { kind: 'aborted' }
  | { kind: 'refused'; detail: string }
  | { kind: 'moved' }
  | { kind: 'diff-past-limit'; size: string; ownerLimit: boolean }
  | { kind: 'too-many-files' }

export type RepoOutcome<T> = { ok: true; value: T } | { ok: false; failure: RepoFailure }

export type PullCommits = {
  owner: string
  name: string
  number: number
  headSha: string
  baseSha: string
}

export type RepoAccess = {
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
    },
  ): Promise<Git>
  /** A signed-in fetch of one refspec into the clone, after the clone store's size check. */
  fetchInto(dir: string, refspec: string, signal?: AbortSignal): Promise<Git | { refusal: string }>
  /** The clone, made when it is not there, with both commits in it. Returns the clone's folder. */
  prepare(pull: PullCommits, signal?: AbortSignal): Promise<RepoOutcome<string>>
  /** `git diff <base>...<head>` as text; `maxDiffChars` is the owner's review limit when set, else null. */
  diff(
    dir: string,
    base: string,
    head: string,
    maxDiffChars: number | null,
    signal?: AbortSignal,
  ): Promise<RepoOutcome<string>>
  /** The changed files, as git lists them. */
  changedFiles(
    dir: string,
    base: string,
    head: string,
    signal?: AbortSignal,
  ): Promise<RepoOutcome<string[]>>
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

  const prepare: RepoAccess['prepare'] = async (pull, signal) => {
    const dir = cloneDirFor(deps.clonesDir, pull.owner, pull.name)
    if (dir === null) return refuse('the repository name cannot be used for a local clone')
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

    if (!(await has(dir, pull.headSha, signal))) {
      if (signal?.aborted) return cancelled
      const fetched = await fetchInto(
        dir,
        `+refs/pull/${pull.number}/head:refs/prowlet/pull/${pull.number}`,
        signal,
      )
      if ('refusal' in fetched) return refuse(fetched.refusal)
      if (fetched.aborted || signal?.aborted) return cancelled
      if (fetched.code !== 0)
        return refuse('the pull request could not be fetched into the local clone')
      if (!(await has(dir, pull.headSha, signal))) {
        if (signal?.aborted) return cancelled
        const now = await git(
          dir,
          ['rev-parse', '--verify', '--quiet', `refs/prowlet/pull/${pull.number}^{commit}`],
          { ...(signal ? { signal } : {}) },
        )
        const seen = now.stdout.trim()
        if (now.code === 0 && HEX40.test(seen) && seen !== pull.headSha) {
          return { ok: false, failure: { kind: 'moved' } }
        }
        return refuse('the commit is not in the local clone after fetching')
      }
    }
    if (!(await has(dir, pull.baseSha, signal))) {
      if (signal?.aborted) return cancelled
      const fetched = await fetchInto(
        dir,
        `${pull.baseSha}:refs/prowlet/base/${pull.baseSha}`,
        signal,
      )
      if ('refusal' in fetched) return refuse(fetched.refusal)
      if (fetched.aborted || signal?.aborted) return cancelled
      if (!(await has(dir, pull.baseSha, signal))) {
        if (signal?.aborted) return cancelled
        return refuse('the base commit is not in the local clone')
      }
    }
    return { ok: true, value: dir }
  }

  const diff: RepoAccess['diff'] = async (dir, base, head, maxDiffChars, signal) => {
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
      ['diff', '--no-color', '--no-ext-diff', '--no-textconv', `${base}...${head}`, '--'],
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
    diff,
    changedFiles,
  }
}
