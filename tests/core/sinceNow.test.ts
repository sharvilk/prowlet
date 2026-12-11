// "Now" on the Changes asked and Approved lists: each word from the stored state it comes from, the order the rules
// are tried in, and the tiles counted from the words.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { sinceOf, tilesOf } from '../../src/core/sinceNow.js'
import type { SinceRow, SinceWord } from '../../src/core/sinceNow.js'
import type { PullSince, PullSinceJob } from '../../src/core/watch-ports.js'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const READ = Date.parse('2026-12-01T10:00:00Z')

const job = (over: Partial<PullSinceJob>): PullSinceJob => ({
  id: 1,
  headSha: A,
  rereview: false,
  dry: false,
  state: 'done',
  outcome: null,
  approvalSettled: false,
  ...over,
})

const facts = (
  seen: Partial<NonNullable<PullSince['seen']>> | null,
  ...jobs: PullSinceJob[]
): PullSince => ({
  seen: seen === null ? null : { head: A, lastReadAt: READ, state: 'open', stateAt: READ, ...seen },
  jobs: [...jobs].sort((x, y) => y.id - x.id),
})

const posted: SinceRow = { kind: 'posted', jobId: 1, headSha: A }
const approved: SinceRow = { kind: 'approved', jobId: 1, headSha: A }
const word = (row: SinceRow, f: PullSince): SinceWord | null => sinceOf(row, f)?.word ?? null

