import { DEFAULT_RETRIES } from '../../src/core/giveUp.js'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parseEnvelope } from '../../src/core/envelope.js'
import {
  BACKOFF_FIRST_MS,
  BACKOFF_MAX_MS,
  CHECK_RETRY_MS,
  RESET_MARGIN_MAX_MS,
  RESET_MARGIN_MIN_MS,
  THROTTLE_HOLD_MS,
  afterCheckFailed,
  backoffMs,
  classifyUsageLimit,
  isAdminPause,
  pauseAfterLimit,
  readThrottle,
  readUsagePause,
  throttleFailure,
} from '../../src/core/usageLimit.js'
import type { UsageLimitHit, UsagePause } from '../../src/core/usageLimit.js'
import { localParts } from '../../src/core/zonedTime.js'
import {
  LIMIT_RUNS,
  LIMIT_WITHOUT_TIME,
  OBSERVED_FIVE_HOUR_LIMIT,
  OBSERVED_FIVE_HOUR_LIMIT_1PM,
  OBSERVED_WEEKLY_LIMIT_DATED,
  PLAIN_429,
  OPUS_LIMIT,
  PRE_WARNING,
  RECORDED_PRINT_LIMIT,
  RECORDED_RESETS_AT_S,
  SESSION_LIMIT,
  SESSION_LIMIT_WITH_ZONE,
  WEEKLY_LIMIT,
  ranWith,
} from '../fixtures/usageLimit.js'

const LA = 'America/Los_Angeles'
const at = (iso: string): number => Date.parse(iso)
/** A random source that always draws 0, so the margin after a reset is exactly its minimum. */
const NO_JITTER = { next: () => 0 }

function hitOf(text: string): UsageLimitHit {
  const hit = classifyUsageLimit(text)
  assert.ok(hit, text)
  return hit
}

