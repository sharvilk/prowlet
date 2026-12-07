// Posting a Comment review: the body and footer for a posted and a drafted review, the count line, the
// state lines, the team line, the re-check right before the submit, and the guarantee that nothing but
// a Comment is ever submitted. A recording writer; no network.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { Finding } from '../../src/core/findings.js'
import { markerFor } from '../../src/core/marker.js'
import {
  NOT_SWITCHED_ON,
  SENTENCES,
  asCleanedFinding,
  countLine,
  notApprovedReason,
  publish,
} from '../../src/core/publisher.js'
import type { LivePull, PublishInput, StillWanted } from '../../src/core/publisher.js'
import type { Decision } from '../../src/core/publication-types.js'
import { commentWriter } from '../../src/core/review-writer-types.js'
import type { FetchLike } from '../../src/ports/github-http.js'
import { githubWriter } from '../../src/ports/githubWriter.js'
import { finding } from '../findingFixtures.js'
import { fakeWriter } from '../fakeWriter.js'

const HEAD = '0123456789abcdef0123456789abcdef01234567'
const MOVED = 'f'.repeat(40)
const OWNER = 'sharvilk'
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
}

const COMMENT: Decision = { kind: 'comment', reason: 'findings', questions: 0 }
const NO_BLOCKING: Decision = { kind: 'comment', reason: 'no_blocking', questions: 0 }
const DRAFT: Decision = { kind: 'draft', reason: 'gate_revise' }

type Build = Partial<PublishInput> & { live?: LivePull[] }

function build(over: Build = {}) {
  const w = fakeWriter()
  const { live, ...rest } = over
  const lives = [...(live ?? [])]
  const input: PublishInput = {
    decision: COMMENT,
    reviewedHead: HEAD,
    job: { repo: REPO, number: NUMBER, head: HEAD },
    findings: { blocking: [clean(finding('a'))], dropped: [], nits: [] },
    lensesRan: ['correctness', 'security'],
    notOpened: [],
    ownerLogin: OWNER,
    viewerLogin: OWNER,
    stillWanted: () => Promise.resolve({ ok: true }),
    readPull: () =>
      Promise.resolve(lives.length > 1 ? (lives.shift() as LivePull) : (lives[0] ?? open)),
    writer: w.writer,
    ...rest,
  }
  return { input, w }
}

const bodyOf = (w: ReturnType<typeof fakeWriter>): string => w.created()[0]?.body ?? ''

