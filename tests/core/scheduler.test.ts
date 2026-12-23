import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { DEFAULT_REVIEW_OPTIONS } from '../../src/core/runner.js'
import {
  DEFAULT_SCHEDULE,
  INTERACTIVE_RECHECK_MS,
  decide,
  describeNextAction,
  parseQuietHours,
  resolveScheduleConfig,
  reviewOptionsFor,
} from '../../src/core/scheduler.js'
import type { DecideInput, ScheduleConfig } from '../../src/core/scheduler.js'
import { minuteOfDay } from '../../src/core/zonedTime.js'

const LA = 'America/Los_Angeles'
const at = (iso: string): number => Date.parse(iso)

/** Waiting for open sessions is off by default; these tests turn it on unless they say otherwise. */
const config = (over: Partial<ScheduleConfig> = {}): ScheduleConfig => ({
  ...DEFAULT_SCHEDULE,
  timeZone: LA,
  waitForInteractive: true,
  ...over,
})
const input = (over: Partial<DecideInput> = {}): DecideInput => ({
  now: at('2026-11-25T20:00:00Z'), // 12:00 PST, a Wednesday
  config: config(),
  queued: 1,
  running: false,
  paused: false,
  reviewsToday: 0,
  usagePause: null,
  interactive: 'closed',
  ...over,
})
const night = parseQuietHours('22:00-07:00') as { startMinute: number; endMinute: number }

describe('quiet hours text', () => {
  it('reads a window, including one across midnight, and "none"', () => {
    assert.deepEqual(parseQuietHours('22:00-07:00'), { startMinute: 1320, endMinute: 420 })
    assert.deepEqual(parseQuietHours(' 09:30 - 17:00 '), { startMinute: 570, endMinute: 1020 })
    assert.equal(parseQuietHours(''), null)
    assert.equal(parseQuietHours('off'), null)
  })

  it('names what is wrong with the rest', () => {
    for (const bad of [
      '22:00',
      '25:00-07:00',
      '22:60-07:00',
      '10pm-7am',
      '22:00-22:00',
      '1:00-2:00',
    ]) {
      assert.equal(typeof parseQuietHours(bad), 'string', bad)
    }
  })
})

describe('the settings', () => {
  it('default to no cap on reviews and no budget, no quiet hours, not waiting for a session, running when detection fails', () => {
    const resolved = resolveScheduleConfig({}, LA)
    assert.deepEqual(resolved, { ok: true, value: { ...DEFAULT_SCHEDULE, timeZone: LA } })
    assert.deepEqual(
      [DEFAULT_SCHEDULE.dailyCap, DEFAULT_SCHEDULE.quietHours, DEFAULT_SCHEDULE.waitForInteractive],
      [null, null, false],
    )
    assert.equal(DEFAULT_SCHEDULE.whenInteractiveUnknown, 'run')
    assert.equal(DEFAULT_SCHEDULE.reviewBudgetUsd, null)
  })

  it('take every key, with 0 meaning no cap', () => {
    const resolved = resolveScheduleConfig(
      {
        max_reviews_per_day: 0,
        quiet_hours: '22:00-07:00',
        time_zone: 'Europe/London',
        wait_for_interactive: false,
        interactive_unknown: 'wait',
        review_budget_usd: 3,
        review_model: 'sonnet',
        ask_stream: false,
        ask_model: 'opus',
        ask_budget_usd: 0.5,
      },
      LA,
    )
    assert.deepEqual(resolved, {
      ok: true,
      value: {
        timeZone: 'Europe/London',
        dailyCap: null,
        quietHours: night,
        waitForInteractive: false,
        whenInteractiveUnknown: 'wait',
        reviewBudgetUsd: 3,
        reviewModel: 'sonnet',
        askStream: false,
        askModel: 'opus',
        askBudgetUsd: 0.5,
      },
    })
  })

  it('report each bad value under its key and never fall back silently', () => {
    const resolved = resolveScheduleConfig(
      {
        max_reviews_per_day: '20',
        quiet_hours: 22,
        time_zone: 'Mars/Base',
        wait_for_interactive: 'true',
        interactive_unknown: 'maybe',
        review_budget_usd: 0,
        review_model: 'bad model; rm',
      },
      LA,
    )
    assert.equal(resolved.ok, false)
    if (!resolved.ok) {
      assert.deepEqual(resolved.issues.map((i) => i.key).sort(), [
        'interactive_unknown',
        'max_reviews_per_day',
        'quiet_hours',
        'review_budget_usd',
        'review_model',
        'time_zone',
        'wait_for_interactive',
      ])
    }
    for (const bad of [-1, 1.5, Number.NaN, '5']) {
      assert.equal(resolveScheduleConfig({ max_reviews_per_day: bad }, LA).ok, false, String(bad))
    }
    for (const bad of [0, -1, Number.NaN, Infinity, '1']) {
      assert.equal(resolveScheduleConfig({ review_budget_usd: bad }, LA).ok, false, String(bad))
    }
    assert.equal(resolveScheduleConfig({}, 'Not/AZone').ok, false)
  })
})

