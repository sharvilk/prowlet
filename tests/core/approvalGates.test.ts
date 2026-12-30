// The approval gates, one row per gate and both ways: a gate that fails alone gives its own reason, the first
// failing gate in the fixed order wins, and nothing fails when every gate holds.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  NOT_APPROVED_SENTENCES,
  NOT_APPROVED_WHY,
  NOT_APPROVED_VOICE,
  NO_APPROVE_LABEL,
  approvalBlock,
  changeApprovalBlock,
  isOwnApprovalBody,
  localApprovalBlock,
  notApprovedSentence,
  onlyChecksRunning,
  publicNotApprovedSentence,
  publicStateLines,
} from '../../src/core/approvalGates.js'
import type { ApprovalGateFacts, NotApprovedWhy } from '../../src/core/approvalGates.js'
import { stateBlocks, stateNotes } from '../../src/core/prState.js'
import { UNNAMED_REVIEWER, othersRequestChanges } from '../../src/core/prStateReviews.js'
import type { StateNote } from '../../src/core/prState.js'
import { clearState } from '../approvalFixtures.js'
import { WRITTEN_UP_TO_BETA_25 } from '../../src/core/reviewLines.js'

const HEAD = 'a'.repeat(40)

const open = (over: Partial<ApprovalGateFacts> = {}): ApprovalGateFacts => ({
  codeSwitch: true,
  ownerSwitch: true,
  optedIn: true,
  posting: true,
  paused: false,
  skipped: false,
  ownRequestStands: false,
  botAuthor: false,
  labelBlocks: false,
  intentRan: true,
  unreadHolds: false,
  sensitiveKind: null,
  deletionsUnsearched: false,
  hiddenInCode: false,
  scanMatched: false,
  closed: false,
  reviewedBaseRef: 'main',
  reviewedHead: HEAD,
  currentHead: HEAD,
  state: clearState(HEAD),
  staleAcknowledged: false,
  holdForOthers: true,
  othersRequestChanges: false,
  ...over,
})

