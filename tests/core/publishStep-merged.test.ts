// The publish step for a pull request merged while it was read: the Comment is posted and the owner told so; no
// draft, no approval hold and no request row is left. Through the real entry point, a scripted GitHub and a
// recording writer.

import { titleLine } from '../../src/core/reviewText.js'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { NO_SIGNALS } from '../../src/core/findings.js'
import { shortReason } from '../../src/core/menubar-model.js'
import { publishStep } from '../../src/core/publishStep.js'
import { markerFor } from '../../src/core/marker.js'
import { CLEAR_STATE, HEAD, blocker, build, major, nit, outcomeOf } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'
import { OWNER, sha } from '../fixtures/github.js'

const MERGED: Setup['after'] = { state: 'closed', merged: true }
const LATER: Setup['after'] = { state: 'closed', merged: true, head: sha(0xc1) }
const POSTED = 'Merged while PRowlet was reading it: a Comment review was posted.'

const withFindings = () => outcomeOf({ kept: [major(), nit()] })

/** The last look and every read after the decision see the pull request merged. */
const mergedAfter = (over: Setup = {}, how: Setup['after'] = MERGED) =>
  build({ outcome: withFindings(), after: how, ...over })

const writes = (t: ReturnType<typeof build>) => t.w.calls.map((c) => c.method)

describe('a pull request merged while it was read, where the repository posts', () => {
  for (const [what, how] of [
    ['at the commit read', MERGED],
    ['with a later commit', LATER],
  ] as const) {
    it(`posts a Comment and tells the owner, merged ${what}`, async () => {
      const t = mergedAfter({ publish: 'post' }, how)
      const step = await publishStep(t.input)
      assert.deepEqual(writes(t), ['createCommentReview'])
      assert.equal(step.moved, undefined, 'it is not sent back to the queue')
      assert.equal(step.notification?.kind, 'posted')
      assert.equal(step.notification?.summary, POSTED)
      assert.equal(step.notification?.counts?.major, 1)
      assert.equal(step.outcome?.kind, 'posted')
      assert.equal(
        step.note,
        'the pull request was merged meanwhile; posted a Comment review as review 4242',
      )
    })
  }

  it('leaves no approval hold, and writes no approval or request record', async () => {
    const approval = build({
      publish: 'post',
      approve: true,
      after: MERGED,
      prState: CLEAR_STATE,
    })
    const step = await publishStep(approval.input)
    assert.deepEqual(writes(approval), ['createCommentReview'])
    assert.equal(step.outcome?.kind, 'posted')
    assert.equal(step.outcome?.holdsApproval, undefined)

    // checks still running would leave a hold on an open pull request
    const held = build({
      publish: 'post',
      approve: true,
      after: MERGED,
      prState: { ...CLEAR_STATE, checks: 'pending' },
    })
    assert.equal((await publishStep(held.input)).outcome?.holdsApproval, undefined)

    const asked = build({
      publish: 'post',
      requestChanges: true,
      after: MERGED,
      outcome: outcomeOf({ kept: [blocker()] }),
    })
    const made = await publishStep(asked.input)
    assert.deepEqual(writes(asked), ['createCommentReview'])
    assert.equal(made.outcome?.kind, 'posted')
    assert.deepEqual(asked.requestLogs, [])
  })

  it('makes no draft when the last look says no, and says how many findings there are', async () => {
    const t = mergedAfter({ publish: 'post', pausedLater: true })
    const step = await publishStep(t.input)
    assert.deepEqual(writes(t), [])
    assert.equal(step.notification?.kind, 'needs_you')
    assert.equal(
      step.notification?.summary,
      'Merged while PRowlet was reading it, so no draft was made. The review found 1 major finding and 1 nit; `prowlet findings` shows those above a nit.',
    )
    assert.equal(step.reviewId, null)
    assert.equal(step.outcome?.holdsApproval, undefined)
  })
})

describe('a pull request merged while it was read, where the repository keeps drafts', () => {
  it('makes no draft and tells the owner', async () => {
    const t = mergedAfter()
    const step = await publishStep(t.input)
    assert.deepEqual(writes(t), [])
    assert.match(
      step.notification?.summary ?? '',
      /^Merged while PRowlet was reading it, so no draft was made\./,
    )
    assert.equal(
      step.note,
      'the pull request was merged meanwhile; nothing was posted and no draft was made',
    )
  })
})