describe('the settings have no upper ceiling', () => {
  it('accepts a daily cap and a budget far above the old ceilings', () => {
    const got = resolveScheduleConfig(
      { max_reviews_per_day: 1_000_000, review_budget_usd: 5000 },
      LA,
    )
    assert.ok(got.ok)
    assert.equal(got.value.dailyCap, 1_000_000)
    assert.equal(got.value.reviewBudgetUsd, 5000)
    const tiny = resolveScheduleConfig({ review_budget_usd: 0.01 }, LA)
    assert.ok(tiny.ok && tiny.value.reviewBudgetUsd === 0.01)
  })
})

describe('the per-review budget', () => {
  it('is none by default: neither pass has a budget', () => {
    assert.deepEqual(
      [DEFAULT_REVIEW_OPTIONS.reviewerBudgetUsd, DEFAULT_REVIEW_OPTIONS.disproveBudgetUsd],
      [null, null],
    )
    assert.deepEqual(reviewOptionsFor({ reviewBudgetUsd: null }), DEFAULT_REVIEW_OPTIONS)
  })

  it('is split across the two passes 2 to 1 when one is set, leaving the timeouts alone', () => {
    assert.deepEqual(reviewOptionsFor({ reviewBudgetUsd: 1.5 }), {
      ...DEFAULT_REVIEW_OPTIONS,
      reviewerBudgetUsd: 1,
      disproveBudgetUsd: 0.5,
    })
    assert.deepEqual(reviewOptionsFor({ reviewBudgetUsd: 3 }), {
      ...DEFAULT_REVIEW_OPTIONS,
      reviewerBudgetUsd: 2,
      disproveBudgetUsd: 1,
    })
    const tiny = reviewOptionsFor({ reviewBudgetUsd: 0.05 })
    assert.deepEqual([tiny.reviewerBudgetUsd, tiny.disproveBudgetUsd], [0.03, 0.02])
  })
})

