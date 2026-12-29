// Writing an approval: the publisher's approval branch with a recording writer and no network. One approval
// request after the last look and the record; a held-back approval goes out as the Comment the policy would have
// chosen; a lost answer is looked for; and the approval call is read from the writer only for an approval.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { markerFor } from '../../src/core/marker.js'
import { postHeldApproval } from '../../src/core/approvalHolds.js'
import { SENTENCES, asCleanedFinding, publish } from '../../src/core/publisher.js'
import type { ApproveInput, LivePull } from '../../src/core/publisher.js'
import { notApprovedSentence, publicNotApprovedSentence } from '../../src/core/approvalGates.js'
import { APPROVED_TITLE, titleLine } from '../../src/core/reviewText.js'
import type { NotApprovedWhy } from '../../src/core/approvalGates.js'
import type { StateNote } from '../../src/core/prState.js'
import { finding } from '../findingFixtures.js'
import { fakeWriter } from '../fakeWriter.js'

/** An outcome without the review body the publisher also returns; the body has its own tests. */
const noBody = (outcome: object): object =>
  Object.fromEntries(Object.entries(outcome).filter(([key]) => key !== 'body'))

const HEAD = '0123456789abcdef0123456789abcdef01234567'
const OWNER = 'owl-owner'
const REPO = 'octo/hello-world'
const MARKER = markerFor(HEAD) ?? ''

const OPEN: LivePull = {
  repo: REPO,
  number: 12,
  state: 'open',
  merged: false,
  draft: false,
  headSha: HEAD,
  labels: [],
  author: { login: 'riley', isBot: false },
  requestedUsers: [OWNER],
  requestedTeamIds: [],
  repositoryId: '5001',
}

const nit = () => {
  const made = asCleanedFinding(finding('n', { severity: 'nit', line: 20 }))
  assert.ok(made !== null)
  return made
}

type Fake = ReturnType<typeof fakeWriter>

function approval(
  over: Partial<ApproveInput> = {},
  w: Fake = fakeWriter(),
  order: string[] = [],
  live: LivePull = OPEN,
) {
  const input: ApproveInput = {
    reviewedHead: HEAD,
    job: { repo: REPO, number: 12, head: HEAD },
    findings: { blocking: [], questions: [], dropped: [], nits: [nit()] },
    lensesRan: ['correctness', 'intent'],
    footerStyle: 'names' as const,
    changedFiles: 3,
    notOpened: [],
    deleted: [],
    binary: [],
    stateNotes: [] as StateNote[],
    ownerLogin: OWNER,
    viewerLogin: OWNER,
    readPull: () => {
      order.push('read')
      return Promise.resolve(live)
    },
    decision: { kind: 'approve', reason: 'clean_pass_opted_in' },
    writer: w.writer,
    beforeApprove: () => {
      order.push('look')
      return Promise.resolve(null)
    },
    logApproval: () => {
      order.push('log')
      return Promise.resolve('logged')
    },
    beforeSubmit: () => {
      order.push('commentLook')
      return Promise.resolve(null)
    },
    lookUpPosted: () => Promise.resolve(null),
    ...over,
  }
  return { input, w, order }
}

