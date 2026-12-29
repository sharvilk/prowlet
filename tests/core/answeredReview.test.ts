// An answered point through the real publish step and publisher: its comment is left out and the text links the thread;
// nothing about the verdict, the approval, the request, the holds or the counts changes, whatever the threads say.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { answeredThreads } from '../../src/core/answeredComments.js'
import { fingerprintOf } from '../../src/core/earlierFindings.js'
import type { Finding } from '../../src/core/findings.js'
import { scrubText } from '../../src/core/findings.js'
import { pullDetail } from '../../src/core/pullDetail.js'
import { asCleanedFinding } from '../../src/core/publisher.js'
import { holdingFindingsOf } from '../../src/core/findingDismissals.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import { lineComment, titleInComment } from '../../src/core/reviewText.js'
import type { CreatePendingReview, WriteFailureKind } from '../../src/core/review-writer-types.js'
import { THREAD_READ_LIMIT_MS, timedThreadRead } from '../../src/core/threadReads.js'
import type { ThreadComment, ThreadRead } from '../../src/core/threadReads.js'
import type { KeptFinding, StoredReviewRecord } from '../../src/core/watch-ports.js'
import { FakeGithub, json } from '../fake-github.js'
import { FOLLOWS, finding } from '../findingFixtures.js'
import { OWNER } from '../fixtures/github.js'
import type { PanelRun } from '../panelFixtures.js'
import { HEAD, build, outcomeOf } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'

const AUTHOR = 'sam-author'
const THREAD = 'https://github.com/acme/api/pull/1#discussion_r'
const SENTENCE = (id: number): string =>
  `Answered before in [this thread](${THREAD}${id}), thanks. Still open, so it is listed here without a new comment.`

const minor = (id: string, over: Partial<Finding> = {}): Finding =>
  finding(id, { severity: 'minor', mustFix: FOLLOWS, ...over })

/** The stored form of a finding an earlier review commented on. */
const stored = (of: Finding, extra: Partial<KeptFinding> = {}): KeptFinding => ({
  id: of.id,
  severity: of.severity,
  category: of.category,
  file: of.path,
  line: of.line,
  endLine: of.endLine,
  text: `${of.title}\n${of.body}`,
  kept: true,
  lens: 'correctness',
  verdict: 'confirmed',
  ...extra,
})

const comment = (id: number, extra: Partial<ThreadComment>): ThreadComment => ({
  id,
  replyTo: null,
  reviewId: 900,
  login: OWNER,
  isBot: false,
  association: 'OWNER',
  path: 'src/a.ts',
  firstLine: '',
  at: id,
  ...extra,
})

/** PRowlet's comment on a finding, and the author's reply under it. */
const thread = (id: number, of: Finding, reply: Partial<ThreadComment> = {}): ThreadComment[] => [
  comment(id, { path: of.path, firstLine: `🟡 **${of.title}**` }),
  comment(id + 1, {
    replyTo: id,
    reviewId: 901,
    login: AUTHOR,
    association: 'CONTRIBUTOR',
    ...reply,
  }),
]

type Asked = { reads: number }

function answered(
  kept: Finding[],
  comments: ThreadComment[],
  over: Setup = {},
  earlier: KeptFinding[] = kept.map((one) => stored(one)),
  read?: () => Promise<ThreadRead>,
) {
  const t = build({ publish: 'post', outcome: outcomeOf({ kept }), ...over })
  const asked: Asked = { reads: 0 }
  t.input.answers = {
    reviews: () => [{ reviewId: 900, findings: earlier }] as StoredReviewRecord[],
    read: () => {
      asked.reads += 1
      return read?.() ?? Promise.resolve({ known: true, complete: true, comments })
    },
  }
  return { ...t, asked }
}

const posted = (t: ReturnType<typeof build>): CreatePendingReview => {
  const [first] = t.w.commented()
  assert.ok(first, 'a Comment was posted')
  return first
}