describe('recognising a usage limit (synthetic, unverified wording)', () => {
  it('reads the scope and the reset wording', () => {
    assert.deepEqual(hitOf(SESSION_LIMIT), {
      scope: 'session',
      reset: { hour: 15, minute: 45, text: 'resets 3:45pm' },
    })
    assert.deepEqual(hitOf(WEEKLY_LIMIT), {
      scope: 'weekly',
      reset: { hour: 0, minute: 0, weekday: 1, text: 'resets Mon 12:00am' },
    })
    assert.equal(hitOf(OPUS_LIMIT).scope, 'opus')
    assert.equal(hitOf(SESSION_LIMIT_WITH_ZONE).reset?.zone, 'Europe/London')
  })

  it('reads the limit observed through the agent API', () => {
    assert.deepEqual(hitOf(OBSERVED_FIVE_HOUR_LIMIT), {
      scope: '5-hour',
      reset: {
        hour: 20,
        minute: 0,
        zone: 'America/Los_Angeles',
        text: 'resets 8:00pm (America/Los_Angeles)',
      },
    })
    const wrapped = `API Error: 429 {"type":"rate_limit","message":"${OBSERVED_FIVE_HOUR_LIMIT}"}`
    assert.equal(hitOf(wrapped).scope, '5-hour')
    assert.equal(hitOf("429 rate_limit: You've hit your 5-hour limit").reset, null)
    assert.equal(classifyUsageLimit(PLAIN_429), null)
  })

  it('reads a limit with no time, and wording variants', () => {
    assert.deepEqual(hitOf(LIMIT_WITHOUT_TIME), { scope: '', reset: null })
    assert.equal(hitOf('You have reached your usage limit. It resets at 3pm.').reset?.hour, 15)
    assert.equal(hitOf("you've hit your session limit · resets 12:30 PM").reset?.hour, 12)
    assert.equal(hitOf("You've hit your session limit · resets 12am").reset?.hour, 0)
  })

  it('ignores a reset it cannot read rather than guessing', () => {
    assert.equal(hitOf("You've hit your session limit · resets 13:45pm").reset, null)
    assert.equal(hitOf("You've hit your session limit · resets tomorrow").reset, null)
    assert.equal(hitOf("You've hit your session limit · resets 3:75pm").reset, null)
  })

  it('ignores a zone the platform does not know', () => {
    assert.equal(
      hitOf("You've hit your session limit · resets 3:45pm (Mars/Base)").reset?.zone,
      undefined,
    )
  })

  it('does not call the 85% pre-warning, other errors or a spending cap a limit', () => {
    assert.equal(classifyUsageLimit(PRE_WARNING), null)
    assert.equal(classifyUsageLimit('API Error: 429 rate_limit_error'), null)
    assert.equal(classifyUsageLimit('Not logged in'), null)
  })

  it('does not pause for spending, billing, credit or organisation wording', () => {
    for (const text of [
      "You've hit your org monthly spend limit",
      'You have hit your organization spending limit',
      'monthly spending cap reached. usage limit reached',
      "You've hit your credit limit · resets 3pm",
      'billing: usage limit reached',
    ]) {
      assert.equal(classifyUsageLimit(text), null, text)
    }
  })

  it('still pauses when a limit message sits beside an unrelated money-ish or org-ish word', () => {
    const noise = [
      'warning: credit for this run was not recorded',
      'note: output caps ignored',
      'cloning https://github.com/org/repo',
      'policy: organization settings apply',
      'extra billing info omitted on an earlier line',
    ]
    for (const line of noise) {
      for (const text of [
        `${line}\n${OBSERVED_FIVE_HOUR_LIMIT}`,
        `${OBSERVED_FIVE_HOUR_LIMIT}\n${line}`,
      ]) {
        const hit = classifyUsageLimit(text)
        assert.equal(hit?.scope, '5-hour', text)
        assert.equal(hit?.reset?.hour, 20, text)
      }
    }
  })

  it('still ignores spending wording on the same line as the limit phrase', () => {
    for (const text of [
      `${OBSERVED_FIVE_HOUR_LIMIT} (billing: org monthly spend limit)`,
      "You've hit your credit limit · resets 3pm\nok",
      'spend cap reached; usage limit reached\nunrelated line',
      "You've hit your monthly cap · resets 3pm",
      'out of credits: usage limit reached',
    ]) {
      assert.equal(classifyUsageLimit(text), null, text)
    }
  })

  it('keeps only known scope words', () => {
    assert.equal(hitOf("You've hit your secret-token-abc limit · resets 3pm").scope, '')
    assert.equal(hitOf("You've hit your 12-hour limit · resets 3pm").scope, '12-hour')
  })

  it('builds the display text from the parsed fields only', () => {
    const hit = hitOf("You've hit your session limit · resets 3pm (https://evil.example/?t=abc)")
    assert.deepEqual(hit.reset, { hour: 15, minute: 0, text: 'resets 3:00pm' })
    assert.equal(
      hitOf("You've hit your weekly limit · resets Mon 12:00am (Mars/Base)").reset?.text,
      'resets Mon 12:00am',
    )
    assert.equal(hitOf(SESSION_LIMIT_WITH_ZONE).reset?.text, 'resets 3:45pm (Europe/London)')
  })

  for (const [name, ran] of Object.entries(LIMIT_RUNS)) {
    it(`finds it through the engine's own failure for: ${name}`, () => {
      const parsed = parseEnvelope(ran)
      assert.equal(parsed.ok, false)
      if (parsed.ok) return
      assert.equal(parsed.failure.kind, 'usage-limit')
      assert.equal(parsed.failure.limit?.scope, 'session')
      assert.equal(parsed.failure.limit?.reset?.hour, 15)
    })
  }

  it('reads the limit recorded from claude -p, and waits past the moment its event names', () => {
    const lines = RECORDED_PRINT_LIMIT.stdout.trim().split('\n')
    const parsed = parseEnvelope({ ...RECORDED_PRINT_LIMIT, stdout: lines.at(-1) ?? '' })
    assert.ok(!parsed.ok)
    assert.equal(parsed.failure.kind, 'usage-limit')
    const hit = parsed.failure.limit
    assert.ok(hit)
    assert.equal(hit.scope, '5-hour')
    const { until } = pauseAfterLimit({
      hit,
      now: at('2026-12-24T09:38:00Z'),
      ownerTimeZone: LA,
      previous: null,
      rng: NO_JITTER,
    })
    assert.equal(until, RECORDED_RESETS_AT_S * 1000 + RESET_MARGIN_MIN_MS)
  })

  it('does not mistake an ordinary non-JSON success for a limit', () => {
    const parsed = parseEnvelope(ranWith({ code: 0, stdout: 'hello' }))
    assert.equal(parsed.ok, false)
    if (!parsed.ok) assert.equal(parsed.failure.kind, 'not-json')
  })
})

