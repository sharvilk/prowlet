// The owner's GitHub token, asked of the GitHub CLI (`gh auth token`) through the process port.
// It lives in this object's memory for a few minutes and nowhere else: never written to disk or
// the database, never in a log, and never in an error message.
//
// With an account pinned the ask is `gh auth token --hostname github.com --user=<login>`, so
// switching the active account in `gh` changes nothing. Without one it is the active account, as
// before. A pinned ask that fails ends in one of three fixed sentences (core's account module); `gh`'s own
// words are never repeated for it.

import {
  GH_TOO_OLD_SENTENCE,
  accountNoTokenSentence,
  accountSignedOutSentence,
} from '../core/account.js'
import type { Clock, ProcessPort } from '../core/ports.js'
import { TokenUnavailableError } from '../core/github-errors.js'
import type { TokenSource } from '../core/watch-ports.js'

const TOKEN_TTL_MS = 10 * 60_000
const GH_TIMEOUT_MS = 15_000
/** The only host PRowlet talks to; the token asked of `gh` is the one for it. */
const GITHUB_HOST = 'github.com'
/** Printable ASCII with no space: nothing that could end a header line. */
const TOKEN_SHAPE = /^[\x21-\x7e]{1,255}$/

/**
 * The variables `gh` needs to find its login or a token given by the environment; nothing else is
 * passed on. `GH_HOST` is left out on purpose: it could point `gh` at an Enterprise host whose
 * token would then be sent to api.github.com.
 */
const GH_ENV = ['PATH', 'HOME', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR', 'XDG_CONFIG_HOME']
/** Environment tokens `gh` would answer with instead of a stored login; left out when an account is pinned. */
const GH_TOKEN_VARS = ['GH_TOKEN', 'GITHUB_TOKEN']

/** With `pinned`, the token variables are not passed on at all (the pin must come from the stored login). */
export function ghEnv(
  env: Readonly<Record<string, string | undefined>>,
  pinned = false,
): Record<string, string | undefined> {
  return Object.fromEntries(
    GH_ENV.filter((k) => !(pinned && GH_TOKEN_VARS.includes(k))).map((k) => [k, env[k]]),
  )
}

export function ghTokenSource(options: {
  processes: ProcessPort
  clock: Clock
  env: Readonly<Record<string, string | undefined>>
  cwd: string
  /** The pinned login now, or null for the account `gh` has active. Read at each ask. */
  account?: () => string | null
}): TokenSource {
  let cached: { token: string; at: number; account: string | null } | undefined
  let inFlight: { account: string | null; promise: Promise<string> } | undefined

  async function ask(account: string | null): Promise<string> {
    const opts = {
      cwd: options.cwd,
      env: ghEnv(options.env, account !== null),
      timeoutMs: GH_TIMEOUT_MS,
    }
    let ran
    try {
      // The login is one argument, `--user=<login>`, so it can never be read as a flag of its own.
      const { processes: ps } = options
      const userFlag = `--user=${account}`
      ran =
        account === null
          ? await ps.run('gh', ['auth', 'token', '--hostname', GITHUB_HOST], opts)
          : await ps.run('gh', ['auth', 'token', '--hostname', GITHUB_HOST, userFlag], opts)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      throw new TokenUnavailableError(
        code === 'ENOENT'
          ? 'the GitHub CLI (`gh`) was not found; install it and run `gh auth login`'
          : 'the GitHub CLI (`gh`) could not be started',
      )
    }
    if (ran.timedOut) throw new TokenUnavailableError('`gh auth token` took too long')
    const token = ran.stdout.trim()
    if (account !== null && (ran.exit.code !== 0 || token === '')) {
      if (ran.exit.code !== 0 && /unknown flag/i.test(ran.stderr)) {
        throw new TokenUnavailableError(GH_TOO_OLD_SENTENCE, { account: true })
      }
      throw new TokenUnavailableError(
        ran.exit.code === 0 ? accountNoTokenSentence(account) : accountSignedOutSentence(account),
        { account: true },
      )
    }
    if (ran.exit.code !== 0 || token === '') {
      const line = (ran.stderr.split('\n')[0] ?? '').replaceAll(token, '').trim().slice(0, 200)
      throw new TokenUnavailableError(
        `\`gh auth token\` gave no token${line === '' ? '' : `: ${line}`}; run \`gh auth login\``,
      )
    }
    if (!TOKEN_SHAPE.test(token)) {
      throw new TokenUnavailableError('`gh auth token` printed something that is not a token')
    }
    return token
  }

  return {
    async get() {
      const now = options.clock.now()
      const account = options.account?.() ?? null
      if (cached !== undefined && cached.account === account && now - cached.at < TOKEN_TTL_MS) {
        return cached.token
      }
      if (inFlight?.account !== account) {
        const promise = ask(account)
          .then((token) => {
            cached = { token, at: options.clock.now(), account }
            return token
          })
          .finally(() => {
            if (inFlight?.promise === promise) inFlight = undefined
          })
        inFlight = { account, promise }
      }
      return inFlight.promise
    },
    invalidate() {
      cached = undefined
    },
  }
}