describe('the decision', () => {
  it('runs when nothing stands in the way', () => {
    assert.deepEqual(decide(input()), { action: 'run' })
  })

  it('is idle with nothing queued, even in quiet hours or under a pause', () => {
    assert.deepEqual(decide(input({ queued: 0 })), { action: 'idle' })
    assert.deepEqual(
      decide(
        input({
          queued: 0,
          config: config({ quietHours: night }),
          now: at('2026-11-26T08:00:00Z'),
        }),
      ),
      { action: 'idle' },
    )
  })

  it('never starts a second review', () => {
    assert.deepEqual(decide(input({ running: true })), {
      action: 'wait',
      until: null,
      reason: 'already-running',
    })
  })

  describe('quiet hours across midnight, 22:00 to 07:00', () => {
    const quiet = config({ quietHours: night })
    const waitFor = (iso: string) => decide(input({ now: at(iso), config: quiet }))

    it('wait until 07:00 tomorrow when started in the evening', () => {
      assert.deepEqual(waitFor('2026-11-26T07:30:00Z'), {
        action: 'wait',
        until: at('2026-11-26T15:00:00Z'), // 07:00 PST on the 26th
        reason: 'quiet-hours',
      })
    })

    it('wait until 07:00 today when started after midnight', () => {
      assert.equal(
        (waitFor('2026-11-26T11:00:00Z') as { until: number }).until, // 03:00 PST
        at('2026-11-26T15:00:00Z'),
      )
    })

    it('begin at 22:00 sharp, end at 07:00 sharp and leave the day free', () => {
      assert.equal(waitFor('2026-11-25T20:00:00Z').action, 'run') // 12:00
      assert.equal(waitFor('2026-11-26T05:59:00Z').action, 'run') // 21:59 PST
      assert.equal(waitFor('2026-11-26T06:00:00Z').action, 'wait') // 22:00 PST
      assert.equal(waitFor('2026-11-26T14:59:00Z').action, 'wait') // 06:59 PST
      assert.equal(waitFor('2026-11-26T15:00:00Z').action, 'run') // 07:00 PST
    })
  })

  describe('quiet hours inside one day, 09:00 to 17:00 in Kolkata', () => {
    const quiet = config({
      timeZone: 'Asia/Kolkata',
      quietHours: parseQuietHours('09:00-17:00') as { startMinute: number; endMinute: number },
    })
    it('wait until 17:00 local', () => {
      assert.deepEqual(decide(input({ now: at('2026-11-25T06:00:00Z'), config: quiet })), {
        action: 'wait',
        until: at('2026-11-25T11:30:00Z'),
        reason: 'quiet-hours',
      })
      assert.equal(decide(input({ now: at('2026-11-25T11:30:00Z'), config: quiet })).action, 'run')
    })
  })

  describe('quiet hours on the nights the clocks change', () => {
    const quiet = config({ quietHours: night })

    it('end at 07:00 daylight time on the night they go forward', () => {
      // 01:30 PST on 2026-03-08; 07:00 PDT is 4.5 hours of real time later.
      const now = at('2026-03-08T09:30:00Z')
      assert.deepEqual(decide(input({ now, config: quiet })), {
        action: 'wait',
        until: at('2026-03-08T14:00:00Z'),
        reason: 'quiet-hours',
      })
    })

    it('end at 07:00 standard time on the night they go back (a 10-hour night in real time)', () => {
      const now = at('2026-11-01T05:00:00Z') // 22:00 PDT on 31 October
      assert.equal(
        (decide(input({ now, config: quiet })) as { until: number }).until,
        at('2026-11-01T15:00:00Z'),
      )
    })

    it('take the later of two readings of an end that happens twice', () => {
      const ends = config({ quietHours: parseQuietHours('00:00-01:30') as never })
      // 01:10 PDT: the first 01:30 is 20 minutes away.
      assert.equal(
        (decide(input({ now: at('2026-11-01T08:10:00Z'), config: ends })) as { until: number })
          .until,
        at('2026-11-01T08:30:00Z'),
      )
      // 01:10 PST, after the clocks went back: the first 01:30 is already behind us.
      assert.equal(
        (decide(input({ now: at('2026-11-01T09:10:00Z'), config: ends })) as { until: number })
          .until,
        at('2026-11-01T09:30:00Z'),
      )
    })

    it('end at the old-offset instant when the clocks jump over the end (02:30 reads 03:30 daylight time)', () => {
      const ends = config({ quietHours: parseQuietHours('01:00-02:30') as never })
      const now = at('2026-03-08T09:30:00Z') // 01:30 PST; 02:30 never happens today
      const wait = decide(input({ now, config: ends })) as { until: number }
      assert.equal(wait.until, at('2026-03-08T10:30:00Z')) // 03:30 PDT
      assert.ok(wait.until > now)
      assert.ok(minuteOfDay(wait.until, LA) >= 150, 'the wait ends outside the window')
      assert.equal(decide(input({ now: wait.until, config: ends })).action, 'run')
    })
  })

  describe('the daily cap', () => {
    const capped = config({ dailyCap: 3 })

    it('lets the days reviews run up to the cap', () => {
      assert.equal(decide(input({ config: capped, reviewsToday: 2 })).action, 'run')
    })

    it('waits for local midnight once reached, with the numbers', () => {
      assert.deepEqual(decide(input({ config: capped, reviewsToday: 3 })), {
        action: 'wait',
        until: at('2026-11-26T08:00:00Z'),
        reason: 'daily-cap',
        cap: 3,
        done: 3,
      })
    })

    it('has no limit when the cap is none', () => {
      assert.equal(
        decide(input({ config: config({ dailyCap: null }), reviewsToday: 999 })).action,
        'run',
      )
    })

    it('resets at local midnight even on the days the clocks change', () => {
      const spring = decide(
        input({ config: capped, reviewsToday: 3, now: at('2026-03-08T19:00:00Z') }),
      )
      assert.equal((spring as { until: number }).until, at('2026-03-09T07:00:00Z'))
      const fall = decide(
        input({ config: capped, reviewsToday: 3, now: at('2026-11-01T20:00:00Z') }),
      )
      assert.equal((fall as { until: number }).until, at('2026-11-02T08:00:00Z'))
    })
  })

  describe('a usage-limit pause', () => {
    const pause = (until: string) => ({
      until: at(until),
      hits: 1,
      relimits: 0,
      cleared: false,
      failedChecks: 0,
      at: at('2026-11-25T19:00:00Z'),
      scope: 'session',
      source: 'reset' as const,
      resetText: 'resets 3:45pm',
    })

    it('holds the queue until it ends', () => {
      assert.deepEqual(decide(input({ usagePause: pause('2026-11-25T23:46:00Z') })), {
        action: 'wait',
        until: at('2026-11-25T23:46:00Z'),
        reason: 'usage-limit',
        scope: 'session',
        resetText: 'resets 3:45pm',
      })
    })

    it('is ignored once its time has passed', () => {
      assert.equal(decide(input({ usagePause: pause('2026-11-25T19:59:00Z') })).action, 'run')
      assert.equal(decide(input({ usagePause: pause('2026-11-25T20:00:00Z') })).action, 'run')
    })

    it('and quiet hours wait for whichever ends last', () => {
      const quiet = config({ quietHours: night })
      const now = at('2026-11-26T07:30:00Z') // 23:30 PST; quiet hours end at 15:00Z
      const longer = decide(
        input({ now, config: quiet, usagePause: pause('2026-11-26T20:00:00Z') }),
      )
      assert.equal((longer as { reason: string }).reason, 'usage-limit')
      const shorter = decide(
        input({ now, config: quiet, usagePause: pause('2026-11-26T09:00:00Z') }),
      )
      assert.equal((shorter as { reason: string }).reason, 'quiet-hours')
    })

    it('and the daily cap wait for whichever ends last', () => {
      const capped = config({ dailyCap: 1 })
      const waited = decide(
        input({ config: capped, reviewsToday: 1, usagePause: pause('2026-11-26T20:00:00Z') }),
      ) as { reason: string; until: number }
      assert.equal(waited.reason, 'usage-limit')
      assert.equal(waited.until, at('2026-11-26T20:00:00Z'))
    })
  })

  describe('an interactive session', () => {
    it('holds the review and asks again in two minutes', () => {
      assert.deepEqual(decide(input({ interactive: 'open' })), {
        action: 'wait',
        until: at('2026-11-25T20:00:00Z') + INTERACTIVE_RECHECK_MS,
        reason: 'interactive-session',
        detection: 'open',
      })
    })

    it('is off by default: an open session does not hold a review', () => {
      assert.equal(DEFAULT_SCHEDULE.waitForInteractive, false)
      assert.equal(
        decide(input({ interactive: 'open', config: { ...DEFAULT_SCHEDULE, timeZone: LA } }))
          .action,
        'run',
      )
    })

    it('is ignored when the setting is off', () => {
      assert.equal(
        decide(input({ interactive: 'open', config: config({ waitForInteractive: false }) }))
          .action,
        'run',
      )
    })

    it('treats "could not tell" as not open by default, and as open when told to wait', () => {
      assert.equal(decide(input({ interactive: 'unknown' })).action, 'run')
      const waits = decide(
        input({ interactive: 'unknown', config: config({ whenInteractiveUnknown: 'wait' }) }),
      )
      assert.equal(waits.action, 'wait')
      assert.equal((waits as { detection: string }).detection, 'unknown')
    })

    it('comes after the blocks that name an instant', () => {
      const capped = config({ dailyCap: 1 })
      assert.equal(
        (
          decide(input({ config: capped, reviewsToday: 1, interactive: 'open' })) as {
            reason: string
          }
        ).reason,
        'daily-cap',
      )
    })
  })
})