describe('the pause a limit starts', () => {
  const pause = (text: string, now: string, previous: UsagePause | null = null): UsagePause =>
    pauseAfterLimit({ hit: hitOf(text), now: at(now), ownerTimeZone: LA, previous, rng: NO_JITTER })

  it('lasts until just after the reset, today when it has not passed', () => {
    const p = pause(SESSION_LIMIT, '2026-11-25T20:00:00Z') // 12:00 PST
    assert.equal(p.until, at('2026-11-25T23:45:00Z') + RESET_MARGIN_MIN_MS)
    assert.equal(p.source, 'reset')
    assert.equal(p.hits, 1)
    assert.equal(p.scope, 'session')
    assert.equal(p.resetText, 'resets 3:45pm')
  })

  it('goes to tomorrow when the time has passed today (a scope with no stated length)', () => {
    const p = pause(OPUS_LIMIT, '2026-11-26T00:10:00Z') // 16:10 PST
    assert.equal(p.until, at('2026-11-26T23:45:00Z') + RESET_MARGIN_MIN_MS)
    assert.equal(p.source, 'reset')
  })

  it('reads a weekday reset, and a stated zone over the owner’s', () => {
    assert.equal(
      pause(WEEKLY_LIMIT, '2026-11-25T20:00:00Z').until,
      at('2026-11-30T08:00:00Z') + RESET_MARGIN_MIN_MS,
    )
    assert.equal(
      pause(SESSION_LIMIT_WITH_ZONE, '2026-11-25T12:00:00Z').until,
      at('2026-11-25T15:45:00Z') + RESET_MARGIN_MIN_MS, // 3:45pm in London, 3h45 away
    )
  })

  it('backs off 15 minutes, doubling, up to three hours, when there is no time', () => {
    const start = '2026-11-25T20:00:00Z'
    const first = pause(LIMIT_WITHOUT_TIME, start)
    assert.equal(first.until, at(start) + BACKOFF_FIRST_MS)
    assert.equal(first.source, 'backoff')
    assert.equal(first.resetText, null)
    const second = pause(LIMIT_WITHOUT_TIME, '2026-11-25T20:16:00Z', first)
    assert.equal(second.hits, 2)
    assert.equal(second.until, at('2026-11-25T20:16:00Z') + 2 * BACKOFF_FIRST_MS)
    assert.deepEqual(
      [1, 2, 3, 4, 5, 6, 40].map((n) => backoffMs(n) / 60_000),
      [15, 30, 60, 120, 180, 180, 180],
    )
    assert.equal(backoffMs(40), BACKOFF_MAX_MS)
  })

  it('starts the count again after a day, and after a review that worked', () => {
    const old = pause(LIMIT_WITHOUT_TIME, '2026-11-20T20:00:00Z')
    assert.equal(pause(LIMIT_WITHOUT_TIME, '2026-11-25T20:00:00Z', old).hits, 1)
  })

  it('lets the longer back-off win when a stated reset keeps being hit straight away', () => {
    let previous: UsagePause | null = null
    let now = at('2026-11-25T20:00:00Z') // 12:00 PST
    const waits: number[] = []
    for (let n = 0; n < 5; n++) {
      // Each message says the limit lifts a minute from now, and each time it does not.
      const soon = localParts(now + 60_000, LA)
      const hit: UsageLimitHit = {
        scope: 'session',
        reset: { hour: soon.hour, minute: soon.minute, text: 'resets in a minute' },
      }
      previous = pauseAfterLimit({ hit, now, ownerTimeZone: LA, previous, rng: NO_JITTER })
      waits.push((previous.until - now) / 60_000)
      now = previous.until
    }
    assert.deepEqual(waits, [2, 30, 60, 120, 180])
  })

  it('keeps holding the queue after too many back-offs in a row, one long wait per hit', () => {
    let previous: UsagePause | null = null
    let now = at('2026-11-25T20:00:00Z')
    const untils: number[] = []
    for (let n = 1; n <= 8; n++) {
      previous = pauseAfterLimit({
        hit: hitOf(LIMIT_WITHOUT_TIME),
        now,
        ownerTimeZone: LA,
        previous,
        rng: NO_JITTER,
      })
      untils.push(previous.until - now)
      now = Math.max(previous.until, now + 60_000)
    }
    assert.deepEqual(
      untils,
      [15, 30, 60, 120, 180, 180, 180, 180].map((m) => m * 60_000),
    )
    assert.equal(
      previous?.relimits,
      DEFAULT_RETRIES.usageLimitRepeats + 2,
      'every hit after the first is a re-limit',
    )
  })

  it('counts a limit met again while its own wait is in force once, with the later end', () => {
    const stated = 'You’ve hit your session limit · resets 3:45pm'
    const first = pause(stated, '2026-11-26T20:00:00Z')
    const again = pause('You’ve hit your session limit', '2026-11-26T20:01:00Z', first)
    assert.deepEqual(
      [again.hits, again.relimits, again.until, again.source, again.resetText],
      [1, 0, first.until, first.source, first.resetText],
    )
    const short = pause('You’ve hit your session limit', '2026-11-26T20:00:00Z')
    const longer = pause(stated, '2026-11-26T20:01:00Z', short)
    assert.deepEqual([longer.hits, longer.relimits, longer.until], [1, 0, first.until])
  })

  it('names the limit whose end stands, and keeps what the early checks learned', () => {
    const weekly = 'You’ve hit your weekly limit · resets Monday 12am'
    const first = { ...pause(weekly, '2026-11-26T20:00:00Z'), early: 3 }
    const again = pause('You’ve hit your session limit', '2026-11-26T20:01:00Z', first)
    assert.deepEqual([again.scope, again.until], [first.scope, first.until])
    assert.match(first.scope, /week/)
    assert.equal(again.early, 3)
  })

  it('counts a limit met after the wait ended as one more in a row', () => {
    const first = pause('You’ve hit your session limit', '2026-11-26T20:00:00Z')
    const after = new Date(first.until + 1000).toISOString()
    const second = pause('You’ve hit your session limit', after, first)
    assert.deepEqual([second.hits, second.relimits], [2, 1])
    // a wait a check ended early is over too
    const cleared = pause('You’ve hit your session limit', '2026-11-26T20:01:00Z', {
      ...first,
      cleared: true,
    })
    assert.deepEqual([cleared.hits, cleared.relimits], [2, 1])
  })

  describe('a stated time that cannot be believed', () => {
    it('backs off when the reset time went by seconds ago', () => {
      const p = pause(OBSERVED_FIVE_HOUR_LIMIT, '2026-11-26T04:00:30Z') // 20:00:30 PST, "resets 8pm"
      assert.equal(p.source, 'backoff')
      assert.equal(p.until, at('2026-11-26T04:00:30Z') + BACKOFF_FIRST_MS)
    })
    it('draws the line at 15 minutes past the stated time', () => {
      const text = "You've hit your weekly limit · resets 8pm (America/Los_Angeles)"
      assert.equal(pause(text, '2026-11-26T04:14:00Z').source, 'backoff') // 14 minutes after 8pm
      const old = pause(text, '2026-11-26T04:16:00Z') // 16 minutes after: a day away, believed
      assert.equal(old.source, 'reset')
      assert.equal(old.until, at('2026-11-27T04:00:00Z') + RESET_MARGIN_MIN_MS)
    })
    it('believes a reset still ahead within the scope length', () => {
      const p = pause(OBSERVED_FIVE_HOUR_LIMIT, '2026-11-26T00:30:00Z') // 16:30 PST, 3.5 h before 8pm
      assert.equal(p.source, 'reset')
      assert.equal(p.until, at('2026-11-26T04:00:00Z') + RESET_MARGIN_MIN_MS)
    })
    it('backs off when a session or N-hour reset is further away than its length', () => {
      // 5 hours and 1 minute ahead of a session limit, then exactly 5 hours
      assert.equal(pause(SESSION_LIMIT, '2026-11-25T18:44:00Z').source, 'backoff') // 10:44 PST, 5h01 before 3:45pm
      assert.equal(pause(SESSION_LIMIT, '2026-11-25T18:45:00Z').source, 'reset') // exactly 5h
      assert.equal(
        pause("You've hit your 2-hour limit · resets 3:45pm", '2026-11-25T20:00:00Z').source,
        'backoff', // 3h45 ahead of a 2-hour limit
      )
    })
    it('does not limit the length of a weekly limit', () => {
      assert.equal(pause(WEEKLY_LIMIT, '2026-11-25T20:00:00Z').source, 'reset')
    })
  })

  it('counts a limit that comes straight after the pause ended as a re-limit, and forgets after a day', () => {
    let previous: UsagePause | null = null
    let now = at('2026-11-25T20:00:00Z')
    const counts: number[] = []
    for (let n = 0; n < 7; n++) {
      previous = pauseAfterLimit({
        hit: hitOf(OPUS_LIMIT),
        now,
        ownerTimeZone: LA,
        previous,
        rng: NO_JITTER,
      })
      counts.push(previous.relimits)
      now = previous.until + 1000
    }
    assert.deepEqual(counts, [0, 1, 2, 3, 4, 5, 6])
    assert.equal(DEFAULT_RETRIES.usageLimitRepeats, 5)
    const later = pauseAfterLimit({
      hit: hitOf(OPUS_LIMIT),
      now: (previous as UsagePause).until + 25 * 3_600_000,
      ownerTimeZone: LA,
      previous,
      rng: NO_JITTER,
    })
    assert.equal(later.relimits, 0)
    assert.equal(later.cleared, false)
    assert.equal(later.failedChecks, 0)
  })

  it('keeps a check the owner asked for and the time of the last check when a second review meets the wait', () => {
    const now = at('2026-11-25T20:00:00Z')
    const met = (previous: UsagePause | null, when: number): UsagePause =>
      pauseAfterLimit({
        hit: hitOf(OPUS_LIMIT),
        now: when,
        ownerTimeZone: LA,
        previous,
        rng: NO_JITTER,
      })
    const waiting = { ...met(null, now), asked: true, checkedAt: now + 1000 }
    const again = met(waiting, now + 2000)
    assert.equal(again.asked, true)
    assert.equal(again.checkedAt, now + 1000)
  })

  it('never waits longer than a week and a day for a stated reset', () => {
    const p = pause(WEEKLY_LIMIT, '2026-11-25T20:00:00Z')
    assert.ok(p.until - at('2026-11-25T20:00:00Z') <= 8 * 86_400_000 + RESET_MARGIN_MIN_MS)
  })
})

