// What `init` verifies before it writes anything: `git`, `gh` and `claude` are on PATH, `gh` is
// signed in with the `repo` scope, and `claude` is signed in. The programs are asked only for
// their sign-in status; their output is read for a few fixed facts and never printed or stored
// (no token is ever requested), and nothing from it is repeated except a login name or an email
// address that passes a strict shape check.
//
// The checks run with the environment the background service will have: its PATH (the folders of
// these exact programs first), the user name (Claude Code finds a subscription login in the macOS
// Keychain under it) and the configuration-location variables the service file carries.
// A GitHub login that exists only as GH_TOKEN or GITHUB_TOKEN is the one exception: it is tried
// last and is flagged `tokenOnly`: PRowlet cannot use it, because it reads its token from `gh` by the
// pinned login and a service file never holds a token.

import { GH_TOO_OLD_SENTENCE, sameLogin } from './account.js'
import { USER_LOGIN } from './github-parse.js'
import { useAccountEmail } from './localFacts.js'
import type { Ports, StartOptions } from './ports.js'
import { TOKEN_ENV_NAMES, serviceEnvironment, serviceRuntime } from './service.js'

export const CHECK_TIMEOUT_MS = 20_000
const GITHUB_HOST = 'github.com'
const EMAIL = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,255}$/

export type Checks = {
  passed: string[]
  failed: string[]
  /** The GitHub login PRowlet would be pinned to (the account `gh` has active); null when it could not be told, or the sign-in is only a token in the environment. */
  account: string | null
  /** What each check found, in the order they ran. */
  results: readonly (readonly [CheckId, Checked])[]
}

export type CheckId = 'tools' | 'github' | 'claude'
export type Checked = { ok: boolean; line: string }

/** `text` is both streams, `stdout` the first alone. */
export type Ran = { ok: boolean; text: string; stdout: string; timedOut: boolean }

const timedOutLine = (who: string): string =>
  `${who}: the sign-in check did not answer within ${CHECK_TIMEOUT_MS / 1000} s; run it again`

export async function ask(
  ports: Pick<Ports, 'processes' | 'setup'>,
  file: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  /** A shorter limit than the check's own, a stop, or a process group, for a check run by the service. */
  options: Partial<Pick<StartOptions, 'timeoutMs' | 'graceMs' | 'signal' | 'group'>> = {},
): Promise<Ran> {
  try {
    const ran = await ports.processes.run(file, args, {
      cwd: ports.setup.home,
      env,
      timeoutMs: CHECK_TIMEOUT_MS,
      ...options,
    })
    return {
      ok: !ran.timedOut && !ran.aborted && ran.exit.code === 0,
      text: `${ran.stdout}\n${ran.stderr}`,
      stdout: ran.stdout,
      timedOut: ran.timedOut,
    }
  } catch {
    return { ok: false, text: '', stdout: '', timedOut: false }
  }
}