describe('the approval gates', () => {
  it('hold when every gate is open', () => {
    assert.equal(approvalBlock(open()), null)
  })

  const rows: [string, Partial<ApprovalGateFacts>, NotApprovedWhy][] = [
    ['the switch in code is off', { codeSwitch: false }, 'switch_off'],
    ['the owner turned approvals off', { ownerSwitch: false }, 'owner_switch_off'],
    [
      'the repository is not opted in (or its id does not match)',
      { optedIn: false },
      'not_opted_in',
    ],
    ['the repository leaves drafts', { posting: false }, 'not_posting'],
    ['PRowlet is paused', { paused: true }, 'paused'],
    ['a skip label or author', { skipped: true }, 'skipped'],
    ['a pull request a bot opened', { botAuthor: true }, 'bot_author'],
    ['the no-approve label', { labelBlocks: true }, 'label'],
    ['the intent lens did not run', { intentRan: false }, 'lens'],
    ['the full-read guard holds and files were not read in full', { unreadHolds: true }, 'unread'],
    ['a sensitive file is changed', { sensitiveKind: 'ci-workflow' }, 'sensitive_files'],
    [
      'a change that only deletes files and no pass searched for their uses',
      { deletionsUnsearched: true },
      'deletions_unsearched',
    ],
    ['hidden characters in added lines', { hiddenInCode: true }, 'hidden_in_code'],
    ['the pull request is closed', { closed: true }, 'closed'],
    [
      'the pull request targets another base now',
      { state: clearState(HEAD, { baseRef: 'release' }) },
      'base_moved',
    ],
    ['the head moved', { currentHead: 'b'.repeat(40) }, 'head_moved'],
    ['the state was read for another head', { state: clearState('b'.repeat(40)) }, 'head_moved'],
    ['the state could not be read', { state: null }, 'unreadable'],
    ['a merge conflict', { state: clearState(HEAD, { conflicts: 'conflicting' }) }, 'state'],
    [
      'a conflict still being computed',
      { state: clearState(HEAD, { conflicts: 'computing' }) },
      'state',
    ],
    [
      'an unreadable conflict answer',
      { state: clearState(HEAD, { conflicts: 'unknown' }) },
      'state',
    ],
    ['failing checks', { state: clearState(HEAD, { checks: 'failing' }) }, 'state'],
    ['pending checks', { state: clearState(HEAD, { checks: 'pending' }) }, 'state'],
    ['unreadable checks', { state: clearState(HEAD, { checks: 'unreadable' }) }, 'state'],
    ['unknown checks', { state: clearState(HEAD, { checks: 'unknown' }) }, 'state'],
    ['a merge gate', { state: clearState(HEAD, { mergeGates: true }) }, 'state'],
    [
      'behind a base that needs it up to date',
      { state: clearState(HEAD, { behind: true, requiresUpToDate: 'yes' }) },
      'state',
    ],
    [
      'behind with the requirement unknown',
      { state: clearState(HEAD, { behind: true, requiresUpToDate: 'unknown' }) },
      'state',
    ],
    [
      'behind unknown with the requirement unknown',
      { state: clearState(HEAD, { behind: 'unknown', requiresUpToDate: 'unknown' }) },
      'state',
    ],
    [
      'behind unknown on a base that needs it up to date',
      { state: clearState(HEAD, { behind: 'unknown', requiresUpToDate: 'yes' }) },
      'state',
    ],
    ['a draft pull request', { state: clearState(HEAD, { draft: true }) }, 'state'],
    ['a closed pull request', { state: clearState(HEAD, { state: 'closed' }) }, 'state'],
    [
      'a stale-approval rule that is off',
      { state: clearState(HEAD, { staleApprovalRule: 'off' }) },
      'stale_rule',
    ],
    [
      'a stale-approval rule that cannot be read',
      { state: clearState(HEAD, { staleApprovalRule: 'unreadable' }) },
      'stale_rule',
    ],
    [
      "another reviewer's standing request for changes",
      { othersRequestChanges: true },
      'others_changes_requested',
    ],
    ['reviews that could not be read', { othersRequestChanges: null }, 'unreadable'],
  ]
  for (const [name, change, why] of rows) {
    it(`${name}: ${why}`, () => {
      assert.equal(approvalBlock(open(change)), why)
    })
  }

  it('with hold_for_others off, another reviewer’s request and unreadable reviews hold nothing', () => {
    for (const othersRequestChanges of [true, null]) {
      assert.equal(approvalBlock(open({ holdForOthers: false, othersRequestChanges })), null)
    }
  })

  it('a request for changes is judged after the stale-approval rule and before the state', () => {
    const both = { state: clearState(HEAD, { checks: 'failing' }), othersRequestChanges: true }
    assert.equal(approvalBlock(open(both)), 'others_changes_requested')
    const stale = {
      state: clearState(HEAD, { staleApprovalRule: 'off' }),
      othersRequestChanges: true,
    }
    assert.equal(approvalBlock(open(stale)), 'stale_rule')
  })

  it('behind is only a note on a base that does not need an up-to-date branch', () => {
    for (const behind of [true, false, 'unknown'] as const) {
      const state = clearState(HEAD, { behind, requiresUpToDate: 'no' })
      assert.equal(approvalBlock(open({ state })), null, String(behind))
    }
    // the requirement unknown does not matter while the branch is known to be up to date
    const unknown = clearState(HEAD, { behind: false, requiresUpToDate: 'unknown' })
    assert.equal(approvalBlock(open({ state: unknown })), null)
  })

  it('checks that pass, or none are required, are fine', () => {
    for (const checks of ['passing', 'none_required'] as const) {
      assert.equal(approvalBlock(open({ state: clearState(HEAD, { checks }) })), null)
    }
  })

  it('the acknowledgement lets an off or unreadable stale-approval rule through, and nothing else', () => {
    for (const staleApprovalRule of ['off', 'unreadable'] as const) {
      const state = clearState(HEAD, { staleApprovalRule })
      assert.equal(approvalBlock(open({ state, staleAcknowledged: true })), null)
      const failing = clearState(HEAD, { staleApprovalRule, checks: 'failing' })
      assert.equal(approvalBlock(open({ state: failing, staleAcknowledged: true })), 'state')
    }
  })

  it('the first failing gate in the fixed order is the answer', () => {
    const every = open({
      codeSwitch: false,
      ownerSwitch: false,
      optedIn: false,
      posting: false,
      paused: true,
      skipped: true,
      botAuthor: true,
      labelBlocks: true,
      intentRan: false,
      unreadHolds: true,
      hiddenInCode: true,
      closed: true,
      currentHead: 'b'.repeat(40),
      state: null,
    })
    const order: [Partial<ApprovalGateFacts>, NotApprovedWhy][] = [
      [{ codeSwitch: true }, 'owner_switch_off'],
      [{ ownerSwitch: true }, 'not_opted_in'],
      [{ optedIn: true }, 'not_posting'],
      [{ posting: true }, 'paused'],
      [{ paused: false }, 'skipped'],
      [{ skipped: false }, 'bot_author'],
      [{ botAuthor: false }, 'label'],
      [{ labelBlocks: false }, 'lens'],
      [{ intentRan: true }, 'unread'],
      [{ unreadHolds: false }, 'hidden_in_code'],
      [{ hiddenInCode: false }, 'closed'],
      [{ closed: false }, 'head_moved'],
      [{ currentHead: HEAD }, 'unreadable'],
    ]
    let facts = every
    assert.equal(approvalBlock(facts), 'switch_off')
    for (const [fix, next] of order) {
      facts = { ...facts, ...fix }
      assert.equal(approvalBlock(facts), next)
    }
  })

  it('unread comes before state, so a partly read review with pending checks is never held for later', () => {
    const pending = clearState(HEAD, { checks: 'pending' })
    assert.equal(approvalBlock(open({ state: pending, unreadHolds: true })), 'unread')
    assert.equal(approvalBlock(open({ state: pending })), 'state')
  })

  it('the state comes last: a state block is only reported when everything else holds', () => {
    const blocked = clearState(HEAD, { checks: 'failing', staleApprovalRule: 'off' })
    assert.equal(approvalBlock(open({ state: blocked })), 'stale_rule')
    assert.equal(approvalBlock(open({ state: blocked, staleAcknowledged: true })), 'state')
  })
})