describe('an answered point gets no second comment', () => {
  const settled = minor('k1')
  const fresh = minor('k2', { line: 13 })

  it('leaves its comment out, lists it with the thread, and marks the record', async () => {
    const t = answered([settled, fresh], thread(10, settled))
    const step = await t.step()
    const review = posted(t)
    assert.deepEqual(
      review.comments.map((one) => one.line),
      [13],
    )
    assert.match(review.body, /title k1: \[`a\.ts:11`\]/)
    assert.ok(review.body.includes(SENTENCE(10)), review.body)
    assert.ok(!review.body.includes('body k1'), 'what was said is not said again')
    assert.deepEqual(step.answered, [{ id: 'k1', thread: 10 }])
    const record = buildReviewRecord({
      job: t.input.job,
      panel: t.input.panel,
      passUsage: [],
      step,
      now: 1,
    })
    assert.deepEqual(
      record.findings.map((one) => [one.id, one.answered]),
      [
        ['k1', true],
        ['k2', undefined],
      ],
    )
  })

  it('is posted even when every point of it was answered, with no comment at all', async () => {
    const t = answered([settled, fresh], [...thread(10, settled), ...thread(20, fresh)])
    const step = await t.step()
    const review = posted(t)
    assert.deepEqual(review.comments, [])
    assert.ok(review.body.includes(SENTENCE(10)) && review.body.includes(SENTENCE(20)))
    assert.equal(step.outcome?.kind, 'posted')
  })

  const always: [string, Finding, Finding?][] = [
    ['a blocker', finding('b', { severity: 'blocker' })],
    ['a finding to fix first', finding('m', { severity: 'major' })],
    ['a minor answered "must be fixed"', minor('y', { mustFix: { must: true, why: 'now' } })],
    ['one that became more severe', minor('s'), finding('s', { severity: 'nit' })],
  ]
  for (const [name, now, then] of always) {
    it(`always comments on ${name}`, async () => {
      for (const fixFirst of [true, false]) {
        const t = answered([now], thread(10, now), { fixFirst }, [stored(then ?? now)])
        await t.step()
        assert.equal(posted(t).comments.length, 1, `fix_first ${fixFirst}`)
        assert.ok(!posted(t).body.includes('Answered before'))
      }
    })
  }

  const unclear: [string, ThreadComment[], KeptFinding[]?][] = [
    ['a reply from a stranger', thread(10, settled, { login: 'passer-by', association: 'NONE' })],
    ['a reply from a bot', thread(10, settled, { login: 'robo[bot]', isBot: true })],
    ['only the owner’s own reply', thread(10, settled, { login: OWNER })],
    ['another title', thread(10, minor('k1', { title: 'something else' }))],
    [
      'two stored findings under one title',
      thread(10, settled),
      [stored(settled), stored(settled, { id: 'k9', line: 14 })],
    ],
  ]
  for (const [name, comments, earlier] of unclear) {
    it(`comments as ever with ${name}`, async () => {
      const t = answered([settled], comments, {}, earlier)
      await t.step()
      assert.equal(posted(t).comments.length, 1)
    })
  }

  const link = (outcome: PanelRun, from: string, to: string): PanelRun => {
    const all = [...outcome.panel.blocking, ...outcome.panel.nits, ...outcome.panel.dropped]
    const one = all.find((f) => f.id === from)
    assert.ok(one)
    one.examiner = { stance: 'agree', severity: one.severity, reason: '', sameAs: to }
    return outcome
  }
  const reviews =
    (...list: Record<string, unknown>[]) =>
    () =>
      list as unknown as StoredReviewRecord[]
  const retry = minor('F1', { title: 'The retry has no limit', body: 'It loops for ever.' })
  const caller = minor('F2', {
    path: 'src/b.ts',
    line: 2,
    title: 'Retry without a limit here too',
    body: 'The new caller also loops for ever.',
  })

  const linked: [string, Finding[], Finding, [string, string]][] = [
    ['a new place folded into the answered one', [retry, caller], retry, ['F2', 'F1']],
    [
      'a new place that is the entry, with the answered one folded into it',
      [
        { ...caller, id: 'F1' },
        { ...retry, id: 'F2' },
      ],
      { ...retry, id: 'F2' },
      ['F1', 'F2'],
    ],
  ]
  for (const [name, kept, then, [from, to]] of linked) {
    it(`comments on ${name}`, async () => {
      for (const foldDuplicates of [true, false]) {
        const outcome = link(outcomeOf({ kept }), from, to)
        const t = answered(kept, thread(10, then), { foldDuplicates, outcome }, [stored(then)])
        await t.step()
        const comments = posted(t).comments
        const entry = foldDuplicates ? comments.length === 1 : comments.length >= 1
        assert.ok(entry, `fold ${foldDuplicates}: ${posted(t).body}`)
        if (foldDuplicates) assert.match(comments[0]!.body, /The same goes for/)
      }
    })
  }

  it('leaves a fold without a comment when its comment already stood for all of it', async () => {
    const kept = [retry, caller]
    const outcome = link(outcomeOf({ kept }), 'F2', 'F1')
    const t = answered(kept, thread(10, retry), { outcome })
    const findings = [stored(retry), stored(caller, { sameAs: 'F1' })]
    t.input.answers!.reviews = reviews({
      reviewId: 900,
      findings,
      coverage: { foldDuplicates: true },
    })
    await t.step()
    assert.deepEqual(posted(t).comments, [])
    assert.ok(posted(t).body.includes(SENTENCE(10)))
  })

  /** A finding with others of the same words folded into it, one a line; the answered comment stood for `earlier`. */
  const foldedAt = (lines: readonly number[]): Finding[] => [
    retry,
    ...lines.map((line, at) => ({ ...caller, id: `F${at + 2}`, path: 'src/b.ts', line })),
  ]
  const afterAnswer = async (lines: readonly number[], earlier: readonly number[]) => {
    const kept = foldedAt(lines)
    const outcome = kept.slice(1).reduce((o, one) => link(o, one.id, 'F1'), outcomeOf({ kept }))
    const t = answered(kept, thread(10, retry), { outcome })
    t.input.answers!.reviews = reviews({
      reviewId: 900,
      findings: foldedAt(earlier).map((one, at) => stored(one, at === 0 ? {} : { sameAs: 'F1' })),
      coverage: { foldDuplicates: true },
    })
    await t.step()
    return posted(t)
  }

  it('names a folded place that moved since the answered comment named it', async () => {
    const review = await afterAnswer([3], [2])
    assert.deepEqual(review.comments, [])
    assert.ok(review.body.includes(SENTENCE(10)))
    assert.match(review.body, /The same goes for \[`b\.ts:3`\]/)
  })

  it('names the places the answered comment only counted', async () => {
    const review = await afterAnswer([6, 7], [2, 3, 4, 5, 6, 7])
    assert.deepEqual(review.comments, [])
    assert.match(review.body, /The same goes for \[`b\.ts:6`\][^\n]* and \[`b\.ts:7`\]/)
  })

  it('names the second of two answered points that are one finding now', async () => {
    const again = { ...retry, id: 'F2', line: 20 }
    const outcome = link(outcomeOf({ kept: [retry, again] }), 'F2', 'F1')
    const threads = [...thread(10, retry), ...thread(20, again)]
    const t = answered([retry, again], threads, { outcome })
    await t.step()
    assert.deepEqual(posted(t).comments, [])
    assert.match(posted(t).body, /The same goes for \[`a\.ts:20`\]/)
  })

  const harder: [string, Partial<Finding>][] = [
    ['became more severe', { severity: 'major' }],
    ['has to be fixed first', { mustFix: { must: true, why: 'now' } }],
  ]
  for (const [what, change] of harder) {
    it(`comments on a fold when what was folded in ${what}`, async () => {
      const entry = { ...retry, severity: 'major' as const }
      const kept = [entry, { ...caller, ...change }]
      const outcome = link(outcomeOf({ kept }), 'F2', 'F1')
      const t = answered(kept, thread(10, entry), { outcome })
      const findings = [stored(entry), stored(caller, { sameAs: 'F1' })]
      t.input.answers!.reviews = reviews({
        reviewId: 900,
        findings,
        coverage: { foldDuplicates: true },
      })
      await t.step()
      assert.equal(posted(t).comments.length, 1, posted(t).body)
    })
  }

  it('comments on a finding whose words were only folded into an answered comment', async () => {
    const t = answered([caller], thread(10, retry))
    const findings = [stored(retry), stored(caller, { sameAs: 'F1' })]
    t.input.answers!.reviews = reviews({
      reviewId: 900,
      findings,
      coverage: { foldDuplicates: true },
    })
    await t.step()
    assert.equal(posted(t).comments.length, 1)
  })

  it('comments on two problems that only a refuted finding links', async () => {
    const other = minor('F2', { line: 13, title: 'The total is rounded down', body: 'A cent.' })
    const loose = finding('F3', { severity: 'minor', line: 14, title: 'Loose claim' })
    const kept = [retry, other]
    const outcome = link(link(outcomeOf({ kept, dropped: [loose] }), 'F2', 'F3'), 'F3', 'F1')
    const t = answered(kept, thread(10, retry), { outcome }, [stored(retry)])
    await t.step()
    assert.ok(posted(t).comments.some((one) => one.body.includes('A cent.')))
  })

  const old = minor('F1', {
    title: 'The error is swallowed',
    body: 'The first catch drops the bank error.',
  })
  const anew = minor('F1', {
    line: 41,
    title: 'The error is swallowed',
    body: 'The new catch drops the audit error.',
  })

  it('comments on a new problem under an answered title at another line', async () => {
    for (const kept of [[anew], [old, { ...anew, id: 'F2' }]]) {
      const t = answered(kept, thread(10, old), {}, [stored(old)])
      await t.step()
      const comments = posted(t).comments.map((one) => one.body)
      assert.ok(
        comments.some((body) => body.includes('audit error')),
        String(comments.length),
      )
    }
  })

  it('comments again on one more finding with the answered words, on all of them', async () => {
    const twice = [old, { ...old, id: 'F2', line: 41 }]
    const t = answered(twice, thread(10, old), {}, [stored(old)])
    await t.step()
    assert.equal(posted(t).comments.length, 2)
  })

  it('comments on the same words once they were settled as fixed since the answer', async () => {
    const key = 'src/a.ts|correctness|the error is swallowed'
    const entry = {
      key,
      title: 'The error is swallowed',
      path: 'src/a.ts',
      severity: 'minor' as const,
      status: 'fixed' as const,
      cited: 'src/a.ts:11',
    }
    const outcome = outcomeOf({ kept: [old], earlier: { entries: [entry] } })
    const now = answered([old], thread(10, old), { outcome })
    await now.step()
    assert.equal(posted(now).comments.length, 1)
    const settled = { reviewId: 950, findings: [], coverage: { answeredFixed: [key] } }
    const first = { reviewId: 900, findings: [stored(old)] }
    for (const [list, comments] of [
      [[settled, first], 1],
      [[first, settled], 0],
    ] as const) {
      const t = answered([old], thread(10, old))
      t.input.answers!.reviews = reviews(...list)
      await t.step()
      assert.equal(posted(t).comments.length, comments)
    }
  })

  it('finds a point of a renamed file under the name it had', () => {
    const moved = asCleanedFinding(minor('k1', { path: 'src/new.ts' }))
    assert.ok(moved)
    const marks = answeredThreads({
      answers: {
        read: () => Promise.reject(new Error('not used')),
        reviews: [{ reviewId: 900, findings: [stored(settled)] }],
        renames: new Map([['src/new.ts', 'src/a.ts']]),
        panel: outcomeOf({ kept: [minor('k1', { path: 'src/new.ts' })] }).panel,
      },
      threads: { known: true, complete: true, comments: thread(10, settled) },
      repo: 'acme/api',
      viewer: OWNER,
      author: AUTHOR,
      findings: { blocking: [moved], questions: [], dropped: [], nits: [] },
      commented: new Set([moved]),
    })
    assert.deepEqual([...marks.values()], [10])
  })

  it('leaves off the line a nit that has a comment', async () => {
    const small = finding('z', { severity: 'nit' })
    const t = answered([small], thread(10, small), { foldNits: false })
    await t.step()
    assert.deepEqual(posted(t).comments, [])
    assert.ok(posted(t).body.includes(SENTENCE(10)))
  })

  it('a title is read back from its comment as the same finding, whatever it holds', () => {
    const titles = [
      'A retried refund pays twice.',
      'The `retry` path of a_b drops *every* call',
      'Ratio: a**b** < c & d > e',
      '#12 closes @someone at www.example.com',
      '[link](https://evil.example) <!-- hidden -->',
      'e.g. a \\ backslash | pipe ~~struck~~',
    ]
    for (const title of titles) {
      const cleaned = scrubText(title, 'line')
      assert.ok(cleaned, title)
      const clean = asCleanedFinding(minor('k1', { title: cleaned.text }))
      assert.ok(clean)
      const body = lineComment(
        { ...clean, text: clean.body, fix: null, onLine: false },
        'wait',
        { repo: 'acme/api', head: HEAD, read: { total: 0, inFull: 0, diffOnly: [] } },
        [clean.path],
      )
      const read = titleInComment(body.split('\n')[0])
      assert.ok(read, title)
      assert.equal(
        fingerprintOf('src/a.ts', 'correctness', read),
        fingerprintOf('src/a.ts', 'correctness', clean.title),
        `${title} -> ${read}`,
      )
    }
  })
})

