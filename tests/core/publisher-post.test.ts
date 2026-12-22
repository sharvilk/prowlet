// Posting a Comment review: the body and footer of a posted and a drafted review, the count line, the
// state notes, the team line, the last look before the post, a failed or doubtful post, and the
// guarantee that nothing but a Comment is ever posted. A recording writer; no network.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { Finding } from '../../src/core/findings.js'
import { NOT_APPROVED_SENTENCES } from '../../src/core/approvalGates.js'
import { STATE_UNREAD_NOTE, stateNotes } from '../../src/core/prState.js'
import type { PrState } from '../../src/core/prState.js'
import { markerFor } from '../../src/core/marker.js'
import type { StateNote } from '../../src/core/prState.js'
import {
  NOT_POSTED_SUMMARIES,
  SENTENCES,
  asCleanedFinding,
  countLine,
  publish,
} from '../../src/core/publisher.js'
import type { CommentInput, DraftInput, LivePull, NotPostedWhy } from '../../src/core/publisher.js'
import type { FetchLike } from '../../src/ports/github-http.js'
import { githubWriter } from '../../src/ports/githubWriter.js'
import { finding } from '../findingFixtures.js'
import { clearState } from '../approvalFixtures.js'
import { fakeWriter } from '../fakeWriter.js'

/** An outcome without the review body the publisher also returns; the body has its own tests. */
const noBody = (outcome: object): object =>
  Object.fromEntries(Object.entries(outcome).filter(([key]) => key !== 'body'))

const HEAD = '0123456789abcdef0123456789abcdef01234567'
const MOVED = 'f'.repeat(40)
const OWNER = 'octocat'
const REPO = 'octo/hello-world'
const NUMBER = 12
const MARKER = markerFor(HEAD) ?? ''

const clean = (f: Finding) => {
  const made = asCleanedFinding(f)
  assert.ok(made !== null, `finding ${f.id} should be accepted`)
  return made
}