describe('what a posted Comment says in public', () => {
  const voiced = (voice: string): NotApprovedWhy[] =>
    NOT_APPROVED_WHY.filter((why) => NOT_APPROVED_VOICE[why] === voice)

  it('pins the clause for each voice and the reasons that carry it', () => {
    assert.deepEqual(voiced('settings'), [
      'switch_off',
      'owner_switch_off',
      'not_opted_in',
      'not_posting',
      'paused',
      'skipped',
      'stale_rule',
    ])
    for (const why of voiced('settings')) {
      assert.equal(
        publicNotApprovedSentence(why, []),
        "approval is held by the reviewer's settings",
      )
    }
    // The reasons of a large pull request have clauses of their own, so its author knows why.
    assert.equal(
      publicNotApprovedSentence('big_not_reached', []),
      "this pull request is too large to read whole within the reviewer's limits",
    )
    assert.equal(
      publicNotApprovedSentence('big_pass_failed', []),
      'one of the checks did not finish or could not be read whole',
    )
    for (const why of voiced('left_to_reviewer').filter(
      (one) => !one.startsWith('big_') || one === 'big_trace_off',
    )) {
      assert.equal(publicNotApprovedSentence(why, []), 'approving is left to the reviewer')
    }
    assert.ok(voiced('left_to_reviewer').includes('dropped'))
    assert.ok(voiced('left_to_reviewer').includes('lowered'))
    assert.equal(
      NOT_APPROVED_SENTENCES.lowered,
      'the verifier or the tie-break lowered a finding to a nit, which PRowlet leaves to you',
    )
    assert.equal(publicNotApprovedSentence('lowered', []), 'approving is left to the reviewer')
    assert.ok(voiced('left_to_reviewer').includes('unspecified'))
  })

  it('a neutral clause is never the exact sentence, never names the command, never says "you"', () => {
    for (const why of NOT_APPROVED_WHY) {
      if (NOT_APPROVED_VOICE[why] === 'author') continue
      const sentence = publicNotApprovedSentence(why, [])
      assert.notEqual(sentence, NOT_APPROVED_SENTENCES[why], why)
      assert.ok(!/prowlet approvals|\byou\b/i.test(sentence), why)
    }
  })

  it('an author-side reason keeps its exact sentence', () => {
    const exact = voiced('author')
    assert.ok(exact.length > 0)
    for (const why of exact)
      assert.equal(publicNotApprovedSentence(why, []), notApprovedSentence(why, []), why)
    const notes = stateNotes(clearState(HEAD, { checks: 'failing' }))
    assert.equal(publicNotApprovedSentence('state', notes), 'the checks have not passed')
  })

  it('internal reasons the author cannot act on are not author-side', () => {
    for (const why of ['lens', 'unreadable', 'not_logged', 'approval_failed'] as const) {
      assert.equal(NOT_APPROVED_VOICE[why], 'left_to_reviewer', why)
    }
  })
})