describe('a pull request closed without merging', () => {
  it('gets nothing, as before', async () => {
    for (const publish of ['post', 'draft'] as const) {
      const t = build({ publish, outcome: withFindings(), after: { state: 'closed' } })
      const step = await publishStep(t.input)
      assert.deepEqual(writes(t), [])
      assert.equal(step.notification, undefined)
      assert.equal(step.note, 'nothing was written: the pull request is closed or merged')
    }
  })
})

describe('a pull request already merged when the publish step first reads it', () => {
  // the usual case: it was merged while the passes ran, so even the decision sees it
  for (const [what, how] of [
    ['at the commit read', MERGED],
    ['with a later commit', LATER],
  ] as const) {
    it(`posts the Comment, merged ${what}`, async () => {
      for (const over of [{}, { approve: true, prState: CLEAR_STATE }] as Setup[]) {
        const t = build({ publish: 'post', outcome: withFindings(), pull: how, ...over })
        const step = await publishStep(t.input)
        assert.deepEqual(writes(t), ['createCommentReview'])
        assert.equal(step.notification?.summary, POSTED)
        assert.equal(step.outcome?.holdsApproval, undefined)
        const body = t.w.commented()[0]?.body ?? ''
        assert.ok(body.startsWith(`${titleLine('👀 Merged while it was being read')}\n`), body)
        assert.equal(body.includes('later commits were not read.'), how === LATER, body)
      }
    })

    it(`makes no draft and says it was merged, merged ${what}`, async () => {
      const t = build({ outcome: withFindings(), pull: how })
      const step = await publishStep(t.input)
      assert.deepEqual(writes(t), [])
      assert.match(step.notification?.summary ?? '', /^Merged while PRowlet was reading it, so no/)
    })
  }
})

const SECRETS = { ...NO_SIGNALS, secrets: 2, redactionKinds: { 'github-token': 1, secret: 1 } }
const withSecrets = () => outcomeOf({ kept: [major(), nit()], signals: SECRETS })

/** A change that adds an invisible character to code. */
const HIDDEN_DIFF = [
  'diff --git a/tests/bom.test.ts b/tests/bom.test.ts',
  'index 111..222 100644',
  '--- a/tests/bom.test.ts',
  '+++ b/tests/bom.test.ts',
  '@@ -4,1 +4,2 @@',
  ' import x',
  `+const BOM = '${String.fromCharCode(0xfeff)}'`,
  '',
].join('\n')

/** The sentences an open pull request's owner is told beside a review, and a merged one's must be told too. */
const KEPT: [string, (t: ReturnType<typeof build>) => void, Setup, RegExp][] = [
  ['the replaced secrets', () => {}, { outcome: withSecrets() }, /replaced with markers/],
  [
    'being taken off the reviewers',
    (t) => void (t.input.job = { ...t.input.job, commentOnly: 'removed' }),
    { outcome: withFindings() },
    /taken off the reviewers by hand/,
  ],
]