describe('reading the stored pause', () => {
  const good: UsagePause = {
    until: 5,
    hits: 1,
    relimits: 0,
    cleared: false,
    failedChecks: 0,
    at: 1,
    scope: 's',
    source: 'reset',
    resetText: null,
  }
  it('accepts a whole pause and ignores anything else', () => {
    assert.deepEqual(readUsagePause(good), { pause: good, malformed: false })
    assert.deepEqual(readUsagePause(null), { pause: null, malformed: false })
    const older: Record<string, unknown> = { ...good, source: 'backoff', hits: 3 }
    for (const key of ['relimits', 'cleared', 'failedChecks']) delete older[key]
    assert.deepEqual(
      [
        readUsagePause(older).pause?.relimits,
        readUsagePause(older).pause?.cleared,
        readUsagePause(older).pause?.failedChecks,
      ],
      [0, false, 0],
    )
    for (const bad of [
      'x',
      42,
      {},
      { ...good, until: 'soon' },
      { ...good, until: null },
      { ...good, hits: Number.NaN },
      { ...good, source: 'other' },
      { ...good, scope: 3 },
      { ...good, relimits: 'x' },
      { ...good, cleared: 'yes' },
      { ...good, failedChecks: Number.NaN },
    ]) {
      assert.deepEqual(readUsagePause(bad), { pause: null, malformed: true }, JSON.stringify(bad))
    }
  })

  it('cuts an obeyed pause to 8 days after it was seen', () => {
    const day = 86_400_000
    const far = { ...good, until: 400 * day, at: 10 * day }
    assert.equal(readUsagePause(far).pause?.until, 18 * day)
    assert.equal(readUsagePause({ ...good, until: 12 * day, at: 10 * day }).pause?.until, 12 * day)
  })

  it('also cuts it to 8 days after now: a recorded time in the future slips past the cut from `at`', () => {
    const day = 86_400_000
    const future = { ...good, until: 400 * day, at: 300 * day }
    assert.equal(
      readUsagePause(future).pause?.until,
      308 * day,
      'without a clock only `at` limits it',
    )
    assert.equal(readUsagePause(future, 10 * day).pause?.until, 18 * day)
    assert.equal(
      readUsagePause({ ...good, until: 12 * day, at: 10 * day }, 10 * day).pause?.until,
      12 * day,
    )
  })
})