describe('the state clause of a posted Comment', () => {
  it('skips a blocking owner-side note and falls back to the generic state sentence', () => {
    const ownerOnly = [
      { text: 'x', blocks: true, ownerSide: true, ownLimit: false, because: 'owner words' },
    ]
    assert.equal(notApprovedSentence('state', ownerOnly), NOT_APPROVED_SENTENCES.state)
  })
})

describe('the reasons a short Comment gives', () => {
  it('every reason has a fixed sentence, and the one for the switch in code is the original wording', () => {
    for (const why of NOT_APPROVED_WHY) assert.ok(NOT_APPROVED_SENTENCES[why].length > 10, why)
    assert.equal(NOT_APPROVED_SENTENCES.switch_off, 'approving is not switched on in PRowlet')
    assert.ok(NOT_APPROVED_SENTENCES.label.includes(NO_APPROVE_LABEL))
  })

  it('names the real blocker from the state notes for a state block, and a generic clause without one', () => {
    const cases: [Partial<Parameters<typeof clearState>[1]>, string][] = [
      [{ conflicts: 'conflicting' }, 'the pull request has a merge conflict'],
      [{ checks: 'failing' }, 'the checks have not passed'],
      [{ checks: 'pending' }, 'the checks are still running'],
      [{ checks: 'not_reported' }, 'a required check has not reported'],
      [{ behind: true, requiresUpToDate: 'yes' }, 'the branch is behind its base'],
      [
        { mergeGates: true, checks: 'unknown' },
        'the base branch has merge rules PRowlet cannot check',
      ],
      [{ draft: true }, 'the pull request is a draft'],
    ]
    for (const [over, clause] of cases) {
      const notes = stateNotes(clearState(HEAD, over ?? {}))
      assert.equal(notApprovedSentence('state', notes), clause, JSON.stringify(over))
    }
    assert.equal(notApprovedSentence('state', []), NOT_APPROVED_SENTENCES.state)
    assert.equal(notApprovedSentence('label', []), NOT_APPROVED_SENTENCES.label)
  })

  it('the stale-approval notes block only when the repository has not accepted the rule', () => {
    const state = clearState(HEAD, { staleApprovalRule: 'off' })
    assert.equal(
      stateNotes(state).some((n) => n.blocks),
      false,
    )
    assert.equal(
      stateNotes(state, true).some((n) => n.blocks),
      false,
    )
    assert.equal(
      stateNotes(state, false).some((n) => n.blocks),
      true,
    )
  })
})

describe('the public wording of state notes, from hand-built notes', () => {
  const NEUTRAL = 'approving is left to the reviewer'
  const BULLET = 'Approving is left to the reviewer.'
  const hand = (text: string, because: string, over: Partial<StateNote> = {}): StateNote => ({
    text,
    because,
    blocks: true,
    ownerSide: false,
    ownLimit: false,
    ...over,
  })
  const about = hand('About the pull request.', 'the pull request has a problem')
  const limitA = hand('Limit A text.', 'limit a clause', { ownLimit: true })
  const limitB = hand('Limit B text.', 'limit b clause', { ownLimit: true })

  it('only limits: the neutral sentence, and a single bullet that is skipped when the sentence says it', () => {
    const notes = [limitA, limitB]
    const sentence = publicNotApprovedSentence('state', notes)
    assert.equal(sentence, NEUTRAL)
    assert.deepEqual(publicStateLines(notes, sentence), [])
  })

  it('a note about the pull request first, then a limit: the first clause, its text, the neutral bullet once', () => {
    const notes = [limitA, about, limitB]
    const sentence = publicNotApprovedSentence('state', notes)
    assert.equal(sentence, 'the pull request has a problem')
    assert.deepEqual(publicStateLines(notes, sentence), ['About the pull request.', BULLET])
  })

  it('the same note without ownLimit is shown exactly, so the flag alone decides', () => {
    const notes = [{ ...limitA, ownLimit: false }]
    const sentence = publicNotApprovedSentence('state', notes)
    assert.equal(sentence, 'limit a clause')
    assert.deepEqual(publicStateLines(notes, sentence), ['Limit A text.'])
  })

  it('a note that does not block or is on the owner side is never shown', () => {
    const notes = [
      { ...limitA, blocks: false },
      { ...about, ownerSide: true },
    ]
    assert.deepEqual(publicStateLines(notes, 'x'), [])
  })

  it('the owner sees the first clause and every limit after it, once each', () => {
    assert.equal(
      notApprovedSentence('state', [limitA, about, limitB]),
      'limit a clause; the pull request has a problem; limit b clause',
    )
    assert.equal(
      notApprovedSentence('state', [about, limitA, limitB]),
      'the pull request has a problem; limit a clause; limit b clause',
    )
  })

  it('a neutral headline for another reason adds no second neutral bullet', () => {
    for (const why of ['switch_off', 'paused', 'others_changes_requested', 'dropped'] as const) {
      const sentence = publicNotApprovedSentence(why, [limitA])
      assert.ok(!sentence.includes('limit a'), sentence)
      assert.deepEqual(publicStateLines([limitA], sentence), [], why)
    }
  })

  it('a headline that is about the pull request still gets the bullet', () => {
    assert.deepEqual(publicStateLines([limitA], NOT_APPROVED_SENTENCES.label), [BULLET])
  })
})

