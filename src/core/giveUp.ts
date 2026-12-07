// The rules that decide when PRowlet stops waiting for something or stops trying again: the
// `[timeouts]` and `[retries]` tables. Unlike `[limits]`, each has a built-in default, because a
// pass that never ends or a job that is retried for ever would hold the whole queue.
//
//   [timeouts]  *_minutes   how long a step may take before it is ended    a number above 0
//   [retries]   *           how many tries before PRowlet gives up         a whole number above 0
//
//   lens_minutes            one lens pass (correctness, intent, risk)           10
//   cross_minutes           the cross-examination pass                           5
//   verify_minutes          the verifier pass                                    5
//   git_network_minutes     one git fetch                                       10
//   clone_minutes           a first clone                                       30
//   claim_attempts          tries at a job's own failures before it is failed    3
//   read_attempts           failed reads of one pull request before it is
//                           settled as unreadable                                3
//   usage_limit_repeats     usage limits in a row after which PRowlet pauses
//                           itself until `prowlet resume`                        5
//
// The circuit breaker's three failures in a row are not a setting: it pauses reviews for a while and
// gives nothing up, and its stored state is counted against that number.

import type { TomlTable } from './toml.js'
import type { Say } from './limits.js'

export type Timeouts = {
  lensMs: number
  crossMs: number
  verifyMs: number
  gitNetworkMs: number
  cloneMs: number
}

export type Retries = {
  claimAttempts: number
  readAttempts: number
  usageLimitRepeats: number
}

const MINUTE = 60_000

/** The most minutes a timer can wait: Node's `setTimeout` takes at most 2,147,483,647 ms and fires after 1 ms above it. */
export const MAX_TIMEOUT_MINUTES = Math.floor(2_147_483_647 / MINUTE)

export const DEFAULT_TIMEOUTS: Timeouts = {
  lensMs: 10 * MINUTE,
  crossMs: 5 * MINUTE,
  verifyMs: 5 * MINUTE,
  gitNetworkMs: 10 * MINUTE,
  cloneMs: 30 * MINUTE,
}

export const DEFAULT_RETRIES: Retries = {
  claimAttempts: 3,
  readAttempts: 3,
  usageLimitRepeats: 5,
}

export const TIMEOUT_KEYS: Readonly<Record<keyof Timeouts, string>> = {
  lensMs: 'lens_minutes',
  crossMs: 'cross_minutes',
  verifyMs: 'verify_minutes',
  gitNetworkMs: 'git_network_minutes',
  cloneMs: 'clone_minutes',
}

export const RETRY_KEYS: Readonly<Record<keyof Retries, string>> = {
  claimAttempts: 'claim_attempts',
  readAttempts: 'read_attempts',
  usageLimitRepeats: 'usage_limit_repeats',
}

function unknownKeys(table: TomlTable, known: readonly string[], where: string, say: Say): void {
  for (const key of Object.keys(table)) {
    if (!known.includes(key)) say(`${where}.${key}`, 'unknown setting')
  }
}

/** The `[timeouts]` table, each key a number of minutes above 0 (a timer is always needed, so 0 is refused). */
export function resolveTimeouts(table: TomlTable | undefined, say: Say): Timeouts {
  const timeouts: Timeouts = { ...DEFAULT_TIMEOUTS }
  if (table === undefined) return timeouts
  unknownKeys(table, Object.values(TIMEOUT_KEYS), 'timeouts', say)
  for (const field of Object.keys(TIMEOUT_KEYS) as (keyof Timeouts)[]) {
    const key = TIMEOUT_KEYS[field]
    const value = table[key]
    if (value === undefined) continue
    if (typeof value === 'number' && Number.isFinite(value) && value > MAX_TIMEOUT_MINUTES) {
      say(`timeouts.${key}`, `must be at most ${MAX_TIMEOUT_MINUTES} minutes (Node's timer limit)`)
    } else if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      timeouts[field] = Math.max(1, Math.round(value * MINUTE))
    } else say(`timeouts.${key}`, 'must be a number of minutes above 0')
  }
  return timeouts
}

/** The `[retries]` table, each key a whole number above 0. */
export function resolveRetries(table: TomlTable | undefined, say: Say): Retries {
  const retries: Retries = { ...DEFAULT_RETRIES }
  if (table === undefined) return retries
  unknownKeys(table, Object.values(RETRY_KEYS), 'retries', say)
  for (const field of Object.keys(RETRY_KEYS) as (keyof Retries)[]) {
    const key = RETRY_KEYS[field]
    const value = table[key]
    if (value === undefined) continue
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) {
      retries[field] = value
    } else say(`retries.${key}`, 'must be a whole number, 1 or more')
  }
  return retries
}

/** The timeout and retry settings that differ from the built-in values, as `key = value` text. */
export function describeGiveUp(timeouts: Timeouts, retries: Retries): string[] {
  const set: string[] = []
  for (const field of Object.keys(TIMEOUT_KEYS) as (keyof Timeouts)[]) {
    if (timeouts[field] !== DEFAULT_TIMEOUTS[field]) {
      set.push(`${TIMEOUT_KEYS[field]} = ${timeouts[field] / MINUTE}`)
    }
  }
  for (const field of Object.keys(RETRY_KEYS) as (keyof Retries)[]) {
    if (retries[field] !== DEFAULT_RETRIES[field]) {
      set.push(`${RETRY_KEYS[field]} = ${retries[field]}`)
    }
  }
  return set
}
