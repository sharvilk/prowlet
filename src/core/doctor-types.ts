// The shape every `doctor` check reports: one fixed sentence, and what to do when it is not fine.

import type { QueuedJob, QueueState, WatchState } from './watch-types.js'

export type Status = 'ok' | 'warn' | 'fail'

export type CheckResult = {
  /** A fixed dotted name, stable across versions (it is a key in the JSON output). */
  id: string
  status: Status
  /** One sentence; never a token, an address or a setting's value. */
  message: string
  /** What to do, for a warning or a failure; null when there is nothing to do. */
  fix: string | null
  /** Extra lines under the sentence (the problems found in `config.toml`); empty for most checks. */
  details: string[]
}

/** The failure code `doctor` gives a state database that opens but cannot be read (empty, corrupt, not a database). */
export const STATE_UNREADABLE = 'unreadable'

/** A decision that is the owner's, reported with its options and never made in code. */
export type Choice = { id: string; message: string; options: string[] }

export function result(
  id: string,
  status: Status,
  message: string,
  fix: string | null = null,
  details: string[] = [],
): CheckResult {
  return { id, status, message, fix, details }
}

/** What doctor reads of the state database: the values only. */
export type StateView = {
  getState(): WatchState
  /** The recorded passes: what a second trace has cost. */
  listUsage(since: number | null): readonly { pass: string; costUsd: number | null }[]
  listJobs(states: readonly QueueState[]): QueuedJob[]
  /** The requests for changes PRowlet has standing, from the request ledger. */
  listStandingChangeRequests(): { repo: string; number: number }[]
  /** The repositories where a pull request of the owner's own was left alone at `since` or later. */
  listOwnSkips(since: number): string[]
}

/**
 * A path as it is written in a command the owner will paste: `~/...` under the home folder (so the
 * user name is not printed), single-quoted when it holds anything but plain path characters.
 */
export function shellPath(path: string, home: string): string {
  const plain = /^[A-Za-z0-9_@%+=:,./-]+$/
  const quote = (text: string): string =>
    plain.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`
  return path.startsWith(`${home}/`) ? `~/${quote(path.slice(home.length + 1))}` : quote(path)
}