describe('a request for changes of PRowlet’s own standing', () => {
  const standing = (over: Partial<ApprovalGateFacts> = {}): ApprovalGateFacts =>
    open({ ownRequestStands: true, ...over })

  it('holds the approval with its own reason when every other gate holds', () => {
    assert.equal(approvalBlock(standing()), 'request_standing')
    assert.equal(approvalBlock(open()), null, 'and does not when none stands')
  })

  it('holds whatever hold_for_others says: it is PRowlet’s own and is never a setting', () => {
    assert.equal(approvalBlock(standing({ holdForOthers: false })), 'request_standing')
    assert.equal(
      approvalBlock(standing({ holdForOthers: true, othersRequestChanges: true })),
      'request_standing',
    )
  })

  it('sits after the stale-approval rule and before another reviewer’s request and the state', () => {
    assert.equal(
      approvalBlock(standing({ state: clearState(HEAD, { staleApprovalRule: 'off' }) })),
      'stale_rule',
    )
    assert.equal(
      approvalBlock(
        standing({
          state: clearState(HEAD, { staleApprovalRule: 'off' }),
          staleAcknowledged: true,
        }),
      ),
      'request_standing',
    )
    assert.equal(
      approvalBlock(
        standing({ othersRequestChanges: true, state: clearState(HEAD, { checks: 'failing' }) }),
      ),
      'request_standing',
    )
  })

  it('never hides an earlier gate: the switches, the label, a moved head and an unreadable state still come first', () => {
    const earlier: [Partial<ApprovalGateFacts>, NotApprovedWhy][] = [
      [{ codeSwitch: false }, 'switch_off'],
      [{ paused: true }, 'paused'],
      [{ skipped: true }, 'skipped'],
      [{ labelBlocks: true }, 'label'],
      [{ closed: true }, 'closed'],
      [{ currentHead: 'b'.repeat(40) }, 'head_moved'],
      [{ state: null }, 'unreadable'],
    ]
    for (const [over, why] of earlier) assert.equal(approvalBlock(standing(over)), why, why)
  })

  it('is worded for the owner and for the pull request’s author, who can act on it', () => {
    assert.match(NOT_APPROVED_SENTENCES.request_standing, /request for changes/)
    assert.equal(
      publicNotApprovedSentence('request_standing', []),
      NOT_APPROVED_SENTENCES.request_standing,
    )
  })
})

/** The approval gates as they were before the request ledger, kept here whole so a change to them shows. */
function approvalBlockBefore(f: ApprovalGateFacts): NotApprovedWhy | null {
  const local = localApprovalBlock(f)
  if (local !== null) return local
  if (f.skipped) return 'skipped'
  const change = changeApprovalBlock(f)
  if (change !== null) return change
  if (f.closed) return 'closed'
  if (f.state !== null && f.state.baseRef !== f.reviewedBaseRef) return 'base_moved'
  if (f.currentHead !== f.reviewedHead) return 'head_moved'
  if (f.state === null) return 'unreadable'
  if (f.state.headSha !== f.reviewedHead) return 'head_moved'
  if (f.state.staleApprovalRule !== 'on' && !f.staleAcknowledged) return 'stale_rule'
  if (f.holdForOthers) {
    if (f.othersRequestChanges === null) return 'unreadable'
    if (f.othersRequestChanges) return 'others_changes_requested'
  }
  if (stateBlocks(f.state).length > 0) return 'state'
  return null
}