describe('reading the limit among other lines', () => {
  it('finds a real limit after an earlier line about money that also matched a phrase', () => {
    const text = `You've hit your credit limit\n${OBSERVED_FIVE_HOUR_LIMIT}`
    assert.equal(classifyUsageLimit(text)?.scope, '5-hour')
    const second = `You've hit your org spend limit · resets 3pm\nYou've hit your session limit · resets 4pm`
    const hit = classifyUsageLimit(second)
    assert.equal(hit?.scope, 'session')
    assert.equal(hit?.reset?.hour, 16)
  })

  it('finds a later match of the same phrase when an earlier one is about money', () => {
    const text = `billing: usage limit reached\nunrelated\nusage limit reached · resets 9pm`
    assert.equal(classifyUsageLimit(text)?.reset?.hour, 21)
  })

  it('reads the reset only from the limit line and its window, not 2000 characters later', () => {
    const far = `You've hit your session limit\n${'x'.repeat(2000)}\nresets Sun 11pm`
    assert.deepEqual(classifyUsageLimit(far), { scope: 'session', reset: null })
    const longLine = `You've hit your session limit ${'y'.repeat(2000)} resets Sun 11pm`
    assert.equal(classifyUsageLimit(longLine)?.reset, null)
    const near = `You've hit your session limit ${'y'.repeat(100)} resets 3pm`
    assert.equal(classifyUsageLimit(near)?.reset?.hour, 15)
  })
})

