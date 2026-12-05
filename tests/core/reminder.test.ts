import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { REMINDER_AFTER_MS, remindersDue, shouldRemind } from '../../src/core/reminder.js'
import type { WaitingItem } from '../../src/core/reminder.js'
import { fixedClock } from '../fakes.js'

const T0 = 1_000_000_000
const item: WaitingItem = {
  kind: 'draft_ready',
  notifiedAt: T0,
  lastTouchedAt: null,
  reminded: false,
}

describe('shouldRemind', () => {
  it('waits for four hours to the second', () => {
    assert.equal(REMINDER_AFTER_MS, 14_400_000)
    assert.equal(shouldRemind(item, T0 + REMINDER_AFTER_MS - 1000), false)
    assert.equal(shouldRemind(item, T0 + REMINDER_AFTER_MS - 1), false)
    assert.equal(shouldRemind(item, T0 + REMINDER_AFTER_MS), true)
    assert.equal(shouldRemind(item, T0 + REMINDER_AFTER_MS + 60_000), true)
  })

  it('applies to needs_you as well', () => {
    assert.equal(shouldRemind({ ...item, kind: 'needs_you' }, T0 + REMINDER_AFTER_MS), true)
  })

  it('never reminds about kinds that wait on nobody', () => {
    for (const kind of ['no_findings', 'approved', 'failed', 'reminder'] as const) {
      assert.equal(shouldRemind({ ...item, kind }, T0 + 10 * REMINDER_AFTER_MS), false)
    }
  })

  it('stays quiet once the owner has acted, before or after the four hours', () => {
    assert.equal(shouldRemind({ ...item, lastTouchedAt: T0 + 1000 }, T0 + REMINDER_AFTER_MS), false)
    assert.equal(shouldRemind({ ...item, lastTouchedAt: T0 }, T0 + REMINDER_AFTER_MS), false)
    assert.equal(
      shouldRemind(
        { ...item, lastTouchedAt: T0 + REMINDER_AFTER_MS - 1 },
        T0 + 9 * REMINDER_AFTER_MS,
      ),
      false,
    )
  })

  it('ignores a touch from before the notification', () => {
    assert.equal(shouldRemind({ ...item, lastTouchedAt: T0 - 1 }, T0 + REMINDER_AFTER_MS), true)
  })

  it('never reminds twice', () => {
    assert.equal(shouldRemind({ ...item, reminded: true }, T0 + 10 * REMINDER_AFTER_MS), false)
  })
})

describe('remindersDue', () => {
  it('reads the clock and returns the due items; a second pass after marking them returns none', () => {
    const clock = fixedClock(T0 + REMINDER_AFTER_MS - 1000)
    let items: WaitingItem[] = [item, { ...item, notifiedAt: T0 + 60_000 }]
    assert.equal(remindersDue(items, clock).length, 0)
    clock.set(T0 + REMINDER_AFTER_MS)
    const due = remindersDue(items, clock)
    assert.deepEqual(due, [item])
    items = items.map((one) => (due.includes(one) ? { ...one, reminded: true } : one))
    assert.equal(remindersDue(items, clock).length, 0)
    clock.set(T0 + 60_000 + REMINDER_AFTER_MS)
    assert.equal(remindersDue(items, clock).length, 1)
  })
})