/** The requests that held an approval before: any reviewer's but the author's and the viewer's, an unnamed one included. */
function othersRequestChangesBefore(
  requesters: readonly string[],
  excluded: { author: string | null; viewer: string | null },
): boolean {
  const skip = [excluded.author, excluded.viewer]
    .filter((l): l is string => l !== null && l !== '')
    .map((l) => l.toLowerCase())
  return requesters.some(
    (login) => login.startsWith(UNNAMED_REVIEWER) || !skip.includes(login.toLowerCase()),
  )
}

describe('an approval with no request of PRowlet’s own anywhere is decided exactly as before', () => {
  it('over a few thousand combinations of every gate', () => {
    let seed = 12345
    const next = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return (seed >>> 8) % n
    }
    const bool = (): boolean => next(2) === 0
    let compared = 0
    let blocked = 0
    for (let i = 0; i < 4000; i++) {
      const rule = (['on', 'off', 'unreadable'] as const)[next(3)] ?? 'on'
      const checks = (['passing', 'failing', 'pending'] as const)[next(3)] ?? 'passing'
      const rare = (): boolean => next(40) === 0
      const state =
        next(40) === 0
          ? null
          : clearState(rare() ? 'c'.repeat(40) : HEAD, {
              staleApprovalRule: next(3) === 0 ? rule : 'on',
              checks: next(6) === 0 ? checks : 'passing',
              baseRef: rare() ? 'other' : 'main',
              behind: rare(),
              conflicts: rare() ? 'conflicting' : 'clean',
            })
      const facts = open({
        codeSwitch: !rare(),
        ownerSwitch: !rare(),
        optedIn: !rare(),
        posting: !rare(),
        paused: rare(),
        skipped: rare(),
        botAuthor: rare(),
        labelBlocks: rare(),
        intentRan: !rare(),
        unreadHolds: rare(),
        sensitiveKind: rare() ? 'ci-workflow' : null,
        deletionsUnsearched: rare(),
        closed: rare(),
        currentHead: rare() ? 'd'.repeat(40) : HEAD,
        state,
        staleAcknowledged: bool(),
        holdForOthers: next(4) !== 0,
        othersRequestChanges: next(8) === 0 ? ([true, null][next(2)] ?? false) : false,
      })
      const before = approvalBlockBefore(facts)
      assert.equal(approvalBlock(facts), before, JSON.stringify(facts))
      assert.equal(approvalBlock({ ...facts, ownRequestStands: false }), before)
      compared++
      if (before !== null) blocked++
    }
    assert.equal(compared, 4000)
    assert.ok(blocked > 300 && blocked < 3000, `a spread of outcomes (${blocked} blocked)`)
  })

  it('and whose request holds is as before whenever none of the requests is the viewer’s own', () => {
    const pool = ['sam-author', 'quinn', 'review-bot[bot]', `${UNNAMED_REVIEWER}5`]
    const people = [
      { author: 'sam-author', viewer: 'riley-owner' },
      { author: 'Sam-Author', viewer: 'RILEY-owner' },
      { author: null, viewer: 'riley-owner' },
      { author: 'sam-author', viewer: null },
      { author: null, viewer: null },
    ]
    let cases = 0
    for (let mask = 0; mask < 2 ** pool.length; mask++) {
      const requesters = pool.filter((_, at) => (mask >> at) & 1)
      for (const who of people) {
        const asRead = requesters.map((login, at) => ({ login, reviewId: at + 1 }))
        for (const ownIds of [[], [1, 2, 3, 4], [99]]) {
          assert.equal(
            othersRequestChanges(asRead, { ...who, ownIds }),
            othersRequestChangesBefore(requesters, who),
            `${requesters.join(',')} ${JSON.stringify(who)} ${JSON.stringify(ownIds)}`,
          )
          cases++
        }
      }
    }
    assert.equal(cases, 16 * 5 * 3)
  })
})