describe('the stagger after a stated reset', () => {
  const draw = (value: number, text = OBSERVED_FIVE_HOUR_LIMIT): UsagePause =>
    pauseAfterLimit({
      hit: hitOf(text),
      now: at('2026-11-26T02:00:00Z'), // 18:00 PST, two hours before "resets 8pm"
      ownerTimeZone: LA,
      previous: null,
      rng: { next: () => value },
    })
  const reset = at('2026-11-26T04:00:00Z')

  it('ends one to three minutes after the reset, by the random draw', () => {
    assert.equal(draw(0).until - reset, 60_000)
    assert.equal(draw(0.5).until - reset, 120_000)
    assert.equal(draw(0.999999).until - reset, 179_999)
    assert.equal(RESET_MARGIN_MAX_MS - RESET_MARGIN_MIN_MS, 120_000)
    for (const value of [0, 0.1, 0.33, 0.5, 0.77, 0.999999]) {
      const margin = draw(value).until - reset
      assert.ok(margin >= 60_000 && margin < 180_000, `margin ${margin} for ${value}`)
    }
  })

  it('does not draw when the wait is a back-off', () => {
    const p = pauseAfterLimit({
      hit: hitOf(LIMIT_WITHOUT_TIME),
      now: reset,
      ownerTimeZone: LA,
      previous: null,
      rng: {
        next: () => {
          throw new Error('no draw expected')
        },
      },
    })
    assert.equal(p.until, reset + BACKOFF_FIRST_MS)
  })

  it('reads both recorded wordings of the 5-hour limit', () => {
    for (const text of [OBSERVED_FIVE_HOUR_LIMIT, OBSERVED_FIVE_HOUR_LIMIT_1PM]) {
      const hit = hitOf(text)
      assert.equal(hit.scope, '5-hour')
      assert.equal(hit.reset?.zone, LA)
    }
    assert.equal(hitOf(OBSERVED_FIVE_HOUR_LIMIT_1PM).reset?.hour, 13)
    const withStatus = `API Error: 429 rate_limit_error\n${OBSERVED_FIVE_HOUR_LIMIT_1PM}`
    assert.equal(hitOf(withStatus).reset?.hour, 13)
  })
})

describe('an administrator switch-off', () => {
  it('is recognised by its wordings', () => {
    for (const text of [
      'Claude is disabled by your admin',
      'Your allocation has been disabled',
      'Your organization has paused access to Claude',
      'Your organisation has turned off Claude for this account',
      'Claude was paused by your administrator',
      'The daily cap was reached for your organization',
    ]) {
      assert.equal(isAdminPause(text), true, text)
    }
  })
  it('is not read from a plain limit, a money cap or a pre-warning', () => {
    for (const text of [
      OBSERVED_FIVE_HOUR_LIMIT,
      SESSION_LIMIT,
      PLAIN_429,
      PRE_WARNING,
      "You've hit your monthly spending cap",
      'the admin panel of the repository was changed',
    ]) {
      assert.equal(isAdminPause(text), false, text)
    }
  })
  it('becomes an admin-pause failure, not a usage-limit pause', () => {
    const parsed = parseEnvelope(
      ranWith({
        code: 1,
        stdout: "You've hit your limit; the account is disabled by your admin\n",
      }),
    )
    assert.equal(parsed.ok, false)
    if (!parsed.ok) assert.equal(parsed.failure.kind, 'admin-pause')
  })
})