const open: LivePull = {
  repo: REPO,
  number: NUMBER,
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

const note = (text: string, blocks = true): StateNote => ({
  text,
  blocks,
  ownerSide: false,
  ownLimit: false,
})
const CHECKS = note('Not approvable until the checks pass.')

const COMMENT: CommentInput['decision'] = { kind: 'comment', reason: 'findings' }
const NO_BLOCKING: CommentInput['decision'] = {
  kind: 'comment',
  reason: 'no_blocking',
  notApproved: 'switch_off',
}
const DRAFT: DraftInput['decision'] = { kind: 'draft', reason: 'gate_revise' }

type Fake = ReturnType<typeof fakeWriter>

const shared = (w: Fake, live: LivePull[] = []) => {
  const lives = [...live]
  return {
    reviewedHead: HEAD,
    job: { repo: REPO, number: NUMBER, head: HEAD },
    findings: {
      blocking: [clean(finding('a'))],
      questions: [],
      dropped: [],
      nits: [],
    },
    lensesRan: ['correctness', 'security'],
    notOpened: [],
    deleted: [],
    binary: [],
    stateNotes: [] as StateNote[],
    ownerLogin: OWNER,
    viewerLogin: OWNER,
    readPull: () => Promise.resolve(lives.shift() ?? open),
    writer: w.writer,
  }
}

function comment(over: Partial<CommentInput> = {}, w: Fake = fakeWriter()) {
  const asked: LivePull[] = []
  const input: CommentInput = {
    ...shared(w),
    decision: COMMENT,
    beforeSubmit: (live) => {
      asked.push(live)
      return Promise.resolve(null)
    },
    lookUpPosted: () => Promise.resolve(null),
    ...over,
  }
  return { input, w, asked }
}

function draft(over: Partial<DraftInput> = {}, w: Fake = fakeWriter()) {
  const input: DraftInput = { ...shared(w), decision: DRAFT, ...over }
  return { input, w }
}

const bodyOf = (call: { body: string } | undefined): string => call?.body ?? ''

const findings = () => ({
  blocking: [
    clean(finding('a', { severity: 'major' })),
    clean(finding('g', { severity: 'minor', anchor: 'general', line: null })),
  ],
  questions: [clean(finding('d', { severity: 'major', line: 14 }))],
  dropped: [clean(finding('r', { severity: 'minor', line: 15 }))],
  nits: [clean(finding('n', { severity: 'nit', line: 20 }))],
})

describe('the footer line that says what a follow-up read', () => {
  const EARLIER = 'ab12cd34'.repeat(5)
  const DELTA =
    'This follow-up read only the files changed since ab12cd3, plus the files its earlier findings are about.'
  const SAME =
    "The pull request's changes are the same as at ab12cd3, so this follow-up carries that review's findings."
  const posted = async (over: Partial<CommentInput>) => {
    const { input, w } = comment(over)
    await publish(input)
    return bodyOf(w.commented()[0])
  }

  it('says a delta read only the changed files, after the footer lines, in a posted Comment', async () => {
    const body = await posted({ reduced: { scope: 'delta', since: EARLIER } })
    assert.ok(body.includes(`Reviewed from the diff only: none.\n${DELTA}\n`), body)
    assert.ok(!body.includes(SAME))
  })

  it('says an unchanged pull request carries the earlier review’s findings', async () => {
    const body = await posted({ reduced: { scope: 'unchanged', since: EARLIER } })
    assert.ok(body.includes(SAME), body)
    assert.ok(!body.includes('This follow-up read only'))
  })

  it('says nothing for a review of the whole pull request', async () => {
    const body = await posted({})
    assert.ok(!body.includes('This follow-up'))
    assert.ok(!body.includes('are the same as at'))
  })

  it('refuses a scope the publisher does not know, or an earlier head that is not an id', async () => {
    for (const reduced of [
      { scope: 'other', since: EARLIER },
      { scope: 'delta', since: 'main' },
      { scope: 'delta', since: EARLIER.toUpperCase() },
    ]) {
      const { input, w } = comment({ reduced } as unknown as Partial<CommentInput>)
      const outcome = await publish(input)
      assert.equal(outcome.kind, 'bad_input')
      assert.deepEqual(w.commented(), [])
    }
  })
})

describe('the body and footer of a posted review', () => {
  it('golden: findings, a question and a nit, the state, the footer that says it was posted; refuted findings are left out', async () => {
    const { input, w } = comment({
      findings: findings(),
      notOpened: ['logo.png'],
      deleted: ['old.txt'],
      binary: ['pic.png'],
      stateNotes: [note('Checks are still running; approval waits for them.')],
    })
    const result = await publish(input)
    assert.equal(result.kind, 'posted')
    assert.equal(w.created().length, 0, 'nothing is left pending')
    assert.equal(
      bodyOf(w.commented()[0]),
      [
        'PRowlet found 1 major finding, 1 minor finding, 1 question and 1 nit; comments on the changed lines: 1, and the rest are listed below.',
        '',
        '- Checks are still running; approval waits for them.',
        '',
        '**Questions, listed here**',
        '',
        '- `src/a.ts:14` **Question (major): title d**',
        '',
        '  PRowlet could not rule this out. Could you confirm whether it is a problem?',
        '',
        '  body d',
        '',
        '**Findings, listed here**',
        '',
        '- `src/a.ts` **minor: title g**',
        '',
        '  body g',
        '',
        '<details>',
        '<summary>1 nit</summary>',
        '',
        '- `src/a.ts:20` title n',
        '',
        '</details>',
        '',
        `Posted by PRowlet for @${OWNER} · reviewed at ${HEAD}`,
        'Lenses that ran: `correctness`, `security`.',
        'Reviewed from the diff only: `logo.png`, `old.txt` (deleted), `pic.png` (binary, not opened).',
        '',
        MARKER,
      ].join('\n'),
    )
    assert.deepEqual(
      w.commented()[0]?.comments.map((c) => [c.path, c.line, c.body.split('\n')[0]]),
      [['src/a.ts', 11, '**major: title a**']],
      'no nit is an inline comment',
    )
  })

  it('golden: the short Comment always gives the fixed reason; it lists only the notes that block an approval', async () => {
    const { input, w } = comment({
      decision: NO_BLOCKING,
      findings: {
        blocking: [],
        questions: [],
        dropped: [],
        nits: [clean(finding('n', { severity: 'nit', line: 20 }))],
      },
      stateNotes: [CHECKS, note('The branch is behind its base.', false)],
    })
    assert.equal((await publish(input)).kind, 'posted')
    assert.equal(
      bodyOf(w.commented()[0]),
      [
        "No blocking findings. Not approved because: approval is held by the reviewer's settings.",
        '1 nit; listed in the closed section at the end.',
        '',
        '- Not approvable until the checks pass.',
        '',
        '<details>',
        '<summary>1 nit</summary>',
        '',
        '- `src/a.ts:20` title n',
        '',
        '</details>',
        '',
        `Posted by PRowlet for @${OWNER} · reviewed at ${HEAD}`,
        'Lenses that ran: `correctness`, `security`.',
        'Reviewed from the diff only: none.',
        '',
        MARKER,
      ].join('\n'),
    )
  })

  it('with a clear state the short Comment says approval is not switched on', async () => {
    const { input, w } = comment({
      decision: NO_BLOCKING,
      findings: { blocking: [], questions: [], dropped: [], nits: [] },
    })
    assert.equal((await publish(input)).kind, 'posted')
    assert.ok(
      bodyOf(w.commented()[0]).startsWith(
        "No blocking findings. Not approved because: approval is held by the reviewer's settings.\n",
      ),
    )
  })

  it('a short Comment decided without a reason says so neutrally, never that approving is switched off', async () => {
    const { input, w } = comment({
      decision: { kind: 'comment', reason: 'no_blocking' },
      findings: { blocking: [], questions: [], dropped: [], nits: [] },
    })
    assert.equal((await publish(input)).kind, 'posted')
    const body = bodyOf(w.commented()[0])
    assert.ok(
      body.startsWith(
        'No blocking findings. Not approved because: approving is left to the reviewer.\n',
      ),
    )
    assert.ok(!body.includes(NOT_APPROVED_SENTENCES.switch_off))
  })

  it('golden: a draft lists refuted findings as refuted, with its own footer', async () => {
    const { input, w } = draft({
      findings: { ...findings(), questions: [] },
      stateNotes: [note('Whether the branch is behind its base could not be read.', false)],
    })
    assert.equal((await publish(input)).kind, 'drafted')
    assert.equal(
      bodyOf(w.created()[0]),
      [
        'PRowlet found 1 major finding, 1 minor finding, 1 refuted finding and 1 nit; comments on the changed lines: 2, and the rest are listed below.',
        '',
        '- Whether the branch is behind its base could not be read.',
        '',
        '**Findings, listed here**',
        '',
        '- `src/a.ts` **minor: title g**',
        '',
        '  body g',
        '',
        '**Refuted by the verifier, shown so none is lost**',
        '',
        '- `src/a.ts:15` **Refuted (minor): title r**',
        '',
        '  body r',
        '',
        `Drafted with PRowlet, checked and sent by @${OWNER} · reviewed at ${HEAD}`,
        'Lenses that ran: `correctness`, `security`.',
        'Reviewed from the diff only: none.',
        '',
        MARKER,
      ].join('\n'),
    )
    assert.deepEqual(w.commented(), [])
  })

  it('a posted Comment leaves out the notes that only matter to the owner; a draft lists every note', async () => {
    const stateNotes = [CHECKS, note('The base branch does not dismiss approvals.', false)]
    const c = comment({ stateNotes })
    await publish(c.input)
    const posted = bodyOf(c.w.commented()[0])
    assert.ok(posted.includes('- Not approvable until the checks pass.'))
    assert.ok(!posted.includes('does not dismiss approvals'), posted)
    const d = draft({ stateNotes })
    await publish(d.input)
    assert.ok(bodyOf(d.w.created()[0]).includes('- The base branch does not dismiss approvals.'))
  })

  it('names a team request in one line, by its slug, or falls back', async () => {
    for (const [team, line] of [
      [
        { slug: 'platform-reviewers' },
        'Reviewed because the `platform-reviewers` team was asked for review.',
      ],
      [{ slug: null }, 'Reviewed because a team the reviewer is on was asked for review.'],
    ] as const) {
      const c = comment({ team })
      await publish(c.input)
      assert.ok(bodyOf(c.w.commented()[0]).includes(`\n${line}\n`), line)
      const d = draft({ team })
      await publish(d.input)
      assert.ok(bodyOf(d.w.created()[0]).includes(`\n${line}\n`), line)
    }
    const direct = comment()
    await publish(direct.input)
    assert.ok(!bodyOf(direct.w.commented()[0]).includes('Reviewed because'))
  })

  it('shows a slug it is handed as one inert code span', async () => {
    const { input, w } = comment({ team: { slug: 'a`b\n<!-- x -->@everyone' } })
    await publish(input)
    const line =
      bodyOf(w.commented()[0])
        .split('\n')
        .find((l) => l.startsWith('Reviewed because')) ?? ''
    assert.ok(!line.includes('<!--') && !/`[^`]*`[^`]*`/.test(line), line)
  })
})

describe('the count line and the reason', () => {
  const list = (...sev: Finding['severity'][]) =>
    sev.map((s, i) => clean(finding(`f${i}`, { severity: s })))
  const counts = (
    blocking: Finding['severity'][],
    questions: number,
    dropped: number,
    nits: number,
  ) =>
    countLine({
      blocking: list(...blocking),
      questions: list(...Array<Finding['severity']>(questions).fill('major')),
      dropped: list(...Array<Finding['severity']>(dropped).fill('minor')),
      nits: list(...Array<Finding['severity']>(nits).fill('nit')),
    })

  it('counts by severity, highest first, then questions, refuted findings and nits', () => {
    assert.equal(counts(['minor', 'minor'], 1, 0, 0), '2 minor findings and 1 question')
    assert.equal(counts(['major'], 0, 0, 0), '1 major finding')
    assert.equal(
      counts(['blocker', 'minor', 'major'], 2, 1, 3),
      '1 blocker finding, 1 major finding, 1 minor finding, 2 questions, 1 refuted finding and 3 nits',
    )
    assert.equal(counts([], 0, 0, 1), '1 nit')
    assert.equal(counts([], 0, 0, 0), 'no findings')
  })
})

describe('the last look before the Comment is posted', () => {
  const left = (w: Fake, why: NotPostedWhy) => {
    assert.equal(w.created().length, 1, 'the review was left a draft')
    assert.deepEqual(w.commented(), [], 'nothing was posted')
    const body = bodyOf(w.created()[0])
    assert.ok(body.includes('Drafted with PRowlet'), body)
    assert.ok(!body.includes('Posted by PRowlet'), body)
    return why
  }

  it('posts when the check says go, and asks it with the pull request it just read', async () => {
    const { input, w, asked } = comment()
    const r = await publish(input)
    assert.deepEqual(noBody(r), {
      kind: 'posted',
      reviewId: 4242,
      inline: 1,
      inBody: 0,
      sentence: SENTENCES.posted,
    })
    assert.equal(w.commented().length, 1)
    assert.deepEqual(asked, [open])
  })

  for (const why of [
    'paused',
    'setting_changed',
    'skipped',
    'not_requested',
    'unreadable',
  ] as const) {
    it(`${why}: the review is left a private draft, with its fixed sentence`, async () => {
      const { input, w } = comment({ beforeSubmit: () => Promise.resolve(why) })
      const r = await publish(input)
      assert.deepEqual(noBody(r), {
        kind: 'kept_as_draft',
        reviewId: 4242,
        why: left(w, why),
        sentence: NOT_POSTED_SUMMARIES[why],
      })
    })
  }

  it('a short Comment turned into a draft keeps the exact reason; the posted one words it neutrally', async () => {
    const quiet = { blocking: [], questions: [], dropped: [], nits: [] }
    const turned = comment({
      decision: NO_BLOCKING,
      findings: quiet,
      beforeSubmit: () => Promise.resolve('paused'),
    })
    await publish(turned.input)
    assert.ok(
      bodyOf(turned.w.created()[0]).includes(
        `Not approved because: ${NOT_APPROVED_SENTENCES.switch_off}.`,
      ),
    )
    const sent = comment({ decision: NO_BLOCKING, findings: quiet })
    await publish(sent.input)
    assert.ok(!bodyOf(sent.w.commented()[0]).includes(NOT_APPROVED_SENTENCES.switch_off))
  })

  it('the unread-files line counts only the files left to the diff, not the deleted or exempt binary ones', async () => {
    const quiet = { blocking: [], questions: [], dropped: [], nits: [] }
    const { input, w } = comment({
      decision: { kind: 'comment', reason: 'no_blocking', notApproved: 'unread' },
      findings: quiet,
      notOpened: ['src/b.ts', 'src/link.ts'],
      deleted: ['old.txt'],
      binary: ['assets/logo.png'],
    })
    await publish(input)
    const body = bodyOf(w.commented()[0])
    assert.ok(
      body.includes(
        'No blocking findings. Not approved because: 2 changed files were reviewed from the diff only.',
      ),
      body,
    )
    assert.ok(body.includes('old.txt` (deleted)'), body)
    assert.ok(body.includes('assets/logo.png` (binary, not opened)'), body)
  })

  it('a Comment turned into a draft keeps the refuted findings, a posted one drops them', async () => {
    const turned = comment({ findings: findings(), beforeSubmit: () => Promise.resolve('paused') })
    await publish(turned.input)
    const draftBody = bodyOf(turned.w.created()[0])
    assert.ok(draftBody.includes('**Refuted (minor): title r**'), draftBody)
    assert.ok(draftBody.includes('1 refuted finding'), draftBody)
    const sent = comment({ findings: findings() })
    await publish(sent.input)
    const postedBody = bodyOf(sent.w.commented()[0])
    assert.ok(!postedBody.includes('title r') && !postedBody.includes('refuted'), postedBody)
  })

  it('a check that throws leaves a draft too', async () => {
    const { input, w } = comment({ beforeSubmit: () => Promise.reject(new Error('boom')) })
    const r = await publish(input)
    assert.equal(r.kind === 'kept_as_draft' && r.why, left(w, 'unreadable'))
  })

  it('a head that moved, or a pull request that closed or became a draft, writes nothing and is not asked', async () => {
    for (const change of [
      { headSha: MOVED },
      { state: 'closed' as const },
      { merged: true },
      { draft: true },
    ]) {
      const w = fakeWriter()
      const { input, asked } = comment(
        { readPull: () => Promise.resolve({ ...open, ...change }) },
        w,
      )
      const r = await publish(input)
      assert.ok(['re_review_needed', 'closed', 'now_a_draft'].includes(r.kind), r.kind)
      assert.deepEqual(w.calls, [])
      assert.deepEqual(asked, [])
    }
  })

  it('a draft decision never reaches a check or a Comment', async () => {
    const { input, w } = draft()
    assert.equal((await publish(input)).kind, 'drafted')
    assert.deepEqual(w.commented(), [])
  })
})

