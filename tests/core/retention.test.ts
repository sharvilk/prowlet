import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { PullFacts } from '../../src/core/retention.js'

import {
  DEFAULT_KEEP_REVIEW_DAYS,
  DEFAULT_REREVIEW,
  describeRereview,
  resolveRereview,
  pullsPastRetention,
  planSweep,
} from '../../src/core/retention.js'

const DAY = 86_400_000
const NOW = 1_800_000_000_000
const row = (number: number, closedAt: number | null) => ({ repo: 'acme/api', number, closedAt })

describe('which pull requests are past retention', () => {
  it('the default is 7 days', () => {
    assert.equal(DEFAULT_KEEP_REVIEW_DAYS, 7)
  })

  it('lists a pull request closed more than the window ago, and none that is not', () => {
    const rows = [row(1, NOW - 7 * DAY - 1000), row(2, NOW - 7 * DAY + 1000), row(3, NOW - DAY)]
    assert.deepEqual(pullsPastRetention(NOW, 7, rows), [{ repo: 'acme/api', number: 1 }])
  })

  it('treats exactly the window as past it: the record goes 7 days after the close', () => {
    assert.deepEqual(pullsPastRetention(NOW, 7, [row(1, NOW - 7 * DAY)]), [
      { repo: 'acme/api', number: 1 },
    ])
    assert.deepEqual(pullsPastRetention(NOW, 7, [row(1, NOW - 7 * DAY + 1)]), [])
  })

  it('never lists a pull request that is open or whose state has not been read', () => {
    assert.deepEqual(pullsPastRetention(NOW, 7, [row(1, null)]), [])
    assert.deepEqual(pullsPastRetention(NOW + 1000 * DAY, 7, [row(1, null)]), [])
  })

  it('keeps everything for ever at 0 days', () => {
    assert.deepEqual(pullsPastRetention(NOW, 0, [row(1, 0), row(2, NOW - 1000 * DAY)]), [])
  })

  it('uses the number of days it is given', () => {
    const rows = [row(1, NOW - 2 * DAY), row(2, NOW - 40 * DAY)]
    assert.deepEqual(
      pullsPastRetention(NOW, 1, rows).map((p) => p.number),
      [1, 2],
    )
    assert.deepEqual(
      pullsPastRetention(NOW, 30, rows).map((p) => p.number),
      [2],
    )
    assert.deepEqual(pullsPastRetention(NOW, 365, rows), [])
  })

  it('keeps the order of the rows, and a closed time in the future is never past', () => {
    const rows = [row(5, NOW - 9 * DAY), row(2, NOW + DAY), row(3, NOW - 8 * DAY)]
    assert.deepEqual(
      pullsPastRetention(NOW, 7, rows).map((p) => p.number),
      [5, 3],
    )
  })

  it('describes the setting only when it differs from the default', () => {
    assert.deepEqual(describeRereview(DEFAULT_REREVIEW), [])
    assert.deepEqual(describeRereview({ ...DEFAULT_REREVIEW, keepReviewDays: 0 }), [
      'rereview.keep_review_days = 0',
    ])
    assert.deepEqual(describeRereview({ ...DEFAULT_REREVIEW, keepReviewDays: 30 }), [
      'rereview.keep_review_days = 30',
    ])
    assert.deepEqual(
      describeRereview({ ...DEFAULT_REREVIEW, onNewCommits: false, quietMinutes: 0 }),
      ['rereview.on_new_commits = false', 'rereview.quiet_minutes = 0'],
    )
  })
})