/** The fields of what `claude auth status` printed, or null when it is not a JSON object. */
export function parseClaudeStatus(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** One sign-in check: the line `init` and `doctor` show, whether it passed, and the tool's status text. */
export type SignIn = {
  ok: boolean
  line: string
  text: string
  tokenOnly: boolean
  /** The checked account's login: the asked-for one, else the active one; null when `gh`'s answer named none that passes the login check. */
  login?: string | null
}

type GhAccount = {
  login: string
  active: boolean | null
  scopes: string | undefined
  /** The account's own lines of the status text (its scopes and expiry). */
  block: string
}

/**
 * The accounts `gh auth status` lists for the host: each block starts at "Logged in to github.com account <login>"
 * and may say "Active account: true|false" (older `gh` versions, which hold one account, do not).
 */
export function parseGhAccounts(text: string): GhAccount[] {
  const parts = text.split(/Logged in to github\.com account\s+/).slice(1)
  return parts.flatMap((part) => {
    const login = /^(\S+)/.exec(part)?.[1]
    if (login === undefined || !USER_LOGIN.test(login)) return []
    const active = /Active account:\s*(true|false)/i.exec(part)?.[1]?.toLowerCase()
    return [
      {
        login,
        active: active === undefined ? null : active === 'true',
        scopes: /Token scopes:\s*(.*)/.exec(part)?.[1],
        block: part,
      },
    ]
  })
}

/** The programs the checks run and the environment they run in (the background service's). */
export type CheckContext = {
  git: string | undefined
  gh: string | undefined
  claude: string | undefined
  serviceEnv: Record<string, string | undefined>
}

export async function checkContext(
  ports: Pick<Ports, 'processes' | 'setup'>,
): Promise<CheckContext> {
  const { setup } = ports
  const search = setup.env['PATH'] ?? ''
  const git = await setup.programs.find('git', search)
  const gh = await setup.programs.find('gh', search)
  const claude = await setup.programs.find('claude', search)
  const runtime =
    git !== undefined && gh !== undefined && claude !== undefined
      ? await serviceRuntime(setup, { git, gh, claude })
      : undefined
  const serviceEnv = {
    PATH: runtime?.path ?? search,
    HOME: setup.home,
    ...Object.fromEntries(serviceEnvironment(setup.env, setup.user)),
  }
  return { git, gh, claude, serviceEnv }
}

export async function checkGitHub(
  ports: Pick<Ports, 'processes' | 'setup'>,
  context?: CheckContext,
  /** Check this login's sign-in instead of the active account's. */
  pinned?: string,
): Promise<SignIn> {
  const { setup } = ports
  const { gh, serviceEnv } = context ?? (await checkContext(ports))
  if (gh === undefined) {
    return {
      ok: false,
      text: '',
      tokenOnly: false,
      line: 'GitHub: `gh` was not found; install it (https://cli.github.com), then run `gh auth login`',
    }
  }
  let tokenOnly = false
  const args = ['auth', 'status', '--hostname', GITHUB_HOST]
  let status = await ask(ports, gh, args, serviceEnv)
  if (!status.ok && !status.timedOut) {
    const tokens = TOKEN_ENV_NAMES.flatMap((name) => {
      const value = setup.env[name]
      return value === undefined || value === '' ? [] : [[name, value] as const]
    })
    if (tokens.length > 0) {
      const withToken = await ask(ports, gh, args, {
        ...serviceEnv,
        ...Object.fromEntries(tokens),
      })
      if (withToken.ok) {
        status = withToken
        tokenOnly = true
      }
    }
  }
  const fail = (line: string): SignIn => ({ ok: false, text: status.text, tokenOnly, line })
  if (status.timedOut) return fail(timedOutLine('GitHub'))
  if (!status.ok) return fail('GitHub: not signed in; run `gh auth login`')
  const accounts = parseGhAccounts(status.text)
  if (pinned !== undefined && accounts.length === 0) {
    // An old `gh` prints "Logged in to github.com as <login>": it holds one account and cannot pick one.
    return fail(`GitHub: ${GH_TOO_OLD_SENTENCE}`)
  }
  const chosen =
    pinned !== undefined
      ? accounts.find((a) => sameLogin(a.login, pinned))
      : (accounts.find((a) => a.active === true) ?? accounts[0])
  if (pinned !== undefined && chosen === undefined) {
    return fail(
      `GitHub: \`gh\` has no sign-in for @${pinned}; run \`gh auth login\` and sign in as that account`,
    )
  }
  const scopes =
    chosen === undefined ? /Token scopes:\s*(.*)/.exec(status.text)?.[1] : chosen.scopes
  if (scopes !== undefined && !/(^|[\s,'"])repo([\s,'"]|$)/.test(scopes)) {
    return fail('GitHub: the token has no `repo` scope; run `gh auth refresh --scopes repo`')
  }
  const login = chosen?.login ?? /account\s+(\S+)/.exec(status.text)?.[1]
  const named = login !== undefined && USER_LOGIN.test(login) ? login : null
  return {
    ok: true,
    text: chosen?.block ?? status.text,
    tokenOnly,
    login: named,
    line: `GitHub: signed in${named === null ? '' : ` as @${named}`}${tokenOnly ? ' (through a token in the environment)' : ''}`,
  }
}

export async function checkClaude(
  ports: Pick<Ports, 'processes' | 'setup'>,
  context?: CheckContext,
): Promise<SignIn> {
  const { claude, serviceEnv } = context ?? (await checkContext(ports))
  if (claude === undefined) {
    return {
      ok: false,
      text: '',
      tokenOnly: false,
      line: 'Claude: `claude` was not found; install Claude Code, then run `claude auth login`',
    }
  }
  const status = await ask(ports, claude, ['auth', 'status'], serviceEnv)
  let loggedIn = status.ok
  let email: string | undefined
  // when the status is not JSON, the exit code alone decides
  const fields = parseClaudeStatus(status.text)
  if (fields !== null) {
    if (fields['loggedIn'] === false) loggedIn = false
    if (typeof fields['email'] === 'string' && EMAIL.test(fields['email'])) email = fields['email']
    // `doctor --share` prints after this check, and takes the address out
    useAccountEmail(email)
  }
  if (status.timedOut) {
    return { ok: false, text: status.text, tokenOnly: false, line: timedOutLine('Claude') }
  }
  return loggedIn
    ? {
        ok: true,
        text: status.text,
        tokenOnly: false,
        line: `Claude: signed in${email === undefined ? '' : ` as ${email}`}`,
      }
    : {
        ok: false,
        text: status.text,
        tokenOnly: false,
        line: 'Claude: not signed in; run `claude auth login`',
      }
}

const gitFound = ({ git }: CheckContext): Checked =>
  git === undefined
    ? { ok: false, line: 'git: `git` was not found; install it' }
    : { ok: true, line: 'found' }

/** Runs the checks; `watch` hears each one start, and again with what it found. */
export async function runChecks(
  ports: Pick<Ports, 'processes' | 'setup'>,
  watch: (id: CheckId, found?: Checked) => void = () => undefined,
): Promise<Checks> {
  const passed: string[] = []
  const failed: string[] = []
  const results: [CheckId, Checked][] = []
  const run = async <T extends Checked>(id: CheckId, check: () => Promise<T> | T): Promise<T> => {
    watch(id)
    const found = await check()
    watch(id, found)
    results.push([id, found])
    return found
  }
  watch('tools')
  const context = await checkContext(ports)
  const tools = await run('tools', () => gitFound(context))
  if (!tools.ok) failed.push(tools.line)
  const github = await run('github', () => checkGitHub(ports, context))
  const claude = await run('claude', () => checkClaude(ports, context))
  for (const check of [github, claude]) (check.ok ? passed : failed).push(check.line)
  const account =
    github.ok &&
    !github.tokenOnly &&
    github.login !== undefined &&
    github.login !== null &&
    USER_LOGIN.test(github.login)
      ? github.login
      : null
  return { passed, failed, account, results }
}