describe('a Comment that GitHub refuses or may have taken', () => {
  it('a plain refusal is a failed write, and nothing is left behind', async () => {
    const w = fakeWriter()
    w.commentWith(() => ({ ok: false, kind: 'forbidden', message: 'x' }))
    const { input } = comment({}, w)
    const r = await publish(input)
    assert.equal(r.kind === 'write_failed' && r.failure, 'forbidden')
    assert.equal(w.created().length, 0)
  })

  it('an answer that may be lost is looked up: a Comment found is posted, none found is a failed write', async () => {
    for (const failure of ['network', 'server', 'bad_response', 'internal'] as const) {
      const found = fakeWriter()
      found.commentWith(() => ({ ok: false, kind: failure, message: 'x' }))
      const hit = await publish(comment({ lookUpPosted: () => Promise.resolve(808) }, found).input)
      assert.equal(hit.kind, 'posted', failure)
      assert.equal(hit.kind === 'posted' && hit.reviewId, 808)

      for (const look of [() => Promise.resolve(null), () => Promise.reject(new Error('x'))]) {
        const lost = fakeWriter()
        lost.commentWith(() => ({ ok: false, kind: failure, message: 'x' }))
        const miss = await publish(comment({ lookUpPosted: look }, lost).input)
        assert.equal(miss.kind, 'write_failed', failure)
      }
    }
  })

  it('a lost answer that is not found anywhere says the Comment may be on the pull request', async () => {
    for (const failure of ['network', 'server', 'bad_response', 'internal'] as const) {
      const w = fakeWriter()
      w.commentWith(() => ({ ok: false, kind: failure, message: 'x' }))
      const r = await publish(comment({}, w).input)
      assert.equal(r.kind === 'write_failed' && r.maybePosted, true, failure)
    }
    const plain = fakeWriter()
    plain.commentWith(() => ({ ok: false, kind: 'forbidden', message: 'x' }))
    const r = await publish(comment({}, plain).input)
    assert.equal(r.kind === 'write_failed' && r.maybePosted, undefined)
  })

  it('a Comment found by the lookup reports no layout of its own', async () => {
    const w = fakeWriter()
    w.commentWith(() => ({ ok: false, kind: 'network', message: 'x' }))
    const r = await publish(comment({ lookUpPosted: () => Promise.resolve(808) }, w).input)
    assert.deepEqual(noBody(r), {
      kind: 'posted',
      reviewId: 808,
      inline: null,
      inBody: null,
      sentence: SENTENCES.posted,
    })
  })

  it('a draft a Comment was turned into says why when its answer is lost or a draft is already pending', async () => {
    const lost = fakeWriter()
    lost.createWith(() => ({ ok: false, kind: 'network', message: 'x' }))
    const a = await publish(
      comment({ beforeSubmit: () => Promise.resolve('not_requested') }, lost).input,
    )
    assert.equal(a.kind === 'write_failed' && a.why, 'not_requested')
    assert.equal(
      a.kind === 'write_failed' && a.maybePosted,
      undefined,
      'a draft is not a Comment that may be posted',
    )
    const exists = fakeWriter()
    exists.createWith(() => ({ ok: false, kind: 'pending_review_exists', message: 'x' }))
    const b = await publish(
      comment({ beforeSubmit: () => Promise.resolve('paused') }, exists).input,
    )
    assert.equal(b.kind === 'pending_review_exists' && b.why, 'paused')
    const plain = fakeWriter()
    plain.commentWith(() => ({ ok: false, kind: 'pending_review_exists', message: 'x' }))
    const c = await publish(comment({}, plain).input)
    assert.equal(c.kind === 'pending_review_exists' && c.why, undefined)
  })

  it('a definite refusal is never looked up', async () => {
    let looked = 0
    const w = fakeWriter()
    w.commentWith(() => ({ ok: false, kind: 'rejected', message: 'x' }))
    await publish(
      comment(
        {
          lookUpPosted: () => {
            looked++
            return Promise.resolve(1)
          },
        },
        w,
      ).input,
    )
    assert.equal(looked, 0)
  })

  it('a refused line is retried once with every comment moved into the body', async () => {
    const w = fakeWriter()
    let n = 0
    w.commentWith(() =>
      ++n === 1 ? { ok: false, kind: 'line_not_in_diff', message: 'x' } : { ok: true, reviewId: 9 },
    )
    const r = await publish(comment({}, w).input)
    assert.equal(r.kind, 'posted')
    assert.equal(w.commented().length, 2)
    assert.equal(w.commented()[1]?.comments.length, 0)
  })

  it('a pending review that already exists is reported, not posted over', async () => {
    const w = fakeWriter()
    w.commentWith(() => ({ ok: false, kind: 'pending_review_exists', message: 'x' }))
    assert.equal((await publish(comment({}, w).input)).kind, 'pending_review_exists')
  })

  it('refuses a Comment decision with no way to post, check or look up', async () => {
    const w = fakeWriter()
    const noPost = {
      createPendingReview: w.writer.createPendingReview,
    } as unknown as CommentInput['writer']
    assert.equal((await publish(comment({ writer: noPost }).input)).kind, 'bad_input')
    for (const missing of ['beforeSubmit', 'lookUpPosted'] as const) {
      const c = comment({ [missing]: undefined } as unknown as Partial<CommentInput>)
      assert.equal((await publish(c.input)).kind, 'bad_input', missing)
    }
  })
})