describe('what happened since PRowlet spoke', () => {
  it('says nothing for a pull request the pass has never read', () => {
    assert.equal(sinceOf(posted, facts(null, job({ outcome: 'posted' }))), null)
  })

  it('says "no change" when the pass read it and the head is the one PRowlet spoke on', () => {
    assert.equal(word(posted, facts({}, job({ outcome: 'posted' }))), 'no change')
    assert.equal(word(approved, facts({}, job({ outcome: 'approved' }))), 'no change')
  })

  it('says "no change" for a head that differs only in case', () => {
    assert.equal(
      word(posted, facts({ head: A.toUpperCase() }, job({ outcome: 'posted' }))),
      'no change',
    )
  })

  it('says "new commits since" when the head the pass last saw is another one', () => {
    assert.equal(word(posted, facts({ head: B }, job({ outcome: 'posted' }))), 'new commits since')
  })

  it('does not call the empty head of a pull request never read a new commit', () => {
    assert.equal(
      word(posted, facts({ head: '', state: null, stateAt: null }, job({ outcome: 'posted' }))),
      null,
    )
  })

  it('says nothing for a pull request whose only row came from a failed read, and never counts it as standing', () => {
    const failedOnly = facts({ head: '', state: null, stateAt: null }, job({ outcome: 'approved' }))
    assert.equal(sinceOf(approved, failedOnly), null)
    assert.equal(tilesOf([{ since: sinceOf(approved, failedOnly) }]).standing, 0)
  })

  it('never says "no change" for a row from before the state was kept, whatever the head', () => {
    const old = facts({ state: null, stateAt: null }, job({ outcome: 'approved' }))
    assert.equal(sinceOf(approved, old), null)
    assert.equal(tilesOf([{ since: sinceOf(approved, old) }]).standing, 0)
  })

  it('still shows what the jobs alone prove when no state is stored, with no read time', () => {
    const noState = { state: null, stateAt: null } as const
    const follow = job({ id: 2, headSha: B, rereview: true, state: 'queued' })
    assert.deepEqual(sinceOf(posted, facts(noState, job({ outcome: 'posted' }), follow)), {
      word: 'follow-up queued',
      asOf: null,
    })
    const own = job({ outcome: 'approved', approvalSettled: true })
    assert.deepEqual(sinceOf(approved, facts(noState, own)), {
      word: 'approval withdrawn',
      asOf: null,
    })
    assert.equal(
      word(posted, facts({ ...noState, head: B }, job({ outcome: 'posted' }))),
      'new commits since',
    )
    assert.equal(
      sinceOf(posted, facts(null, job({ outcome: 'posted' }), follow))?.word,
      'follow-up queued',
    )
  })

  it('ignores a follow-up that failed, is in the backlog or was a dry run, and falls through to the next rule', () => {
    const base = job({ outcome: 'posted' })
    for (const over of [
      { state: 'failed' },
      { state: 'backlog' },
      { state: 'done', dry: true },
      { state: 'queued', dry: true },
    ] as const) {
      const follow = job({ id: 2, headSha: B, rereview: true, ...over })
      assert.equal(
        word(posted, facts({ head: B }, base, follow)),
        'new commits since',
        JSON.stringify(over),
      )
      assert.equal(
        word(posted, facts({ head: A }, base, follow)),
        'no change',
        JSON.stringify(over),
      )
    }
    const failed = job({ id: 3, headSha: B, rereview: true, state: 'failed' })
    const reviewed = job({ id: 2, headSha: B, rereview: true, state: 'done', outcome: 'posted' })
    assert.equal(word(posted, facts({ head: B }, base, reviewed, failed)), 'follow-up reviewed')
  })

  it('says "merged" and "closed" from the state the pass read, over everything else', () => {
    const follow = job({ id: 2, headSha: B, rereview: true, outcome: 'approved' })
    assert.equal(
      word(approved, facts({ state: 'merged', head: B }, job({ outcome: 'approved' }), follow)),
      'merged',
    )
    assert.equal(
      word(posted, facts({ state: 'closed', head: B }, job({ outcome: 'posted' }))),
      'closed',
    )
  })

  it('says "follow-up queued" while a follow-up of a newer head is queued or running', () => {
    for (const state of ['queued', 'reviewing'] as const) {
      const follow = job({ id: 2, headSha: B, rereview: true, state })
      assert.equal(
        word(posted, facts({ head: B }, job({ outcome: 'posted' }), follow)),
        'follow-up queued',
      )
    }
  })

  it('says "follow-up reviewed" once the follow-up finished without approving', () => {
    const follow = job({ id: 2, headSha: B, rereview: true, state: 'done', outcome: 'posted' })
    assert.equal(
      word(posted, facts({ head: B }, job({ outcome: 'posted' }), follow)),
      'follow-up reviewed',
    )
  })

  it('says "approved after the fix" when the follow-up ended in an approval that stands', () => {
    const follow = job({ id: 2, headSha: B, rereview: true, outcome: 'approved' })
    assert.equal(
      word(posted, facts({ head: B }, job({ outcome: 'posted' }), follow)),
      'approved after the fix',
    )
    assert.equal(
      word(approved, facts({ head: B }, job({ outcome: 'approved' }), follow)),
      'approved after the fix',
    )
  })

  it('says "approval withdrawn" when the row\'s approval was dismissed, or the follow-up\'s was', () => {
    const own = job({ outcome: 'approved', approvalSettled: true })
    assert.equal(word(approved, facts({ head: B }, own)), 'approval withdrawn')
    const follow = job({
      id: 2,
      headSha: B,
      rereview: true,
      outcome: 'approved',
      approvalSettled: true,
    })
    assert.equal(
      word(approved, facts({ head: B }, job({ outcome: 'approved' }), follow)),
      'approval withdrawn',
    )
  })

  it('a withdrawn approval does not hide the follow-up that came after it', () => {
    const own = job({ outcome: 'approved', approvalSettled: true })
    const queued = job({ id: 2, headSha: B, rereview: true, state: 'queued' })
    assert.equal(word(approved, facts({ head: B }, own, queued)), 'approval withdrawn')
    const second = job({ id: 3, headSha: B, rereview: true, outcome: 'approved' })
    assert.equal(word(approved, facts({ head: B }, own, queued, second)), 'approved after the fix')
  })

  it('ignores jobs that are not follow-ups of this row: older ones, the same head, replaced or dropped ones', () => {
    const base = job({ id: 5, outcome: 'posted' })
    const row: SinceRow = { kind: 'posted', jobId: 5, headSha: A }
    const older = job({ id: 3, headSha: B, rereview: true, outcome: 'approved' })
    const sameHead = job({ id: 6, headSha: A, rereview: true, outcome: 'approved' })
    const replaced = job({ id: 7, headSha: B, rereview: true, state: 'superseded' })
    const dropped = job({ id: 8, headSha: B, rereview: true, state: 'dropped' })
    const plain = job({ id: 9, headSha: B, rereview: false, outcome: 'approved' })
    assert.equal(word(row, facts({}, base, older, sameHead, replaced, dropped, plain)), 'no change')
  })

  it('carries the time of the read the word rests on', () => {
    const since = sinceOf(posted, facts({ stateAt: READ - 5000 }, job({ outcome: 'posted' })))
    assert.equal(since?.asOf, new Date(READ - 5000).toISOString())
    const unstated = sinceOf(
      posted,
      facts({ state: null, stateAt: null }, job({ outcome: 'posted' })),
    )
    assert.equal(unstated, null, 'a failed attempt time is never the time of a read')
  })

  it('takes the oldest read behind the standing count, and none when no standing row has one', () => {
    const at = (word: SinceWord, asOf: string | null) => ({ since: { word, asOf } })
    assert.equal(
      tilesOf([
        at('no change', '2026-12-01T10:00:00.000Z'),
        at('no change', '2026-11-30T09:00:00.000Z'),
        at('approved after the fix', null),
        at('merged', '2026-11-01T00:00:00.000Z'),
      ]).standingAsOf,
      '2026-11-30T09:00:00.000Z',
    )
    assert.equal(tilesOf([at('approved after the fix', null)]).standingAsOf, null)
  })

  it('counts the Approved tiles from the words, and leaves unread rows out', () => {
    const since = (
      w: SinceWord | null,
    ): { since: { word: SinceWord; asOf: string | null } | null } => ({
      since: w === null ? null : { word: w, asOf: '2026-12-01T10:00:00.000Z' },
    })
    assert.deepEqual(
      tilesOf([
        since('no change'),
        since('approved after the fix'),
        since('merged'),
        since('merged'),
        since('approval withdrawn'),
        since('closed'),
        since('new commits since'),
        since('follow-up queued'),
        since(null),
      ]),
      { standing: 2, merged: 2, withdrawn: 1, standingAsOf: '2026-12-01T10:00:00.000Z' },
    )
  })
})