describe('the clear check after a failed answer', () => {
  const pause = (over: Partial<UsagePause>): UsagePause => ({
    until: 1000,
    hits: 1,
    relimits: 0,
    cleared: false,
    failedChecks: 0,
    at: 0,
    scope: 'session',
    source: 'reset',
    resetText: null,
    ...over,
  })
  it('retries after 2 and 4 minutes, then lets reviews start when the reset was stated', () => {
    const first = afterCheckFailed(pause({}), 5000)
    assert.deepEqual(first, { resume: false, until: 5000 + 120_000, failedChecks: 1 })
    const second = afterCheckFailed(pause({ failedChecks: 1 }), 5000)
    assert.deepEqual(second, { resume: false, until: 5000 + 240_000, failedChecks: 2 })
    assert.deepEqual(afterCheckFailed(pause({ failedChecks: 2 }), 5000), { resume: true })
    assert.deepEqual(CHECK_RETRY_MS, [120_000, 240_000, 480_000])
  })
  it('never lets reviews start blind when no reset was stated: 2, 4, 8, 8 minutes', () => {
    const waits: number[] = []
    let failed = 0
    for (let n = 0; n < 6; n++) {
      const next = afterCheckFailed(pause({ source: 'backoff', failedChecks: failed }), 0)
      assert.equal(next.resume, false)
      if (!next.resume) {
        waits.push(next.until / 60_000)
        failed = next.failedChecks
      }
    }
    assert.deepEqual(waits, [2, 4, 8, 8, 8, 8])
  })
})

describe('the throttle', () => {
  it('holds 2, then 4, then 8 minutes, then leaves the failure to the circuit breaker', () => {
    let state = null as ReturnType<typeof readThrottle>
    const holds: number[] = []
    for (let n = 0; n < 3; n++) {
      const next = throttleFailure(state, 10_000)
      assert.equal(next.hold, true)
      if (next.hold) {
        holds.push((next.throttle.until - 10_000) / 60_000)
        state = next.throttle
      }
    }
    assert.deepEqual(holds, [2, 4, 8])
    assert.deepEqual(throttleFailure(state, 10_000), { hold: false, streak: 4 })
    assert.deepEqual(
      THROTTLE_HOLD_MS,
      [2, 4, 8].map((m) => m * 60_000),
    )
  })
  it('is read from the database only when whole, and never as a hold longer than 8 minutes', () => {
    assert.deepEqual(readThrottle({ streak: 2, until: 9 }, 0), { streak: 2, until: 9 })
    assert.equal(readThrottle({ streak: 2, until: 9 * 3_600_000 }, 0)?.until, 8 * 60_000)
    for (const bad of [
      null,
      'x',
      {},
      { streak: 0, until: 1 },
      { streak: 1.5, until: 1 },
      { streak: 1, until: 'x' },
    ]) {
      assert.equal(readThrottle(bad, 0), null)
    }
  })
})