describe('what the person is told', () => {
  it('says what is waited for and until when, in the owner’s time', () => {
    const now = at('2026-11-26T07:30:00Z')
    const text = (over: Partial<DecideInput>): string =>
      describeNextAction(decide(input({ now, ...over })), LA)
    assert.equal(text({ queued: 0 }), 'nothing is waiting for a review')
    assert.equal(text({}), 'ready to review the next pull request')
    assert.equal(text({ running: true }), 'a review is already running')
    assert.equal(
      text({ config: config({ quietHours: night }) }),
      'waiting until 2026-11-26 07:00: quiet hours',
    )
    assert.equal(
      text({ config: config({ dailyCap: 2 }), reviewsToday: 2 }),
      'waiting until 2026-11-26 00:00: 2 of 2 reviews started today',
    )
    assert.equal(
      text({
        usagePause: {
          until: at('2026-11-26T23:46:00Z'),
          hits: 1,
          relimits: 0,
          cleared: false,
          failedChecks: 0,
          at: now,
          scope: 'weekly',
          source: 'reset',
          resetText: null,
        },
      }),
      'paused until 2026-11-26 15:46: the Claude weekly limit was reached; PRowlet keeps checking, so it may be sooner',
    )
    assert.match(
      text({ interactive: 'open' }),
      /^waiting until 2026-11-25 23:32: a Claude Code session is open/,
    )
  })
})