describe('the owner of a merged pull request is told what an open one tells him', () => {
  for (const [what, tweak, over, said] of KEPT) {
    for (const publish of ['post', 'draft'] as const) {
      it(`says ${what}, publish = ${publish}`, async () => {
        for (const pull of [undefined, MERGED, LATER]) {
          const t = build({ publish, ...over, ...(pull === undefined ? {} : { pull }) })
          tweak(t)
          const step = await publishStep(t.input)
          assert.match(step.notification?.summary ?? '', said, JSON.stringify(pull))
        }
      })
    }
  }

  it('says the earlier findings and the split severity', async () => {
    for (const publish of ['post', 'draft'] as const) {
      const outcome = outcomeOf({ kept: [major()] })
      const t = build({ publish, outcome, pull: MERGED })
      t.input.panel = {
        ...t.input.panel,
        earlier: {
          entries: [
            { title: 'an old one', path: 'src/a.ts', severity: 'major', status: 'still' },
          ] as never,
        },
      }
      const step = await publishStep(t.input)
      assert.match(
        step.notification?.summary ?? '',
        /Since the last review: fixed 0, still open 1\./,
      )
    }
  })

  it('says the split severity', async () => {
    for (const publish of ['post', 'draft'] as const) {
      const outcome = outcomeOf({ kept: [major()] })
      const [split] = outcome.panel.blocking
      assert.ok(split)
      split.split = true
      outcome.panel.reasons = ['severity_split', 'surviving_finding']
      const t = build({ publish, outcome, pull: MERGED })
      const step = await publishStep(t.input)
      assert.match(step.notification?.summary ?? '', /The checks disagreed whether one finding/)
    }
  })

  it('keeps the replaced secrets when every warning is due', async () => {
    const diff = HIDDEN_DIFF
    const t = build({ outcome: { ...withSecrets(), diff }, pull: MERGED })
    t.input.earlierScan = () => ({ signals: [], total: 0 })
    const summary = (await publishStep(t.input)).notification?.summary ?? ''
    assert.match(summary, /looked like secrets were replaced with markers/)
    assert.match(summary, /safety scan matched text/)
    assert.ok(summary.length <= 300)
  })

  it('puts the replaced secrets before the reason, which goes last, and cuts no word', async () => {
    const t = build({
      outcome: withSecrets(),
      pull: { ...MERGED, association: 'CONTRIBUTOR' },
    })
    const step = await publishStep(t.input)
    const summary = step.notification?.summary ?? ''
    assert.match(summary, /^Merged while PRowlet was reading it, so no draft was made\./)
    const secrets = summary.indexOf('replaced with markers')
    const reason = summary.indexOf('The author')
    assert.ok(secrets > 0 && reason > secrets, summary)
    assert.ok(summary.length <= 300)
    assert.match(summary, /(\.|\u2026)$/)
  })

  it('counts no refuted finding, and gives the reason a review needed the owner', async () => {
    const t = build({
      outcome: outcomeOf({ kept: [major()], dropped: [major('r')] }),
      pull: { ...MERGED, association: 'CONTRIBUTOR' },
    })
    const summary = (await publishStep(t.input)).notification?.summary ?? ''
    assert.match(summary, /The review found 1 major finding;/)
    assert.doesNotMatch(summary, /refuted/)
    assert.ok(summary.includes('The author'), summary)
  })

  it('keeps the scan and hidden-character warnings on a posted one, without a word on approving', async () => {
    const t = build({
      publish: 'post',
      outcome: outcomeOf({ kept: [major()] }),
      pull: MERGED,
    })
    t.input.earlierScan = () => ({ signals: [], total: 0 })
    const summary = (await publishStep(t.input)).notification?.summary ?? ''
    assert.deepEqual(writes(t), ['createCommentReview'])
    assert.match(summary, /safety scan matched text/)
    assert.match(summary, /a person should look/)
    assert.doesNotMatch(summary, /approv/i)
    assert.doesNotMatch(t.w.commented()[0]?.body ?? '', /approv/i)
  })

  it('warns of hidden characters on a posted and on an unposted one, without a word on approving', async () => {
    const diff = HIDDEN_DIFF
    for (const publish of ['post', 'draft'] as const) {
      const outcome = { ...outcomeOf({ kept: [nit()] }), diff }
      const summary = (await publishStep(build({ publish, outcome, pull: MERGED }).input))
        .notification?.summary
      assert.match(summary ?? '', /invisible characters to code.*a person should look/, publish)
      assert.doesNotMatch(summary ?? '', /approv/i)
    }
  })
})

