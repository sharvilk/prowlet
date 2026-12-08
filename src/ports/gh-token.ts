// The owner's GitHub token, asked of the GitHub CLI (`gh auth token`) through the process port.
// It lives in this object's memory for a few minutes and nowhere else: never written to disk or
// the database, never in a log, and never in an error message.
//
// The ask is always `gh auth token --hostname github.com --user=<login>` for the pinned login, so
// switching the active account in `gh` changes nothing. An ask that fails ends in one of three
// fixed sentences (core's account module); `gh`'s own words are never repeated for it.

import {
  GH_TOO_OLD_SENTENCE,
  NO_ACCOUNT_SENTENCE,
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
 * The variables `gh` needs to find its stored login; nothing else is passed on. The token variables
 * (`GH_TOKEN`, `GITHUB_TOKEN`) are left out on purpose: `gh` would answer with one of them instead of
 * the pinned login's own sign-in. `GH_HOST` is left out too: it could point `gh` at an Enterprise host
 * whose token would then be sent to api.github.com.
 */
const GH_ENV = ['PATH', 'HOME', 'GH_CONFIG_DIR', 'XDG_CONFIG_HOME']

export function ghEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return Object.fromEntries(GH_ENV.map((k) => [k, env[k]]))
}

export function ghTokenSource(options: {
  processes: ProcessPort
  clock: Clock
  env: Readonly<Record<string, string | undefined>>
  cwd: string
  /** The pinned login now; null until the settings are read, when no token is given at all. Read at each ask. */
  account: () => string | null
}): TokenSource {
  let cached: { token: string; at: number; account: string } | undefined
  let inFlight: { account: string; promise: Promise<string> } | undefined

  async function ask(account: string): Promise<string> {
    const opts = {
      cwd: options.cwd,
      env: ghEnv(options.env),
      timeoutMs: GH_TIMEOUT_MS,
    }
    let ran
    try {
      // The login is one argument, `--user=<login>`, so it can never be read as a flag of its own.
      const { processes: ps } = options
      const userFlag = `--user=${account}`
      ran = await ps.run('gh', ['auth', 'token', '--hostname', GITHUB_HOST, userFlag], opts)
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
    if (ran.exit.code !== 0 || token === '') {
      if (ran.exit.code !== 0 && /unknown flag/i.test(ran.stderr)) {
        throw new TokenUnavailableError(GH_TOO_OLD_SENTENCE, { account: true })
      }
      throw new TokenUnavailableError(
        ran.exit.code === 0 ? accountNoTokenSentence(account) : accountSignedOutSentence(account),
        { account: true },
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
      const account = options.account()
      if (account === null) throw new TokenUnavailableError(NO_ACCOUNT_SENTENCE, { account: true })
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