describe('which review bodies are the approval of PRowlet itself', () => {
  const marker = '<!-- prowlet:reviewed-head=' + HEAD + ' -->'
  for (const headline of [
    WRITTEN_UP_TO_BETA_25.approved,
    WRITTEN_UP_TO_BETA_25.approvedWithComments,
  ]) {
    it(`recognises "${headline}", plain and for a review the owner asked for again`, () => {
      assert.equal(isOwnApprovalBody(`${headline}\n\nmore\n\n${marker}`), true)
      assert.equal(
        isOwnApprovalBody(
          `${WRITTEN_UP_TO_BETA_25.askedAgain}\n\n${headline}\n\nmore\n\n${marker}`,
        ),
        true,
      )
    })
  }

  for (const headline of [
    WRITTEN_UP_TO_BETA_25.approved,
    WRITTEN_UP_TO_BETA_25.approvedWithComments,
  ]) {
    it(`recognises "${headline}" after the line that says an earlier request was taken back`, () => {
      assert.equal(
        isOwnApprovalBody(`${WRITTEN_UP_TO_BETA_25.tookBack}\n\n${headline}\n\nmore\n\n${marker}`),
        true,
      )
    })
    it(`recognises "${headline}" after both first lines, in either order`, () => {
      assert.equal(
        isOwnApprovalBody(
          `${WRITTEN_UP_TO_BETA_25.tookBack}\n\n${WRITTEN_UP_TO_BETA_25.askedAgain}\n\n${headline}\n\n${marker}`,
        ),
        true,
      )
      assert.equal(
        isOwnApprovalBody(
          `${WRITTEN_UP_TO_BETA_25.askedAgain}\n\n${WRITTEN_UP_TO_BETA_25.tookBack}\n\n${headline}\n\n${marker}`,
        ),
        true,
      )
    })
  }

  it('does not recognise a taken-back line over a review the owner wrote by hand', () => {
    for (const body of [
      `${WRITTEN_UP_TO_BETA_25.tookBack}\n\nLooks good to me.`,
      `${WRITTEN_UP_TO_BETA_25.tookBack}\n\n${WRITTEN_UP_TO_BETA_25.tookBack}\n\n${WRITTEN_UP_TO_BETA_25.approved}`,
      `${WRITTEN_UP_TO_BETA_25.tookBack}${WRITTEN_UP_TO_BETA_25.approved}`,
      `Thanks.\n\n${WRITTEN_UP_TO_BETA_25.tookBack}\n\n${WRITTEN_UP_TO_BETA_25.approved}`,
    ]) {
      assert.equal(isOwnApprovalBody(body), false, JSON.stringify(body))
    }
  })

  it('does not recognise a review the owner wrote by hand', () => {
    for (const body of [
      '',
      'Looks good to me.',
      'Approved. Ship it.',
      `${WRITTEN_UP_TO_BETA_25.askedAgain}\n\nLooks good to me.`,
      `${WRITTEN_UP_TO_BETA_25.askedAgain}${WRITTEN_UP_TO_BETA_25.approved}`,
      `${WRITTEN_UP_TO_BETA_25.askedAgain}\n\nReviewed again at your request.\n\n${WRITTEN_UP_TO_BETA_25.approved}`,
      `Thanks. ${WRITTEN_UP_TO_BETA_25.approved}`,
    ]) {
      assert.equal(isOwnApprovalBody(body), false, JSON.stringify(body))
    }
  })
})

describe('onlyChecksRunning', () => {
  const notesOf = (over: Parameters<typeof clearState>[1]): ReturnType<typeof stateNotes> =>
    stateNotes(clearState(HEAD, over))

  it('is true when running checks are the one note that blocks', () => {
    assert.equal(onlyChecksRunning(notesOf({ checks: 'pending' })), true)
  })

  it('is false beside any other blocking note, although the sentence names only the first', () => {
    const state = {
      checks: 'pending' as const,
      behind: true as const,
      requiresUpToDate: 'yes' as const,
    }
    const notes = notesOf(state)
    assert.equal(notApprovedSentence('state', notes), 'the checks are still running')
    assert.equal(onlyChecksRunning(notes), false)
    assert.equal(onlyChecksRunning(notesOf({ checks: 'pending', conflicts: 'conflicting' })), false)
    assert.equal(onlyChecksRunning(notesOf({ checks: 'pending', draft: true })), false)
  })

  it('is false for checks that failed or nothing that blocks', () => {
    assert.equal(onlyChecksRunning(notesOf({ checks: 'failing' })), false)
    assert.equal(onlyChecksRunning(notesOf({})), false)
  })
})