describe('the [rereview] table', () => {
  it('a bad quiet_minutes is named once and leaves the other settings as they were set', () => {
    const said: string[] = []
    const settings = resolveRereview(
      { keep_review_days: 30, on_new_commits: false, quiet_minutes: 5000 },
      (key, problem) => said.push(`${key}: ${problem}`),
    )
    assert.deepEqual(settings, {
      keepReviewDays: 30,
      onNewCommits: false,
      quietMinutes: 10,
      mode: 'full',
    })
    assert.deepEqual(said, [
      'rereview.quiet_minutes: must be a whole number of minutes from 0 to 1440',
    ])
  })

  it('a bad keep_review_days leaves the others too', () => {
    const said: string[] = []
    const settings = resolveRereview(
      { keep_review_days: 1.5, on_new_commits: false, quiet_minutes: 3 },
      (key) => said.push(key),
    )
    assert.deepEqual(settings, {
      keepReviewDays: 7,
      onNewCommits: false,
      quietMinutes: 3,
      mode: 'full',
    })
    assert.deepEqual(said, ['rereview.keep_review_days'])
  })

  it('a bad mode is named once, keeps full, and leaves the others', () => {
    const said: string[] = []
    const settings = resolveRereview({ quiet_minutes: 3, mode: 'delta' }, (key, problem) =>
      said.push(`${key}: ${problem}`),
    )
    assert.equal(settings.mode, 'full')
    assert.equal(settings.quietMinutes, 3)
    assert.deepEqual(said, ['rereview.mode: must be "full" or "reuse"'])
  })

  it('reads "reuse" and describes it only when it is not the default', () => {
    const settings = resolveRereview({ mode: 'reuse' }, () => undefined)
    assert.equal(settings.mode, 'reuse')
    assert.deepEqual(describeRereview(settings), ['rereview.mode = "reuse"'])
  })
})

describe('planSweep', () => {
  const facts = (over: Partial<PullFacts> & { number: number }): PullFacts => ({
    repo: 'acme/api',
    closedAt: null,
    lastActivityAt: 0,
    live: false,
    firstStartListing: false,
    dismissed: false,
    lastReadAt: 0,
    ...over,
  })
  const numbers = (list: { number: number }[]): number[] => list.map((p) => p.number)

  it('lists records after keep_review_days and everything else after the later of that and a month', () => {
    const plan = planSweep(NOW, 7, [
      facts({ number: 1, closedAt: NOW - 6 * DAY }),
      facts({ number: 2, closedAt: NOW - 8 * DAY }),
      facts({ number: 3, closedAt: NOW - 31 * DAY }),
    ])
    assert.deepEqual(numbers(plan.dropRecords), [2, 3])
    assert.deepEqual(numbers(plan.forget), [3])
    assert.deepEqual(
      numbers(planSweep(NOW, 90, [facts({ number: 4, closedAt: NOW - 60 * DAY })]).forget),
      [],
    )
  })

  it('never lists a pull request with a live row, or any with 0 days or one that is open', () => {
    const old = NOW - 400 * DAY
    assert.deepEqual(planSweep(NOW, 7, [facts({ number: 1, closedAt: old, live: true })]), {
      dropRecords: [],
      forget: [],
    })
    assert.deepEqual(planSweep(NOW, 0, [facts({ number: 1, closedAt: old })]), {
      dropRecords: [],
      forget: [],
    })
    assert.deepEqual(planSweep(NOW, 7, [facts({ number: 1, lastActivityAt: NOW })]).forget, [])
  })

  it('counts a pull request nothing touched for 180 days as closed then, unless the first start listed it', () => {
    const quiet = NOW - 200 * DAY
    const plan = planSweep(NOW, 7, [
      facts({ number: 1, lastActivityAt: quiet }),
      facts({ number: 2, lastActivityAt: quiet, firstStartListing: true }),
      facts({ number: 3, lastActivityAt: NOW - 179 * DAY }),
    ])
    assert.deepEqual(numbers(plan.forget), [1])
    assert.deepEqual(numbers(plan.dropRecords), [1])
  })

  it('counts a close stamp only while nothing is newer than it, and never calls a pull request with a dismissal dormant', () => {
    const quiet = NOW - 200 * DAY
    const plan = planSweep(NOW, 7, [
      facts({ number: 1, closedAt: NOW - 40 * DAY, lastActivityAt: NOW - 2 * DAY }),
      facts({ number: 2, lastActivityAt: quiet, dismissed: true }),
      facts({ number: 3, lastActivityAt: quiet, lastReadAt: NOW - DAY }),
    ])
    assert.deepEqual(plan, { dropRecords: [], forget: [] })
  })
})