describe('where the owner sees it', () => {
  it('is one more word on the finding in the findings list and on the pull request’s page', () => {
    const record = {
      findings: [stored(minor('k1'), { answered: true }), stored(minor('k2', { line: 13 }))],
      createdAt: 1,
      postedKind: 'comment' as const,
    }
    assert.deepEqual(
      holdingFindingsOf(record, {}, []).map((one) => one.answered),
      [true, undefined],
    )
    const detail = pullDetail({
      record: {
        ...record,
        jobId: 1,
        headSha: HEAD,
        gate: 'REVISE',
        reasons: [],
        coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
        lenses: [],
      } as unknown as StoredReviewRecord,
      usage: [],
    })
    assert.deepEqual(
      detail?.findings.map((one) => one.answered),
      [true, undefined],
    )
  })
})

describe('when the threads are read', () => {
  const settled = minor('k1')

  it('not for a draft, a dry run, a review with no comment to leave out, or a pull request PRowlet never wrote on', async () => {
    const cases: [string, ReturnType<typeof answered>][] = [
      ['draft', answered([settled], [], { publish: 'draft' })],
      ['dry', answered([settled], [], { dry: true })],
      ['nothing on a line', answered([minor('k1', { line: null })], [])],
      ['only fix first', answered([finding('m')], [])],
      ['only folded nits', answered([finding('z', { severity: 'nit' })], [])],
      [
        'never wrote',
        (() => {
          const t = answered([settled], [])
          const reads = t.input.answers!
          t.input.answers = {
            ...reads,
            reviews: () => [{ reviewId: null, findings: [] }] as unknown as StoredReviewRecord[],
          }
          return t
        })(),
      ],
    ]
    for (const [name, t] of cases) {
      await t.step()
      assert.equal(t.asked.reads, 0, name)
    }
  })

  const unread: [string, () => Promise<ThreadRead>][] = [
    ['not known', () => Promise.resolve({ known: false, why: 'rate_limited' })],
    [
      'only partly known',
      () => Promise.resolve({ known: true, complete: false, comments: thread(10, settled) }),
    ],
    ['a read that throws', () => Promise.reject(new Error('boom'))],
  ]
  for (const [name, read] of unread) {
    it(`posts as ever when the threads are ${name}`, async () => {
      const t = answered([settled], [], {}, undefined, read)
      await t.step()
      assert.equal(posted(t).comments.length, 1)
      assert.ok(!posted(t).body.includes('Answered before'))
    })
  }

  it('posts as ever when the stored reviews cannot be listed', async () => {
    const t = answered([settled], thread(10, settled))
    t.input.answers!.reviews = () => {
      throw new Error('the state cannot be read')
    }
    await t.step()
    assert.equal(posted(t).comments.length, 1)
  })

  it('once, also when a comment’s line is refused and the review is sent again', async () => {
    const other = minor('k2', { line: 13 })
    const t = answered([settled, other], thread(10, settled))
    let sent = 0
    t.w.commentWith(() =>
      sent++ === 0
        ? { ok: false, kind: 'line_not_in_diff' as WriteFailureKind, message: 'x' }
        : { ok: true, reviewId: 7 },
    )
    const step = await t.step()
    assert.equal(t.asked.reads, 1)
    assert.equal(t.w.commented().length, 2)
    assert.ok(t.w.commented()[1]!.body.includes(SENTENCE(10)))
    assert.deepEqual(step.answered, [{ id: 'k1', thread: 10 }])
  })

  it('once, also when a refused request for changes is written again as a Comment', async () => {
    const serious = finding('b', { severity: 'blocker' })
    const t = answered([serious, settled], thread(10, settled), { requestChanges: true })
    t.w.changeWith(() => ({ ok: false, kind: 'forbidden' as WriteFailureKind, message: 'x' }))
    const step = await t.step()
    assert.equal(t.w.changed().length, 1)
    assert.equal(t.w.commented().length, 1)
    assert.equal(t.asked.reads, 1)
    assert.deepEqual(step.answered, [{ id: 'k1', thread: 10 }])
  })

  it('keeps the marks when a refused request for changes is found after all', async () => {
    const serious = finding('b', { severity: 'blocker' })
    const first = answered([serious, settled], thread(10, settled), { requestChanges: true })
    await first.step()
    const made = {
      id: 88,
      user: { login: OWNER },
      state: 'CHANGES_REQUESTED',
      commit_id: HEAD,
      body: first.w.changed()[0]!.body,
      submitted_at: '2026-12-01T00:00:00Z',
    }
    for (const kind of ['forbidden', 'network'] as const) {
      const t = answered([serious, settled], thread(10, settled), {
        requestChanges: true,
        reviewsLater: [made],
      })
      t.w.changeWith(() => ({ ok: false, kind, message: 'x' }))
      const step = await t.step()
      assert.equal(step.outcome?.reviewId, 88, kind)
      assert.deepEqual(step.answered, [{ id: 'k1', thread: 10 }], kind)
    }
  })

  it('once, and the marks are kept, when the answer to the post is lost and the review is found', async () => {
    const t = answered([settled], thread(10, settled), {
      reviewsLater: [
        {
          id: 88,
          user: { login: OWNER },
          state: 'COMMENTED',
          commit_id: HEAD,
          body: `<!-- prowlet:reviewed-head=${HEAD} -->`,
          submitted_at: '2026-12-01T00:00:00Z',
        },
      ],
    })
    t.w.commentWith(() => ({ ok: false, kind: 'network', message: 'x' }))
    const step = await t.step()
    assert.equal(t.asked.reads, 1)
    assert.equal(step.outcome?.reviewId, 88)
    assert.deepEqual(step.answered, [{ id: 'k1', thread: 10 }])
  })

  it('not at all for a review found already posted', async () => {
    const t = answered([settled], thread(10, settled), {
      reviews: [
        {
          id: 77,
          user: { login: OWNER },
          state: 'COMMENTED',
          commit_id: HEAD,
          body: `<!-- prowlet:reviewed-head=${HEAD} -->`,
          submitted_at: '2026-12-01T00:00:00Z',
        },
      ],
    })
    await t.step()
    assert.equal(t.w.commented().length, 0)
    assert.equal(t.asked.reads, 0)
  })
})