describe('an approval', () => {
  it('is read, looked at, read again, recorded and then posted, in that order, as one request', async () => {
    const { input, w, order } = approval()
    w.approveWith((i) => {
      order.push('post')
      assert.equal(i.commitId, HEAD)
      return { ok: true, reviewId: 4242 }
    })
    const r = await publish(input)
    assert.deepEqual(order, ['read', 'look', 'read', 'log', 'post'])
    assert.equal(r.kind, 'approved')
    assert.equal(r.sentence, SENTENCES.approved)
    assert.deepEqual([w.created(), w.commented(), w.dismissed()], [[], [], []])
    const body = w.approved()[0]?.body ?? ''
    assert.ok(body.startsWith(`${titleLine(APPROVED_TITLE)}\n\nLooks good. `), body)
    assert.ok(body.includes(`Posted by PRowlet for @${OWNER} · ${HEAD}`))
    assert.ok(body.trimEnd().endsWith(MARKER), 'the marker is last')
    assert.equal(
      w.approved()[0]?.comments.length,
      0,
      'the nit is in the closed section, not inline',
    )
    assert.ok(body.includes('<summary>1 nit</summary>'), body)
  })

  it('is not tried for a pull request that moved, closed, is a draft or is the owner’s own: the look is never asked', async () => {
    for (const live of [
      { ...OPEN, headSha: 'f'.repeat(40) },
      { ...OPEN, state: 'closed' as const },
      { ...OPEN, draft: true },
      { ...OPEN, author: { login: 'Owl-Owner', isBot: false } },
    ]) {
      const { input, w, order } = approval({}, fakeWriter(), [], live)
      const r = await publish(input)
      assert.notEqual(r.kind, 'approved')
      assert.deepEqual(order, ['read'])
      assert.deepEqual(w.calls, [])
    }
  })

  it('is held back by the look: the review goes out as a Comment that says why, and no record is written', async () => {
    const holds: NotApprovedWhy[] = ['owner_switch_off', 'label', 'paused', 'state', 'unreadable']
    for (const why of holds) {
      const { input, w, order } = approval({ beforeApprove: () => Promise.resolve({ why }) })
      const r = await publish(input)
      assert.deepEqual(noBody(r), {
        kind: 'posted',
        reviewId: 4242,
        inline: 0,
        inBody: 1,
        sentence: SENTENCES.posted,
        notApproved: why,
        notApprovedSentence: notApprovedSentence(why, []),
      })
      assert.deepEqual(order, ['read', 'read', 'commentLook'], why)
      assert.deepEqual(w.approved(), [])
      const said = w.commented()[0]?.body ?? ''
      assert.ok(said.includes(`Not approved: ${publicNotApprovedSentence(why, [])}.`), said)
      assert.ok(!said.includes(APPROVED_TITLE), said)
    }
  })

  it('uses the state notes the look read, so the Comment names the blocker as it is now', async () => {
    const notes: StateNote[] = [
      {
        text: 'Not approvable until the checks pass.',
        blocks: true,
        ownerSide: false,
        ownLimit: false,
        because: 'the checks have not passed',
      },
    ]
    const { input, w } = approval({
      beforeApprove: () => Promise.resolve({ why: 'state', notes }),
    })
    await publish(input)
    const body = w.commented()[0]?.body ?? ''
    assert.ok(body.includes('Not approved: the checks have not passed.'), body)
  })

  it('is a private draft when the Comment’s own look says no too', async () => {
    const { input, w } = approval({
      beforeApprove: () => Promise.resolve({ why: 'paused' }),
      beforeSubmit: () => Promise.resolve('paused'),
    })
    const r = await publish(input)
    assert.equal(r.kind, 'kept_as_draft')
    assert.deepEqual([w.approved(), w.commented()], [[], []])
    assert.equal(w.created().length, 1)
  })

  it('a look that throws holds the approval back as unreadable', async () => {
    const { input, w } = approval({
      beforeApprove: () => Promise.reject(new Error('boom')),
    })
    const r = await publish(input)
    assert.equal(r.kind, 'posted')
    assert.deepEqual(w.approved(), [])
  })

  it('a record that cannot be written holds it back, as does one an earlier attempt wrote', async () => {
    const { input, w } = approval({ logApproval: () => Promise.reject(new Error('disk')) })
    const r = await publish(input)
    assert.equal(r.kind, 'posted')
    assert.equal(r.kind === 'posted' ? r.notApproved : '', 'not_logged')
    assert.deepEqual(w.approved(), [])

    const again = approval({ logApproval: () => Promise.resolve('already') })
    const second = await publish(again.input)
    assert.deepEqual(second, {
      kind: 'approval_unconfirmed',
      sentence: SENTENCES.approval_unconfirmed,
    })
    assert.deepEqual(again.w.calls, [], 'nothing at all is written for a head that has a record')
  })

  it('a lost answer is looked for among the approvals; found, it is the approval, not found it may be on the pull request', async () => {
    const asked: boolean[] = []
    const lost = approval({
      lookUpPosted: (approved) => {
        asked.push(approved)
        return Promise.resolve(77)
      },
    })
    lost.w.approveWith(() => ({ ok: false, kind: 'network', message: 'x' }))
    const found = await publish(lost.input)
    assert.deepEqual(noBody(found), {
      kind: 'approved',
      reviewId: 77,
      inline: null,
      inBody: null,
      sentence: SENTENCES.approved,
    })
    assert.deepEqual(asked, [true])

    // not found: the review is kept as a private draft (the record exists, so no second approval), and it may be posted
    const gone = approval()
    gone.w.approveWith(() => ({ ok: false, kind: 'server', message: 'x' }))
    const unknown = await publish(gone.input)
    assert.equal(unknown.kind, 'approval_failed')
    assert.equal(unknown.kind === 'approval_failed' ? unknown.maybePosted : null, true)
    assert.equal(gone.w.approved().length, 1, 'one approval attempt only')
    assert.equal(gone.w.created().length, 1, 'the review is kept as a draft')
    assert.ok(
      (gone.w.created()[0]?.body ?? '').includes('Not approved: the approval could not be posted.'),
    )
    assert.ok((gone.w.created()[0]?.body ?? '').includes('Drafted with PRowlet'))

    // a refusal that surely made no review: the same draft, not maybe posted
    const refused = approval()
    refused.w.approveWith(() => ({ ok: false, kind: 'forbidden', message: 'x' }))
    const no = await publish(refused.input)
    assert.equal(no.kind, 'approval_failed')
    assert.equal(no.kind === 'approval_failed' ? no.maybePosted : null, false)
    assert.equal(refused.w.created().length, 1)

    // and when even the draft cannot be written, the failure is reported as a failed write
    const worse = approval()
    worse.w.approveWith(() => ({ ok: false, kind: 'network', message: 'x' }))
    worse.w.createWith(() => ({ ok: false, kind: 'server', message: 'x' }))
    const none = await publish(worse.input)
    assert.equal(none.kind, 'write_failed')
    assert.equal(none.kind === 'write_failed' ? none.maybePosted : null, true)
    assert.equal(none.kind === 'write_failed' ? none.approving : null, true)
  })

  it('a head that is not the reviewed one is refused before the look', async () => {
    const { input, w, order } = approval({ job: { repo: REPO, number: 12, head: 'e'.repeat(40) } })
    const r = await publish(input)
    assert.equal(r.kind, 're_review_needed')
    assert.deepEqual(order, ['read'])
    assert.deepEqual(w.calls, [])
  })

  it('refuses a reason it does not know, and an approval missing a piece writes nothing', async () => {
    const odd = approval({
      decision: { kind: 'approve', reason: 'clean_pass_opted_in', notApproved: 'because' } as never,
    })
    assert.equal((await publish(odd.input)).kind, 'bad_input')
    const pieces = ['beforeApprove', 'logApproval', 'beforeSubmit', 'lookUpPosted'] as const
    for (const missing of pieces) {
      const { input, w } = approval({ [missing]: undefined } as never)
      const r = await publish(input)
      assert.equal(r.kind, 'bad_input', missing)
      assert.deepEqual(w.calls, [], missing)
    }
    const noCall = approval()
    const bare = {
      ...noCall.input,
      writer: { createPendingReview: noCall.w.writer.createPendingReview },
    }
    const r = await publish(bare as never)
    assert.equal(r.kind, 'bad_input')
  })

  it('the approval call is read from the writer for an approval and for nothing else', async () => {
    for (const decision of [
      { kind: 'draft', reason: 'gate_revise' },
      { kind: 'comment', reason: 'findings' },
      { kind: 'comment', reason: 'no_blocking' },
      { kind: 'silent', reason: 'clean_pass_not_approved', noFindingsDue: true },
    ] as const) {
      const { input, w } = approval({ decision: decision as never })
      await publish(input)
      assert.ok(!w.reads.includes('createApprovalReview'), decision.kind)
    }
    const { input, w } = approval()
    await publish(input)
    assert.ok(w.reads.includes('createApprovalReview'))
    assert.ok(!w.reads.includes('deletePendingReview') && !w.reads.includes('dismissReview'))
  })
})

