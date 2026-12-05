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
  return { ...out, ...gitSafetyEnv() }
}