describe('no input can produce an approval or a request for changes', () => {
  const seeded = (seed: number): (() => number) => {
    let a = seed
    return () => {
      a = (a + 0x6d2b79f5) | 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  it('across random decisions and checks the writer is asked for a draft or a Comment and nothing else, and never with an event', async () => {
    const next = seeded(4242)
    const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T
    const make = (n: number, sev: readonly Finding['severity'][], tag: string, i: number) =>
      Array.from({ length: n }, (_, k) =>
        clean(finding(`${tag}${i}-${k}`, { severity: pick(sev), line: 10 + k })),
      )
    let posted = 0
    for (let i = 0; i < 400; i++) {
      const w = fakeWriter()
      if (next() < 0.3)
        w.commentWith(() => ({
          ok: false,
          kind: pick(['network', 'rate_limited'] as const),
          message: 'x',
        }))
      const set = {
        ...shared(w, [open, pick([open, open, { ...open, headSha: MOVED }])]),
        findings: {
          blocking: make(Math.floor(next() * 3), ['minor', 'major', 'blocker'], 'b', i),
          questions: make(Math.floor(next() * 2), ['minor', 'major'], 'q', i),
          dropped: make(Math.floor(next() * 2), ['minor', 'major'], 'd', i),
          nits: make(Math.floor(next() * 3), ['nit'], 'n', i),
        },
      }
      const asComment = next() < 0.6
      const decision = pick([
        { kind: 'draft', reason: 'nits' },
        { kind: 'approve', reason: 'clean_pass_opted_in' },
        { kind: 'needs-you', reason: 'fork', summary: 's', draftAllowed: true },
        { kind: 'silent', reason: 'clean_pass_not_approved', noFindingsDue: true },
      ] as const)
      const r = await publish(
        asComment
          ? {
              ...set,
              decision: pick([COMMENT, NO_BLOCKING]),
              beforeSubmit: () => Promise.resolve(pick([null, null, 'paused'] as const)),
              lookUpPosted: () => Promise.resolve(next() < 0.5 ? 5 : null),
            }
          : { ...set, decision },
      )
      if (r.kind === 'posted') posted++
      for (const call of w.calls) {
        assert.ok(
          call.method === 'createPendingReview' || call.method === 'createCommentReview',
          `run ${i}: ${call.method}`,
        )
        assert.ok(!('event' in (call.input as object)), `run ${i}`)
      }
      assert.deepEqual(w.changed(), [], `run ${i}: a Comment decision never requests changes`)
      assert.ok(!JSON.stringify(w.calls).match(/APPROVE|REQUEST_CHANGES/))
    }
    assert.ok(posted > 20, 'the random runs reach the post often enough to mean something')
  })
})

describe('over the real writer with GitHub-shaped replies', () => {
  const tokens = { get: () => Promise.resolve('t'), invalidate: () => undefined }
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

  function real(replies: Response[]) {
    const calls: { url: string; method: string; body: string }[] = []
    const fetchImpl: FetchLike = (url, init) => {
      calls.push({ url, method: String(init.method), body: String(init.body ?? '') })
      return Promise.resolve(replies[calls.length - 1] as Response)
    }
    return { writer: githubWriter({ tokens, fetchImpl }), calls }
  }

  it('posts with one request that carries the event COMMENT and nothing more', async () => {
    const { writer, calls } = real([reply(200, { id: 80, state: 'COMMENTED', commit_id: HEAD })])
    const { input } = comment({ writer })
    assert.equal((await publish(input)).kind, 'posted')
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.method, 'POST')
    assert.ok(calls[0]?.url.endsWith(`/pulls/${NUMBER}/reviews`))
    const sent = JSON.parse(calls[0]?.body ?? '{}') as Record<string, unknown>
    assert.equal(sent.event, 'COMMENT')
    assert.deepEqual(Object.keys(sent).sort(), ['body', 'comments', 'commit_id', 'event'])
  })

  it('a reply that is not COMMENTED is not taken for a posted review', async () => {
    const { writer } = real([reply(200, { id: 80, state: 'PENDING', commit_id: HEAD })])
    const { input } = comment({ writer, lookUpPosted: () => Promise.resolve(null) })
    const r = await publish(input)
    assert.equal(r.kind === 'write_failed' && r.failure, 'bad_response')
  })

  it('a draft is still created without an event', async () => {
    const { writer, calls } = real([reply(200, { id: 80, state: 'PENDING', commit_id: HEAD })])
    const { input } = draft({ writer })
    assert.equal((await publish(input)).kind, 'drafted')
    assert.ok(!(calls[0]?.body ?? '').includes('"event"'))
  })
})

describe('a posted Comment words PRowlet reading limits neutrally and tells the owner the exact clause', () => {
  const NEUTRAL = 'approving is left to the reviewer'
  const limits: [string, Partial<PrState>, string][] = [
    ['unreadable checks', { checks: 'unreadable' }, 'the checks could not be read'],
    [
      'an unrecognised check result',
      { checks: 'unknown', checkUnclassified: true },
      'a check result was not one PRowlet recognises',
    ],
    [
      'merge rules PRowlet cannot check',
      { checks: 'unknown', mergeGates: true },
      'the base branch has merge rules PRowlet cannot check',
    ],
    [
      'an unreadable up-to-date rule',
      { requiresUpToDate: 'unknown', behind: 'unknown' },
      'whether the base requires an up-to-date branch could not be read',
    ],
    [
      'an unreadable merge conflict state',
      { conflicts: 'unknown' },
      'whether the pull request has a merge conflict could not be read',
    ],
    [
      'an unreadable behind state',
      { behind: 'unknown', requiresUpToDate: 'yes' },
      'whether the branch is behind its base could not be read',
    ],
  ]

  const post = async (state: Partial<PrState>) => {
    const { input, w } = comment({
      decision: { kind: 'comment', reason: 'no_blocking', notApproved: 'state' },
      stateNotes: stateNotes(clearState(HEAD, state)),
    })
    const result = await publish(input)
    assert.equal(result.kind, 'posted')
    return {
      body: bodyOf(w.commented()[0]),
      owner: result.kind === 'posted' ? (result.notApprovedSentence ?? '') : '',
    }
  }

  for (const [name, state, clause] of limits) {
    it(`${name}: public body is neutral, the notification keeps the exact clause`, async () => {
      const { body, owner } = await post(state)
      assert.ok(body.startsWith(`No blocking findings. Not approved because: ${NEUTRAL}.\n`))
      assert.ok(!body.includes(clause))
      assert.ok(!body.includes('could not be read'))
      assert.ok(!body.includes('recognises'))
      assert.ok(!body.includes('cannot check'))
      assert.equal(body.split(NEUTRAL).length, 2, 'the neutral sentence appears once')
      assert.ok(owner.includes(clause), owner)
    })
  }

  it('a clause about the pull request itself stays exact in public', async () => {
    const { body, owner } = await post({ checks: 'failing' })
    assert.ok(body.includes('Not approved because: the checks have not passed.'))
    assert.ok(body.includes('- Not approvable until the checks pass.'))
    assert.ok(!body.includes(NEUTRAL))
    assert.equal(owner, 'the checks have not passed')
  })

  it('with both kinds, lists the clauses about the pull request and the neutral sentence once; the owner gets all', async () => {
    const { body, owner } = await post({ conflicts: 'conflicting', checks: 'unreadable' })
    assert.ok(body.includes('Not approved because: the pull request has a merge conflict.'))
    assert.ok(body.includes('- Not approvable until the merge conflict is fixed.'))
    assert.ok(body.includes('- Approving is left to the reviewer.'))
    assert.ok(!body.includes('the checks could not be read'))
    assert.equal(body.toLowerCase().split(NEUTRAL).length, 2)
    assert.equal(owner, 'the pull request has a merge conflict; the checks could not be read')
  })

  it('a review with findings still says the neutral sentence once for a limit', async () => {
    const { input, w } = comment({
      stateNotes: stateNotes(clearState(HEAD, { checks: 'unreadable' })),
    })
    assert.equal((await publish(input)).kind, 'posted')
    const body = bodyOf(w.commented()[0])
    assert.ok(body.includes('- Approving is left to the reviewer.'))
    assert.ok(!body.includes('could not be read'))
  })

  it('an unread state is a limit: neutral in public, exact for the owner', async () => {
    const { input, w } = comment({
      decision: { kind: 'comment', reason: 'no_blocking', notApproved: 'state' },
      stateNotes: [STATE_UNREAD_NOTE],
    })
    const result = await publish(input)
    const body = bodyOf(w.commented()[0])
    assert.ok(body.startsWith(`No blocking findings. Not approved because: ${NEUTRAL}.\n`))
    assert.ok(!body.includes('could not be read'))
    assert.equal(result.kind === 'posted' && result.notApprovedSentence, STATE_UNREAD_NOTE.because)
  })

  it('a limit first and a note about the pull request second: the headline is the pull request clause, the neutral bullet once, the owner has both', async () => {
    const { body, owner } = await post({
      checks: 'unreadable',
      behind: true,
      requiresUpToDate: 'yes',
    })
    assert.ok(body.includes('Not approved because: the branch is behind its base.'))
    assert.ok(body.includes('- The branch is behind its base.'))
    assert.equal(body.split('- Approving is left to the reviewer.').length, 2)
    assert.ok(!body.includes('the checks could not be read'))
    assert.ok(owner.startsWith('the checks could not be read'), owner)
    assert.ok(owner.includes('the branch is behind its base'), owner)
  })

  it('two limits together: the owner has both clauses joined, none twice, and the body says it once', async () => {
    const { body, owner } = await post({ checks: 'unreadable', conflicts: 'unknown' })
    assert.equal(
      owner,
      'whether the pull request has a merge conflict could not be read; the checks could not be read',
    )
    assert.equal(body.toLowerCase().split(NEUTRAL).length, 2)
    assert.ok(!body.includes('could not be read'))
  })

  it('another reason that is not about the state, with a limit note: one neutral line, the reason in the owner voice', async () => {
    const { input, w } = comment({
      decision: { kind: 'comment', reason: 'no_blocking', notApproved: 'switch_off' },
      stateNotes: stateNotes(clearState(HEAD, { checks: 'unreadable' })),
    })
    const result = await publish(input)
    const body = bodyOf(w.commented()[0])
    assert.ok(body.includes("Not approved because: approval is held by the reviewer's settings."))
    assert.ok(!body.toLowerCase().includes('left to the reviewer'), body)
    assert.ok(!body.includes('could not be read'))
    assert.equal(
      result.kind === 'posted' && result.notApprovedSentence,
      NOT_APPROVED_SENTENCES.switch_off,
    )
  })

  it('a private draft keeps the exact text', async () => {
    const { input, w } = draft({
      stateNotes: stateNotes(clearState(HEAD, { checks: 'unreadable' })),
    })
    assert.equal((await publish(input)).kind, 'drafted')
    assert.ok(bodyOf(w.created()[0]).includes('- Not approvable: the checks could not be read.'))
  })
})