describe('the time limit of the read', () => {
  const comments = '/repos/acme/api/pulls/1/comments'

  it('ends a read that hangs, and gives back its timer and its listener', async () => {
    const stop = new AbortController()
    let listeners = 0
    const signal = stop.signal
    const add = signal.addEventListener.bind(signal)
    const remove = signal.removeEventListener.bind(signal)
    signal.addEventListener = (...args: Parameters<typeof add>) => {
      listeners++
      add(...args)
    }
    signal.removeEventListener = (...args: Parameters<typeof remove>) => {
      listeners--
      remove(...args)
    }
    const hung = { get: () => new Promise<never>(() => undefined) }
    const slept: number[] = []
    const result = await timedThreadRead(hung, 'acme/api', 1, {
      sleep: (ms) => {
        slept.push(ms)
        return Promise.resolve()
      },
      stop: signal,
    })
    assert.deepEqual(result, { known: false, why: 'network' })
    assert.deepEqual(slept, [THREAD_READ_LIMIT_MS])
    assert.equal(listeners, 0)

    const gh = new FakeGithub()
    gh.on(comments, json(200, []))
    let timer: AbortSignal | undefined
    const read = await timedThreadRead(gh, 'acme/api', 1, {
      sleep: (_, s) => {
        timer = s
        return new Promise((done) => s.addEventListener('abort', () => done()))
      },
      stop: signal,
    })
    assert.deepEqual(read, { known: true, complete: true, comments: [] })
    assert.equal(timer?.aborted, true)
    assert.equal(listeners, 0)
  })

  it('sends nothing once the review is stopped, and one request for a short pull request', async () => {
    const gh = new FakeGithub()
    gh.on(comments, json(200, []))
    const sleep = (_: number, s: AbortSignal): Promise<void> =>
      new Promise((done) => s.addEventListener('abort', () => done()))
    const stopped = new AbortController()
    stopped.abort()
    const result = await timedThreadRead(gh, 'acme/api', 1, { sleep, stop: stopped.signal })
    assert.equal(result.known, false)
    assert.equal(gh.calls.length, 0)
    await timedThreadRead(gh, 'acme/api', 1, { sleep, stop: new AbortController().signal })
    assert.equal(gh.calls.length, 1)
  })
})