describe('the body and footer of a posted review', () => {
  const findings = () => ({
    blocking: [
      clean(finding('a', { severity: 'major' })),
      clean(finding('g', { severity: 'minor', anchor: 'general', line: null })),
    ],
    dropped: [clean(finding('d', { severity: 'major', line: 14 }))],
    nits: [clean(finding('n', { severity: 'nit', line: 20 }))],
  })

  it('golden: findings, a question and a nit, the state lines, the footer that says it was posted', async () => {
    const { input, w } = build({
      decision: { kind: 'comment', reason: 'findings', questions: 1 },
      findings: findings(),
      notOpened: ['logo.png'],
      deleted: ['old.txt'],
      binary: ['pic.png'],
      stateNotes: {
        lines: ['Checks are still running; approval waits for them.'],
        blocking: ['Checks are still running; approval waits for them.'],
      },
    })
    const result = await publish(input)
    assert.equal(result.kind, 'posted')
    assert.equal(
      bodyOf(w),
      [
        'PRowlet found 1 major finding, 1 minor finding, 1 question and 1 nit; comments on the changed lines: 2, and the rest are listed below.',
        '',
        '- Checks are still running; approval waits for them.',
        '',
        '**Questions, listed here**',
        '',
        '- `src/a.ts:14` **Question (major): title d**',
        '',
        '  A cross-check disputed this and PRowlet could not rule it out. Could you confirm whether it is a problem?',
        '',
        '  body d',
        '',
        '**Findings, listed here**',
        '',
        '- `src/a.ts` **minor: title g**',
        '',
        '  body g',
        '',
        `Posted by PRowlet for @${OWNER} · reviewed at ${HEAD}`,
        'Lenses that ran: `correctness`, `security`.',
        'Reviewed from the diff only: `logo.png`, `old.txt` (deleted), `pic.png` (binary, not opened).',
        '',
        MARKER,
      ].join('\n'),
    )
    assert.deepEqual(
      w.created()[0]?.comments.map((c) => [c.path, c.line, c.body.split('\n')[0]]),
      [
        ['src/a.ts', 11, '**major: title a**'],
        ['src/a.ts', 20, '**nit: title n**'],
      ],
    )
    assert.deepEqual(w.submitted(), [
      { repo: REPO, number: NUMBER, reviewId: 4242, event: 'COMMENT' },
    ])
  })

  it('golden: the short Comment says why it is not approved, with the state as the reason', async () => {
    const { input, w } = build({
      decision: NO_BLOCKING,
      findings: {
        blocking: [],
        dropped: [],
        nits: [clean(finding('n', { severity: 'nit', line: 20 }))],
      },
      stateNotes: {
        lines: ['Not approvable until the checks pass.', 'The branch is behind its base.'],
        blocking: ['Not approvable until the checks pass.'],
      },
    })
    assert.equal((await publish(input)).kind, 'posted')
    assert.equal(
      bodyOf(w),
      [
        'No blocking findings. Not approved because: not approvable until the checks pass.',
        '1 nit; comments on the changed lines: 1, and the rest are listed below.',
        '',
        '- Not approvable until the checks pass.',
        '- The branch is behind its base.',
        '',
        `Posted by PRowlet for @${OWNER} · reviewed at ${HEAD}`,
        'Lenses that ran: `correctness`, `security`.',
        'Reviewed from the diff only: none.',
        '',
        MARKER,
      ].join('\n'),
    )
  })

  it('golden: with a clear state the short Comment says approval is not switched on', async () => {
    const { input, w } = build({
      decision: NO_BLOCKING,
      findings: { blocking: [], dropped: [], nits: [] },
    })
    assert.equal((await publish(input)).kind, 'posted')
    assert.ok(
      bodyOf(w).startsWith(`No blocking findings. Not approved because: ${NOT_SWITCHED_ON}.\n`),
    )
    assert.equal(w.created()[0]?.comments.length, 0)
  })

  it('golden: a draft keeps its own footer, with the same state lines and no approval sentence', async () => {
    const { input, w } = build({
      decision: DRAFT,
      findings: { blocking: [clean(finding('a'))], dropped: [], nits: [] },
      stateNotes: {
        lines: ['Whether the branch is behind its base could not be read.'],
        blocking: [],
      },
    })
    assert.equal((await publish(input)).kind, 'drafted')
    assert.equal(
      bodyOf(w),
      [
        'PRowlet found 1 major finding; comments on the changed lines: 1, and the rest are listed below.',
        '',
        '- Whether the branch is behind its base could not be read.',
        '',
        `Drafted with PRowlet, checked and sent by @${OWNER} · reviewed at ${HEAD}`,
        'Lenses that ran: `correctness`, `security`.',
        'Reviewed from the diff only: none.',
        '',
        MARKER,
      ].join('\n'),
    )
    assert.deepEqual(w.submitted(), [], 'a draft is never submitted')
  })

  it('names a team request in one fixed line, by its slug, or falls back', async () => {
    const named = build({ team: { slug: 'platform-reviewers' } })
    await publish(named.input)
    assert.ok(
      bodyOf(named.w).includes(
        '\nReviewed because the `platform-reviewers` team was asked for review.\n',
      ),
    )
    const unnamed = build({ team: { slug: null } })
    await publish(unnamed.input)
    assert.ok(
      bodyOf(unnamed.w).includes('\nReviewed because a team you are on was asked for review.\n'),
    )
    const direct = build()
    await publish(direct.input)
    assert.ok(!bodyOf(direct.w).includes('Reviewed because'))
    const drafted = build({ decision: DRAFT, team: { slug: 'core' } })
    await publish(drafted.input)
    assert.ok(bodyOf(drafted.w).includes('Reviewed because the `core` team was asked for review.'))
  })

  it('cleans a team slug it is handed before showing it', async () => {
    const { input, w } = build({ team: { slug: 'a`b\n<!-- x -->@everyone' } })
    await publish(input)
    const line =
      bodyOf(w)
        .split('\n')
        .find((l) => l.startsWith('Reviewed because')) ?? ''
    assert.ok(!line.includes('<!--') && !line.includes('\n') && !/`[^`]*`[^`]*`/.test(line), line)
  })
})

describe('the count line and the reason', () => {
  const list = (...sev: Finding['severity'][]) =>
    sev.map((s, i) => clean(finding(`f${i}`, { severity: s })))
  it('counts by severity, highest first, then questions and nits', () => {
    const c = (blocking: Finding['severity'][], dropped: number, nits: number) =>
      countLine({
        blocking: list(...blocking),
        dropped: list(...Array<Finding['severity']>(dropped).fill('major')),
        nits: list(...Array<Finding['severity']>(nits).fill('nit')),
      })
    assert.equal(c(['minor', 'minor'], 1, 0), '2 minor findings and 1 question')
    assert.equal(c(['major'], 0, 0), '1 major finding')
    assert.equal(
      c(['blocker', 'minor', 'major'], 2, 3),
      '1 blocker finding, 1 major finding, 1 minor finding, 2 questions and 3 nits',
    )
    assert.equal(c([], 0, 1), '1 nit')
    assert.equal(c([], 0, 0), 'no findings')
  })

  it('gives the state’s blockers as the reason, else the fixed sentence', () => {
    assert.equal(notApprovedReason({ lines: ['x'], blocking: [] }), NOT_SWITCHED_ON)
    assert.equal(
      notApprovedReason({
        lines: [],
        blocking: [
          "The pull request's state could not be read.",
          'GitHub is still working out whether there is a merge conflict; approval waits for it.',
        ],
      }),
      "the pull request's state could not be read; GitHub is still working out whether there is a merge conflict; approval waits for it",
    )
  })
})

describe('the check right before the submit', () => {
  const left = (w: ReturnType<typeof fakeWriter>) => {
    assert.equal(w.created().length, 1, 'the pending review was made')
    assert.deepEqual(w.submitted(), [], 'nothing was submitted')
    assert.deepEqual(
      w.calls.map((c) => c.method),
      ['createPendingReview'],
    )
  }

  it('submits when the head is unchanged, nothing is paused and the repository still posts', async () => {
    const { input, w } = build()
    const r = await publish(input)
    assert.deepEqual(r, {
      kind: 'posted',
      reviewId: 4242,
      inline: 1,
      inBody: 0,
      sentence: SENTENCES.posted,
    })
    assert.equal(w.submitted().length, 1)
  })

  it('a head that moved after the review was made: left a draft', async () => {
    const { input, w } = build({ live: [open, { ...open, headSha: MOVED }] })
    const r = await publish(input)
    assert.equal(r.kind, 'kept_as_draft')
    assert.equal(r.kind === 'kept_as_draft' && r.why, 'head_moved')
    left(w)
  })

  for (const [name, change] of [
    ['closed', { state: 'closed' }],
    ['merged', { merged: true }],
    ['now a draft pull request', { draft: true }],
  ] as const) {
    it(`a pull request that became ${name}: left a draft`, async () => {
      const { input, w } = build({ live: [open, { ...open, ...change }] })
      assert.equal((await publish(input)).kind, 'kept_as_draft')
      left(w)
    })
  }

  it('PRowlet paused: left a draft', async () => {
    const { input, w } = build({ stillWanted: () => Promise.resolve({ ok: false, why: 'paused' }) })
    const r = await publish(input)
    assert.equal(r.kind === 'kept_as_draft' && r.why, 'paused')
    left(w)
  })

  it('the repository stopped posting: left a draft', async () => {
    const { input, w } = build({
      stillWanted: () => Promise.resolve({ ok: false, why: 'setting_changed' }),
    })
    const r = await publish(input)
    assert.equal(r.kind === 'kept_as_draft' && r.why, 'setting_changed')
    left(w)
  })

  it('a check that cannot be made, throws, or answers nonsense: left a draft', async () => {
    for (const stillWanted of [
      () => Promise.reject(new Error('boom')),
      () => Promise.resolve({ ok: false, why: 'unreadable' } as StillWanted),
      () => Promise.resolve(undefined as unknown as StillWanted),
      () => Promise.resolve({ ok: 'yes' } as unknown as StillWanted),
    ]) {
      const { input, w } = build({ stillWanted })
      assert.equal((await publish(input)).kind, 'kept_as_draft')
      left(w)
    }
  })

  it('the pull request cannot be read again: left a draft', async () => {
    let calls = 0
    const { input, w } = build({
      readPull: () => (++calls === 1 ? Promise.resolve(open) : Promise.reject(new Error('down'))),
    })
    assert.equal((await publish(input)).kind, 'kept_as_draft')
    left(w)
  })

  it('a submit that fails leaves the review a draft and says so', async () => {
    const { input, w } = build()
    w.submitWith(() => ({ ok: false, kind: 'rate_limited', message: 'x' }))
    const r = await publish(input)
    assert.deepEqual(r, {
      kind: 'submit_failed',
      reviewId: 4242,
      failure: 'rate_limited',
      sentence: SENTENCES.submit_failed,
    })
    assert.equal(w.submitted().length, 1)
  })

  it('a decision that is not a comment never reaches the check or the submit', async () => {
    let asked = 0
    const { input, w } = build({
      decision: DRAFT,
      stillWanted: () => {
        asked++
        return Promise.resolve({ ok: true })
      },
    })
    assert.equal((await publish(input)).kind, 'drafted')
    assert.equal(asked, 0)
    assert.deepEqual(w.submitted(), [])
  })

  it('refuses a comment decision whose writer cannot submit or that has no check', async () => {
    const w = fakeWriter()
    const noSubmit = {
      createPendingReview: w.writer.createPendingReview,
    } as unknown as PublishInput['writer']
    assert.equal((await publish(build({ writer: noSubmit }).input)).kind, 'bad_input')
    const none = build({ stillWanted: undefined } as unknown as Build)
    assert.equal((await publish(none.input)).kind, 'bad_input')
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

  it('across random decisions, findings and checks only the COMMENT event ever reaches the writer', async () => {
    const next = seeded(4242)
    const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T
    const decisions: Decision[] = [
      COMMENT,
      NO_BLOCKING,
      DRAFT,
      { kind: 'draft', reason: 'nits' },
      { kind: 'approve', reason: 'clean_pass_opted_in' },
      { kind: 'needs-you', reason: 'fork', summary: 's', draftAllowed: true },
      { kind: 'silent', reason: 'clean_pass_not_approved', noFindingsDue: true },
    ]
    let submitted = 0
    for (let i = 0; i < 500; i++) {
      const make = (n: number, sev: readonly Finding['severity'][]) =>
        Array.from({ length: n }, (_, k) =>
          clean(finding(`f${i}-${k}-${sev[0]}`, { severity: pick(sev), line: 10 + k })),
        )
      const { input, w } = build({
        decision: pick(decisions),
        findings: {
          blocking: make(Math.floor(next() * 3), ['minor', 'major', 'blocker']),
          dropped: make(Math.floor(next() * 2), ['minor', 'major']),
          nits: make(Math.floor(next() * 3), ['nit']),
        },
        stillWanted: () =>
          Promise.resolve(
            pick([{ ok: true }, { ok: true }, { ok: false, why: 'paused' }] as const),
          ),
        live: [open, pick([open, open, { ...open, headSha: MOVED }])],
      })
      if (next() < 0.3) w.submitWith(() => ({ ok: false, kind: 'network', message: 'x' }))
      await publish(input)
      for (const call of w.calls) {
        assert.ok(
          call.method === 'createPendingReview' || call.method === 'submitReview',
          `run ${i}: ${call.method}`,
        )
      }
      for (const sent of w.submitted()) {
        assert.equal(sent.event, 'COMMENT', `run ${i}`)
        submitted++
      }
    }
    assert.ok(submitted > 20, 'the random runs reach the submit often enough to mean something')
  })

  it('the writer the app hands out has no call that takes an event', () => {
    const w = fakeWriter()
    assert.deepEqual(
      Object.keys(w.writer).filter((k) => /approve|request|event/i.test(k)),
      [],
    )
  })
})

describe('over the real writer with GitHub-shaped replies', () => {
  const tokens = { get: () => Promise.resolve('t'), invalidate: () => undefined }
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

  it('creates the review pending, then sends the one submit with the event COMMENT and nothing else', async () => {
    const calls: { url: string; method: string; body: string }[] = []
    const replies = [
      reply(200, { id: 80, state: 'PENDING', commit_id: HEAD }),
      reply(200, { id: 80, state: 'COMMENTED', commit_id: HEAD }),
    ]
    const fetchImpl: FetchLike = (url, init) => {
      calls.push({ url, method: String(init.method), body: String(init.body ?? '') })
      return Promise.resolve(replies[calls.length - 1] as Response)
    }
    const real = commentWriter(githubWriter({ tokens, fetchImpl }))
    const { input } = build({ writer: real })
    const result = await publish(input)
    assert.equal(result.kind, 'posted')
    assert.equal(calls.length, 2)
    assert.ok(!calls[0]?.body.includes('"event"'), 'the create leaves the review pending')
    assert.equal(calls[1]?.method, 'POST')
    assert.ok(calls[1]?.url.endsWith(`/pulls/${NUMBER}/reviews/80/events`))
    assert.deepEqual(JSON.parse(calls[1]?.body ?? '{}'), { event: 'COMMENT' })
    assert.deepEqual(Object.keys(real).sort(), ['createPendingReview', 'submitComment'])
  })
})