describe('a pause the owner asked for', () => {
  it('holds the queue with no end time, even when nothing is waiting', () => {
    assert.deepEqual(decide(input({ paused: true })), {
      action: 'wait',
      until: null,
      reason: 'paused',
    })
    assert.equal(decide(input({ paused: true, queued: 0 })).action, 'wait')
  })

  it('lets a review that is already running be reported as running', () => {
    assert.equal(
      (decide(input({ paused: true, running: true })) as { reason: string }).reason,
      'already-running',
    )
  })

  it('is told in words that name the command that ends it', () => {
    assert.match(describeNextAction(decide(input({ paused: true })), LA), /prowlet resume/)
  })
})

describe('the request reserve', () => {
  const now = at('2026-11-25T20:00:00Z')
  const until = now + 10 * 60_000

  it('waits until the reserve ends, then stops waiting', () => {
    assert.deepEqual(decide(input({ now, reserveUntil: until })), {
      action: 'wait',
      until,
      reason: 'request-reserve',
    })
    assert.equal(decide(input({ now: until, reserveUntil: until })).action, 'run')
    assert.equal(decide(input({ now: until + 1, reserveUntil: until })).action, 'run')
  })
  it('does not wait for a null or absent reserve', () => {
    assert.equal(decide(input({ now, reserveUntil: null })).action, 'run')
    assert.equal(decide(input({ now })).action, 'run')
  })
  it('says what it waits for, in the owner’s time', () => {
    assert.equal(
      describeNextAction(decide(input({ now, reserveUntil: until })), LA),
      'waiting until 2026-11-25 12:10: your `reserve_requests` setting keeps the GitHub requests that are left for your other tools',
    )
  })
})