describe('a reset given as a date', () => {
  const PT = 'America/Los_Angeles'
  const dated = (text: string, now: string, rngValue = 0): UsagePause =>
    pauseAfterLimit({
      hit: hitOf(text),
      now: at(now),
      ownerTimeZone: PT,
      previous: null,
      rng: { next: () => rngValue },
    })

  it('reads the exact weekly message: until Nov 29 3am Pacific plus the stagger, scope weekly', () => {
    const hit = hitOf(OBSERVED_WEEKLY_LIMIT_DATED)
    assert.equal(hit.scope, 'weekly')
    assert.deepEqual(
      [hit.reset?.month, hit.reset?.day, hit.reset?.hour, hit.reset?.minute, hit.reset?.zone],
      [11, 29, 3, 0, PT],
    )
    assert.equal(hit.reset?.text, 'resets Nov 29 at 3:00am (America/Los_Angeles)')
    const now = '2026-11-27T15:50:00-08:00'
    const reset = at('2026-11-29T03:00:00-08:00')
    const p = dated(OBSERVED_WEEKLY_LIMIT_DATED, now)
    assert.equal(p.source, 'reset')
    assert.equal(p.scope, 'weekly')
    assert.equal(p.until, reset + 60_000)
    assert.equal(dated(OBSERVED_WEEKLY_LIMIT_DATED, now, 0.5).until, reset + 120_000)
    assert.equal(dated(OBSERVED_WEEKLY_LIMIT_DATED, now, 0.999999).until, reset + 179_999)
  })

  it('reads the other forms: a full month name with minutes, and a comma', () => {
    const now = '2026-11-27T15:50:00-08:00'
    const long = dated(
      "You've hit your weekly limit · resets November 29 at 3:30pm (America/Los_Angeles)",
      now,
    )
    assert.equal(long.until, at('2026-11-29T15:30:00-08:00') + 60_000)
    const comma = dated(
      "You've hit your weekly limit · resets Nov 29, 3am (America/Los_Angeles)",
      now,
    )
    assert.equal(comma.until, at('2026-11-29T03:00:00-08:00') + 60_000)
    const upper = dated(
      "You've hit your weekly limit · resets NOV 29 3AM (America/Los_Angeles)",
      now,
    )
    assert.equal(upper.until, comma.until)
  })

  it('uses the named zone, not the owner zone', () => {
    const p = dated(
      "You've hit your weekly limit · resets Nov 29 at 3am (Europe/London)",
      '2026-11-27T15:50:00-08:00',
    )
    assert.equal(p.until, at('2026-11-29T03:00:00Z') + 60_000)
  })

  it('does not believe a date already past, far past, beyond 8 days, or impossible', () => {
    const backoff = (text: string, now: string): void => {
      const p = dated(text, now)
      assert.equal(p.source, 'backoff', `${text} at ${now}`)
    }
    const weekly = (when: string): string =>
      `You've hit your weekly limit · resets ${when} (America/Los_Angeles)`
    backoff(weekly('Nov 29 at 3am'), '2026-11-29T05:00:00-08:00') // two hours after it
    backoff(weekly('Nov 29 at 3am'), '2026-11-29T20:00:00-08:00') // under a day after it
    backoff(weekly('Mar 3 at 3am'), '2026-11-27T15:50:00-08:00') // months past, next year far away
    backoff(weekly('Dec 7 at 3pm'), '2026-11-27T15:50:00-08:00') // more than 8 days ahead
    // No such day, read where the 8-day cap alone would not reject it (it would roll to 3 March).
    backoff(weekly('Feb 31 at 3am'), '2027-02-27T12:00:00-08:00')
    backoff(weekly('Apr 31 at 3am'), '2027-04-28T12:00:00-08:00')
    assert.equal(dated(weekly('Dec 5 at 3pm'), '2026-11-27T15:50:00-08:00').source, 'reset') // inside 8 days
  })

  it('does not apply the 15-minute stale rule to a dated reset whose clock reading passed today', () => {
    // 3:45pm passed 5 minutes ago today, but the date is two days ahead: a stated reset, not stale.
    const p = dated(
      "You've hit your weekly limit · resets Nov 29 at 3:45pm (America/Los_Angeles)",
      '2026-11-27T15:50:00-08:00',
    )
    assert.equal(p.source, 'reset')
    assert.equal(p.until, at('2026-11-29T15:45:00-08:00') + 60_000)
  })

  it('takes next year for a date more than a day past when next year is within 8 days', () => {
    const p = dated(
      "You've hit your weekly limit · resets Jan 2 at 3am (America/Los_Angeles)",
      '2026-12-30T12:00:00-08:00',
    )
    assert.equal(p.source, 'reset')
    assert.equal(p.until, at('2027-01-02T03:00:00-08:00') + 60_000)
  })

  it('keeps the clock-only and weekday forms as they were', () => {
    assert.equal(hitOf(OBSERVED_FIVE_HOUR_LIMIT).reset?.month, undefined)
    assert.equal(hitOf(WEEKLY_LIMIT).reset?.weekday, 1)
    assert.equal(hitOf(WEEKLY_LIMIT).reset?.month, undefined)
  })
})

describe('the account seen during a wait', () => {
  const now = at('2026-11-26T02:00:00Z')
  const seat = 'a'.repeat(64)
  const pause: UsagePause = {
    until: now + 3_600_000,
    hits: 1,
    relimits: 0,
    cleared: false,
    failedChecks: 0,
    at: now,
    scope: '',
    source: 'backoff',
    resetText: null,
  }

  it('is read back, and dropped when it is not a SHA-256', () => {
    const good = { ...pause, seat, switched: true }
    assert.deepEqual(readUsagePause(good).pause, good)
    for (const bad of ['someone@example.test', 'a'.repeat(63), 7, null])
      assert.equal(readUsagePause({ ...pause, seat: bad }).pause?.seat, undefined)
    assert.equal(readUsagePause({ ...pause, switched: 'yes' }).pause?.switched, undefined)
  })

  it('stays when a second review of the same wait meets the limit, and goes with a new wait', () => {
    const next = (previous: UsagePause, when: number): UsagePause =>
      pauseAfterLimit({
        hit: { scope: '', reset: null },
        now: when,
        ownerTimeZone: LA,
        previous,
        rng: { next: () => 0 },
      })
    assert.equal(next({ ...pause, seat }, now + 1000).seat, seat)
    assert.equal(next({ ...pause, seat }, pause.until + 1000).seat, undefined)
  })
})
