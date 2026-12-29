// The environment the engine program gets: an allow-list. A name is passed on only when it is listed
// here, so a token or key added to the user's shell tomorrow does not reach the child. PATH loses
// its empty and relative entries, and git is told not to run anything a checked-out tree configures.

import { cleanPath } from './pathEnv.js'

/** What `claude` needs on macOS with a subscription login, and nothing else. */
export const ENGINE_ENV_ALLOW: readonly string[] = [
  'HOME',
  'PATH',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TERM',
  'CLAUDE_CONFIG_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
]

// A second check on the allow-list itself: whatever is listed, a name that looks like a credential,
// a cloud variable or an Anthropic variable (an API key would move billing off the subscription seat)
// is never passed.
const FORBIDDEN_NAME = /(TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL)|^(AWS_|ANTHROPIC_|GH_|GITHUB_)/i

// A proxy address may carry `user:password@`; that would put a credential in the child's environment.
const PROXY_NAME = /proxy/i

function hasUserinfo(value: string): boolean {
  const authority = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0] ?? ''
  return authority.includes('@')
}

// Any git the child runs (Claude Code runs git in its working folder) gets these on top of every
// configuration file: a pull request that makes the tree look like a bare repository, or ships a
// config, cannot name a program to run (core.fsmonitor, a hooks folder) or have the folder treated as
// a repository at all.
const GIT_SAFE_SETTINGS: readonly (readonly [string, string])[] = [
  ['safe.bareRepository', 'explicit'],
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', ''],
]

export function gitSafetyEnv(): Record<string, string> {
  const out: Record<string, string> = { GIT_CONFIG_COUNT: String(GIT_SAFE_SETTINGS.length) }
  GIT_SAFE_SETTINGS.forEach(([key, value], n) => {
    out[`GIT_CONFIG_KEY_${n}`] = key
    out[`GIT_CONFIG_VALUE_${n}`] = value
  })
  return out
}

// How long Claude keeps a pass's prompt cached. On a subscription Claude Code asks for an hour, which costs 2 times the
// input price to write; five minutes costs 1.25 times. A pass reads its cache again on its next turn, seconds later,
// and is over within minutes, so the longer life buys nothing. It also wins over the owner's own `promptCacheTtl`, which
// is chosen for a person's session with breaks in it. A Claude Code older than 2.1.242 ignores it.
const PASS_CACHE_TTL = { CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' } as const

// A pass is told what PRowlet tells it, not what the owner tells their own sessions: without these, Claude Code puts
// the owner's `CLAUDE.md` files and its auto memory into every prompt. The repository's instruction files do not come
// through this: PRowlet puts them into the prompt itself (prompts.ts).
const NO_PERSONAL_CONTEXT = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
} as const

// Claude Code can add a file to a prompt that names it. A prompt here quotes other people's text, so a pass gets only
// what PRowlet wrote into it, and opens files with its tools, which are watched. `promptText.ts` is the second lock.
const NO_ATTACHMENTS = {
  CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
  CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1',
} as const

export function engineEnv(
  source: Readonly<Record<string, string | undefined>>,
  allow: readonly string[] = ENGINE_ENV_ALLOW,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of allow) {
    const value = source[name]
    if (value === undefined || FORBIDDEN_NAME.test(name)) continue
    if (PROXY_NAME.test(name) && hasUserinfo(value)) continue
    if (name === 'PATH') {
      const cleaned = cleanPath(value)
      if (cleaned !== '') out[name] = cleaned
      continue
    }
    out[name] = value
  }
  return {
    ...out,
    ...PASS_CACHE_TTL,
    ...NO_PERSONAL_CONTEXT,
    ...NO_ATTACHMENTS,
    ...gitSafetyEnv(),
  }
}