describe('the menu row and the other notices of a merged pull request', () => {
  const merged = /^Merged while PRowlet was reading it/

  it('says so in a few words, and a posted one does not wait', async () => {
    const drafted = await publishStep(build({ outcome: withFindings(), pull: MERGED }).input)
    assert.equal(shortReason(drafted.notification?.summary ?? ''), 'Merged meanwhile')
    const posted = await publishStep(
      build({ publish: 'post', outcome: withFindings(), pull: MERGED }).input,
    )
    assert.equal(posted.notification?.kind, 'posted')
  })

  it('says it first when GitHub refuses the commit that was read after a force-push', async () => {
    const t = build({ publish: 'post', outcome: withFindings(), pull: LATER })
    t.w.commentWith(() => ({ ok: false, kind: 'commit_not_in_pull_request', message: 'x' }))
    const step = await publishStep(t.input)
    assert.match(step.notification?.summary ?? '', merged)
  })

  it('says it first when GitHub refuses the write and the merge was seen only at the last look', async () => {
    const t = mergedAfter({ publish: 'post' })
    t.w.commentWith(() => ({ ok: false, kind: 'forbidden', message: 'x' }))
    const step = await publishStep(t.input)
    assert.match(step.notification?.summary ?? '', merged)
  })

  it('does not wait for the owner when it found nothing above a nit, unless something warns', async () => {
    for (const dry of [false, true]) {
      const nits = await publishStep(
        build({ dry, outcome: outcomeOf({ kept: [nit(), nit('n2')] }), pull: MERGED }).input,
      )
      assert.equal(nits.notification?.kind, 'no_findings', String(dry))
      assert.match(nits.notification?.summary ?? '', merged)
      assert.match(nits.notification?.summary ?? '', /nothing above a nit/)
      assert.equal(nits.notification?.counts?.nit, 2)
      assert.equal(nits.notification?.dry, dry)
    }
    const waits: [string, Setup][] = [
      ['replaced secrets', { outcome: outcomeOf({ kept: [nit()], signals: SECRETS }) }],
      ['hidden characters', { outcome: { ...outcomeOf({ kept: [nit()] }), diff: HIDDEN_DIFF } }],
      ['a finding', { outcome: outcomeOf({ kept: [major()] }) }],
      ['a question', { outcome: outcomeOf({ disputed: [major('q')] }) }],
      [
        'an author who is not a member',
        {
          outcome: outcomeOf({ kept: [nit()] }),
          pull: { ...MERGED, association: 'CONTRIBUTOR' },
        },
      ],
    ]
    for (const [what, over] of waits) {
      const step = await publishStep(build({ pull: MERGED, ...over }).input)
      assert.equal(step.notification?.kind, 'needs_you', what)
    }
  })

  it('says it first when the review needs the owner and may leave no draft', async () => {
    // no findings to draft, from an author who is not a member
    const t = build({ publish: 'post', pull: { ...MERGED, association: 'CONTRIBUTOR' } })
    const step = await publishStep(t.input)
    assert.deepEqual(writes(t), [])
    assert.equal(step.notification?.kind, 'needs_you')
    assert.match(step.notification?.summary ?? '', merged)
  })

  for (const [what, body, head] of [
    ['a review of the owner in progress', 'my own notes', HEAD],
    ['an earlier PRowlet draft', `x\n\n${markerFor(sha(0x99))}`, sha(0x99)],
  ] as const) {
    it(`says it first when ${what} is in the way`, async () => {
      const t = build({
        publish: 'post',
        outcome: withFindings(),
        pull: LATER,
        reviews: [
          {
            id: 9,
            state: 'PENDING',
            user: { login: OWNER },
            body,
            commit_id: head,
            submitted_at: null,
          },
        ],
      })
      const step = await publishStep(t.input)
      assert.deepEqual(writes(t), [])
      assert.match(step.notification?.summary ?? '', merged)
    })
  }
})

describe('a dry run on a merged pull request', () => {
  it('says what would really happen', async () => {
    const cases: [Setup, string][] = [
      [{ publish: 'post' }, 'would post a Comment review that says it was merged meanwhile'],
      [
        { publish: 'post', approve: true, prState: CLEAR_STATE },
        'would post a Comment review that says it was merged meanwhile',
      ],
      [{}, 'would write nothing: merged meanwhile, so no draft is made'],
    ]
    for (const [over, words] of cases) {
      const t = build({ ...over, dry: true, outcome: withFindings(), pull: LATER })
      const step = await publishStep(t.input)
      assert.ok(step.note.startsWith(words), step.note)
      assert.match(step.notification?.summary ?? '', /^Merged while PRowlet was reading it/)
      assert.notEqual(step.notification?.kind, 'approved')
      assert.equal(step.notification?.dry, true)
    }
  })
})