describe('a held approval, once the state allows it', () => {
  const held = (w: Fake) => ({
    repo: REPO,
    number: 12,
    head: HEAD,
    ownerLogin: OWNER,
    writer: w.writer,
  })

  it('is one approval pinned to the reviewed commit with no inline comments and the head’s marker last', async () => {
    const w = fakeWriter()
    const r = await postHeldApproval(held(w))
    assert.deepEqual(noBody(r), { ok: true, reviewId: 4242 })
    assert.equal(w.approved().length, 1)
    const sent = w.approved()[0]
    assert.deepEqual(
      [sent?.repo, sent?.number, sent?.commitId, sent?.comments],
      [REPO, 12, HEAD, []],
    )
    assert.ok(sent?.body.startsWith(`${titleLine(APPROVED_TITLE)}\n\n`), sent?.body)
    assert.ok(sent?.body.trimEnd().endsWith(MARKER))
    assert.ok(sent?.body.includes('What held the approval back has cleared.'), sent?.body)
    assert.ok(!(sent?.body ?? '').includes('<!--') || (sent?.body ?? '').split('<!--').length === 2)
  })

  it('refuses a head that is not a full lower-case commit and a login that is not one, before writing', async () => {
    const w = fakeWriter()
    for (const bad of [
      { head: 'abc' },
      { head: HEAD.toUpperCase() },
      { ownerLogin: 'not a login' },
      { ownerLogin: '' },
    ]) {
      assert.deepEqual(await postHeldApproval({ ...held(w), ...bad }), {
        ok: false,
        kind: 'bad_input',
      })
    }
    assert.deepEqual(w.calls, [])
  })

  it('hands back the writer’s failure kind, and a throw is internal', async () => {
    const w = fakeWriter()
    w.approveWith(() => ({ ok: false, kind: 'rate_limited', message: 'x' }))
    assert.deepEqual(await postHeldApproval(held(w)), { ok: false, kind: 'rate_limited' })
    const thrown = {
      ...held(w),
      writer: {
        createApprovalReview: () => {
          throw new Error('boom')
        },
      },
    }
    assert.deepEqual(await postHeldApproval(thrown), { ok: false, kind: 'internal' })
  })
})
