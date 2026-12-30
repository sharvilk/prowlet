// Why pull requests got comments and no approval: the reasons read out of a Comment row's sentence, and the count of
// pull requests behind each, from the newest Comment of each. Fixtures are invented (acme/api).

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { heldFrom, heldReasons } from '../../src/core/listsView.js'
import { REASON_PREFIX, clipSummary } from '../../src/core/notifications.js'
import type { StoredNotification } from '../../src/core/notifications.js'

const row = (over: Partial<StoredNotification> = {}): StoredNotification =>
  ({
    kind: 'posted',
    summary: `${REASON_PREFIX}a check is failing.`,
    repo: 'acme/api',
    number: 1,
    createdAt: 1_000,
    ...over,
  }) as StoredNotification
const because = (reasons: string, over: Partial<StoredNotification> = {}): StoredNotification =>
  row({ summary: `${REASON_PREFIX}${reasons}`, ...over })
const approved = (createdAt: number, number = 1): StoredNotification =>
  row({ kind: 'approved', summary: null, createdAt, number })

describe('the reasons of a Comment', () => {
  it('lists each reason by itself, starting with a capital', () => {
    assert.deepEqual(heldReasons(because('a check is failing; the change is too big.')), [
      'A check is failing',
      'The change is too big',
    ])
  })

  it('leaves out what the line says after the reasons', () => {
    assert.deepEqual(heldReasons(because('a check is failing. The follow-up found 2 things.')), [
      'A check is failing',
    ])
  })

  it('keeps a file name with a dot whole', () => {
    assert.deepEqual(heldReasons(because('it changes config.toml; a check is failing.')), [
      'It changes config.toml',
      'A check is failing',
    ])
  })

  it('leaves out what the clipper wrote at the end of a sentence that was too long', () => {
    const long = Array.from({ length: 9 }, (_, i) => `reason ${i} ${'x'.repeat(40)}`)
    const summary = clipSummary(`${REASON_PREFIX}${long.join('; ')}.`)
    assert.match(summary, /; and more\.$/)
    const reasons = heldReasons(row({ summary }))
    assert.ok(reasons.length > 2 && reasons.every((r) => r.startsWith('Reason ')), String(reasons))
  })

  it('has none for a row that is no Comment, has no sentence or says no reason', () => {
    assert.deepEqual(heldReasons(row({ kind: 'approved' })), [])
    assert.deepEqual(heldReasons(row({ summary: null })), [])
    assert.deepEqual(heldReasons(row({ summary: 'Comment posted: 1 minor.' })), [])
  })
})

describe('what was not approved', () => {
  it('counts a pull request once, by its newest Comment', () => {
    // newest first, as the store returns them
    const posted = [
      because('the change is too big.', { createdAt: 2_000 }),
      because('a check is failing.', { createdAt: 1_000 }),
    ]
    assert.deepEqual(heldFrom(posted, 2, []), {
      count: 1,
      cut: false,
      reasonCount: 1,
      reasons: [{ sentence: 'The change is too big', count: 1, pulls: ['acme/api#1'] }],
    })
  })

  it('drops the older reason when the newest Comment gives none', () => {
    const posted = [row({ summary: 'Comment posted: 1 minor.', createdAt: 2_000 }), row()]
    assert.equal(heldFrom(posted, 2, []).count, 0)
  })

  it('leaves out one approved after the Comment, and keeps one approved before it', () => {
    assert.equal(heldFrom([row()], 1, [approved(2_000)]).count, 0)
    assert.equal(heldFrom([row()], 1, [approved(500)]).count, 1)
    assert.equal(heldFrom([row()], 1, [approved(2_000, 2)]).count, 1, 'another pull request')
    // the newest of its approvals is the one that counts, in whatever order they come
    assert.equal(heldFrom([row()], 1, [approved(500), approved(2_000)]).count, 0)
  })

  it('counts a pull request under each of its reasons, and names at most three behind one', () => {
    const posted = [1, 2, 3, 4].map((number) => because('a; b.', { number }))
    const held = heldFrom(posted, 4, [])
    assert.equal(held.count, 4)
    assert.deepEqual(
      held.reasons.map((r) => [r.sentence, r.count, r.pulls]),
      [
        ['A', 4, ['acme/api#1', 'acme/api#2', 'acme/api#3']],
        ['B', 4, ['acme/api#1', 'acme/api#2', 'acme/api#3']],
      ],
    )
  })

  it('passes over a row that names no pull request', () => {
    const posted = [row({ repo: null }), row({ number: null })]
    assert.deepEqual(heldFrom(posted, 2, []), { count: 0, cut: false, reasonCount: 0, reasons: [] })
  })

  it('says it was cut when there are more Comments than were read', () => {
    assert.equal(heldFrom([row()], 2, []).cut, true)
  })
})
