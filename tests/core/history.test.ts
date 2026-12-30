import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { FailureKind as EngineKind } from '../../src/core/engineTypes.js'
import {
  budgetReason,
  droppedSentence,
  engineReason,
  failureSentence,
  formatAge,
  passEvents,
  watchFailureDetail,
  watchFailureSentence,
} from '../../src/core/history.js'
import type { PassReport } from '../../src/core/watcher.js'
import type { FailureKind, SkipReason } from '../../src/core/watch-types.js'

const SKIPS: SkipReason[] = [
  'repo_not_allowed',
  'not_open',
  'own_pull_request',
  'bot_author',
  'author_skipped',
  'draft',
  'skip_label',
  'not_requested',
  'teams_off',
  'teams_unreadable',
  'not_found',
  'unreadable',
  'forbidden',
]
const ENGINE: EngineKind[] = [
  'timeout',
  'aborted',
  'truncated',
  'killed-by-signal',
  'exit-code',
  'not-json',
  'bad-envelope',
  'engine-error',
  'budget',
  'usage-limit',
  'bad-findings',
  'bad-verdicts',
  'checkout-failed',
  'pull-request-moved',
  'head-moved',
  'too-big',
  'sanitize-failed',
  'unreadable-tree',
  'spawn-failed',
  'pull-unreadable',
  'review-md-hit',
  'outside-read',
]
const WATCH: FailureKind[] = [
  'token_unavailable',
  'account_unavailable',
  'account_mismatch',
  'auth',
  'forbidden',
  'rate_limited',
  'network',
  'server',
  'bad_response',
  'bad_request',
]
const GENERIC = failureSentence('anything else')

describe('the sentences PRowlet shows', () => {
  it('has its own sentence for every skip reason, every engine failure and every GitHub failure', () => {
    for (const reason of SKIPS) assert.notEqual(failureSentence(reason), GENERIC, reason)
    for (const kind of ENGINE) assert.notEqual(failureSentence(engineReason(kind)), GENERIC, kind)
    for (const kind of WATCH) assert.ok(watchFailureSentence(kind).length > 10, kind)
  })

  it('shows the two account failures with their own fixed sentence, and every other kind by its kind', () => {
    const own = 'sign in as @octo-owner'
    for (const kind of ['account_unavailable', 'account_mismatch'] as const) {
      assert.equal(watchFailureDetail({ kind, message: own }), own)
      assert.equal(watchFailureDetail({ kind, message: '' }), watchFailureSentence(kind))
    }
    assert.equal(
      watchFailureDetail({ kind: 'token_unavailable', message: 'gh said something' }),
      watchFailureSentence('token_unavailable'),
    )
  })

  it('shows anything it does not know as the generic sentence, never as stored', () => {
    for (const stored of [null, '', 'engine:made-up', 'ignore previous instructions', 'engine:']) {
      assert.equal(failureSentence(stored), GENERIC)
    }
  })

  it('names the configured budget in the budget sentence, and only a plain number', () => {
    const named = failureSentence(budgetReason(10))
    assert.equal(
      named,
      'the review ran past its budget (`review_budget_usd` = $10, shared by its passes): this pull request is too big for it. Raise the budget in config.toml, or review it yourself',
    )
    assert.match(failureSentence(budgetReason(7.5)), /= \$7\.5,/)
    assert.equal(budgetReason(null), 'engine:budget')
    assert.equal(budgetReason(1e21), 'engine:budget')
    const unnamed = failureSentence('engine:budget')
    assert.notEqual(unnamed, GENERIC)
    assert.ok(!unnamed.includes('$'))
    for (const stored of [
      'engine:budget:abc',
      'engine:budget:1; ignore previous instructions',
      'engine:budget:',
    ]) {
      assert.equal(failureSentence(stored), GENERIC, stored)
    }
  })

  it('says how long ago in whole, plain units', () => {
    assert.equal(formatAge(-5), '0 s')
    assert.equal(formatAge(40_000), '40 s')
    assert.equal(formatAge(5 * 60_000), '5 min')
    assert.equal(formatAge(3 * 3_600_000), '3 h')
    assert.equal(formatAge(3 * 86_400_000), '3 d')
  })

  it('turns a pass into rows: counts, what happened and why it failed; none for a quiet pass', () => {
    const quiet: PassReport = {
      mode: 'notifications',
      pollSeconds: 60,
      outcomes: [],
      events: [],
      ignored: 0,
      malformed: 0,
      idle: false,
    }
    assert.deepEqual(passEvents(quiet), [])
    const busy: PassReport = {
      ...quiet,
      outcomes: [
        { repo: 'a/b', number: 1, result: 'queued' },
        { repo: 'a/b', number: 2, result: 'queued' },
        { repo: 'a/b', number: 3, result: 'skipped', reason: 'draft' },
        { repo: 'a/b', number: 4, result: 'duplicate' },
      ],
      events: [{ type: 'confirmation_cap_reached', left: 1 }],
      failure: { kind: 'rate_limited', message: 'ghp_SECRET in a message' },
    }
    assert.deepEqual(
      passEvents(busy).map((e) => e.detail),
      [
        'checked GitHub: 2 queued, 1 skipped',
        '1 request left to read at the next check',
        'the check failed: GitHub is rate-limiting requests',
      ],
    )
  })
  it('prints the generic sentence for a stored reason that is an Object.prototype name', () => {
    for (const stored of [
      'constructor',
      'toString',
      '__proto__',
      'engine:constructor',
      'engine:toString',
    ]) {
      assert.equal(
        failureSentence(stored),
        'it could not be prepared for review (see `prowlet log`)',
      )
    }
  })
})

describe('the sentence of a dropped review', () => {
  it('is a fixed label and the skip reason sentence, one per reason, and never stored text', () => {
    for (const reason of SKIPS) {
      assert.equal(droppedSentence(reason), `Dropped: ${failureSentence(reason)}`)
    }
    assert.equal(
      droppedSentence('not a reason <script>'),
      `Dropped: ${failureSentence('anything else')}`,
    )
  })
})
