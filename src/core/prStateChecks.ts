// The check half of the state reader's input (prState.ts): check runs and commit statuses, one page
// at a time, as `CheckEntry` values, and the rule that keeps the latest entry per job. A value
// outside the words it knows becomes an `unknown` outcome and an entry with no usable name or id
// is marked as such, so nothing is guessed. Names are only compared and never shown.

import { arr, obj } from './github-parse.js'
import { isRecord, optionalRecord, wholeNumber } from './jsonShape.js'
import type { JsonObject } from './jsonShape.js'

/** What one check run or commit status says, by name. */
export type Outcome = 'ok' | 'fail' | 'running' | 'unknown'

/**
 * One check run or commit status. `app` is the id of the app that made a check run (null for a
 * status, or a run that names none). An entry whose id is missing or malformed is `unknown` and has
 * no `key`, so the latest-per-name rule never merges it away; an item with no usable name has a
 * null `name`, which no required check matches.
 */
export type CheckEntry = {
  name: string | null
  app: number | null
  outcome: Outcome
  /** Entries share a key when they are provably the same job (check runs) or the same status context; null for an entry that must never be merged. */
  key: string | null
  id: number
  /** A check run whose status is `waiting` (a deployment waiting for a person). */
  waiting: boolean
}

/** The statuses a check run reports while it has not finished (exported so the tests can run each one through the reader). */
export const RUNNING_WORDS: readonly string[] = [
  'queued',
  'in_progress',
  'pending',
  'waiting',
  'requested',
]
const OK_CONCLUSIONS: readonly string[] = ['success', 'skipped', 'neutral']
// Every conclusion GitHub documents for a check run or check suite that is not a pass. `stale` is a check run
// GitHub marked stale after it stayed unfinished for more than 14 days; `startup_failure` is documented as a
// check-suite conclusion and is classed here for completeness. Both are the author's to fix or re-run, so they
// count as a failed check; a word outside these lists stays `unknown`.
const FAIL_CONCLUSIONS: readonly string[] = [
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure',
  'stale',
]

function checkRunOutcome(status: unknown, conclusion: unknown): Outcome {
  if (status === 'completed') {
    if (typeof conclusion !== 'string') return 'unknown'
    if (OK_CONCLUSIONS.includes(conclusion)) return 'ok'
    return FAIL_CONCLUSIONS.includes(conclusion) ? 'fail' : 'unknown'
  }
  return typeof status === 'string' && RUNNING_WORDS.includes(status) ? 'running' : 'unknown'
}

function commitStatusOutcome(state: unknown): Outcome {
  if (state === 'success') return 'ok'
  if (state === 'failure' || state === 'error') return 'fail'
  return state === 'pending' ? 'running' : 'unknown'
}

const unreadable = (): CheckEntry => ({
  name: null,
  app: null,
  outcome: 'unknown',
  key: null,
  id: -1,
  waiting: false,
})

function entries(
  list: unknown[],
  nameKey: string,
  outcomeOf: (item: JsonObject) => Outcome,
  appOf: (item: JsonObject) => number | null,
  keyOf: (item: JsonObject, name: string, app: number | null) => string | null,
): CheckEntry[] {
  return list.map((item) => {
    if (!isRecord(item)) return unreadable()
    const name = item[nameKey]
    if (typeof name !== 'string' || name === '') return unreadable()
    const id = wholeNumber(item['id'])
    const app = appOf(item)
    if (id === null) return { name, app, outcome: 'unknown', key: null, id: -1, waiting: false }
    return {
      name,
      app,
      outcome: outcomeOf(item),
      key: keyOf(item, name, app),
      id,
      waiting: item['status'] === 'waiting',
    }
  })
}

/** The entries read of a paged list, and whether the whole list was read. */
export type Listing = { entries: CheckEntry[]; complete: boolean }

export type Page = { entries: CheckEntry[]; total: number | null }

/** The id of the object at `key`, when there is one and it carries a positive id. */
const idAt = (o: JsonObject, key: string): number | null => {
  const inner = optionalRecord(o, key)
  return inner === null ? null : wholeNumber(inner['id'], 1)
}

/** One page of `check-runs`. */
export function parseCheckRunsPage(json: unknown): Page {
  const body = obj(json, 'check runs')
  return {
    entries: entries(
      arr(body['check_runs'], 'check_runs'),
      'name',
      (o) => checkRunOutcome(o['status'], o['conclusion']),
      (o) => idAt(o, 'app'),
      // Two runs are one job only when their app gives both the same external id, besides suite, name and app:
      // a suite can hold two jobs of one name. A run with no suite or no external id is never merged with another.
      (o, name, app) => {
        const suite = idAt(o, 'check_suite')
        const external = o['external_id']
        return suite === null || typeof external !== 'string' || external === ''
          ? null
          : `${suite}\u0000${name}\u0000${app ?? ''}\u0000${external}`
      },
    ),
    total: wholeNumber(body['total_count']),
  }
}

/** One page of the combined status. */
export function parseStatusesPage(json: unknown): Page {
  const body = obj(json, 'status')
  return {
    entries: entries(
      arr(body['statuses'], 'statuses'),
      'context',
      (o) => commitStatusOutcome(o['state']),
      () => null,
      (_o, name) => `status\u0000${name}`,
    ),
    total: wholeNumber(body['total_count']),
  }
}

/**
 * One entry for each key: the highest id, and the later one in the list on a tie. Runs that share only a name stay
 * apart, so any failure among them counts; an entry with no key is always kept. GitHub's own list already holds the
 * latest attempt of a re-run job.
 */
export function latestByName(all: readonly CheckEntry[]): CheckEntry[] {
  const latest = new Map<string, CheckEntry>()
  const kept: CheckEntry[] = []
  for (const entry of all) {
    if (entry.key === null) {
      kept.push(entry)
      continue
    }
    const seen = latest.get(entry.key)
    if (seen === undefined || entry.id >= seen.id) latest.set(entry.key, entry)
  }
  return [...latest.values(), ...kept]
}
