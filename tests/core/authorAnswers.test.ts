import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  MAX_ANSWERED_THREADS,
  answeredFor,
  answeredPoints,
  postedReviewIds,
  saidKey,
  timesSaid,
} from '../../src/core/authorAnswers.js'
import type { AnsweredPoint, PresentFinding } from '../../src/core/authorAnswers.js'
import { SEVERITIES } from '../../src/core/findings.js'
import type { Severity } from '../../src/core/findings.js'
import { readReviewThreads } from '../../src/core/threadReads.js'
import type { ThreadComment } from '../../src/core/threadReads.js'
import type { KeptFinding } from '../../src/core/watch-ports.js'
import { FakeGithub, json } from '../fake-github.js'
import { lineComment } from '../fixtures/reviewThreads.js'

const TITLE = 'A retried refund pays twice'

const kept = (extra: Partial<KeptFinding> = {}): KeptFinding => ({
  id: 'F1',
  severity: 'major',
  category: 'correctness',
  file: 'src/refund.ts',
  line: 42,
  endLine: null,
  text: `${TITLE}\nWhen the bank call times out.`,
  kept: true,
  lens: 'trace',
  verdict: 'confirmed',
  ...extra,
})

const review = (findings: KeptFinding[] = [kept()], reviewId: number | null = 900) => ({
  reviewId,
  findings,
})

/** PRowlet's comment, posted by the account `riley`, on a pull request by `sam`. */
const root = (id: number, extra: Partial<ThreadComment> = {}): ThreadComment => ({
  id,
  replyTo: null,
  reviewId: 900,
  login: 'riley',
  isBot: false,
  association: 'OWNER',
  path: 'src/refund.ts',
  firstLine: `**major: ${TITLE}**`,
  at: 1000,
  ...extra,
})

const reply = (id: number, to: number, extra: Partial<ThreadComment> = {}): ThreadComment =>
  root(id, {
    replyTo: to,
    reviewId: 901,
    login: 'sam',
    association: 'CONTRIBUTOR',
    firstLine: '',
    at: 2000,
    ...extra,
  })

const points = (
  comments: ThreadComment[],
  reviews = [review()],
  viewer: string | null = 'riley',
  author = 'sam',
): AnsweredPoint[] => answeredPoints({ comments, reviews, viewer, author })

const answeredAt = (severity: Severity): AnsweredPoint[] =>
  points([root(1), reply(2, 1)], [review([kept({ severity })])])

const present = (extra: Partial<PresentFinding> = {}): PresentFinding => ({
  file: 'src/refund.ts',
  text: kept().text,
  severity: 'major',
  fixFirst: false,
  ...extra,
})

/** The point an entry of these findings only repeats, at the first one's severity. */
const repeated = (answered: AnsweredPoint[], ...parts: PresentFinding[]): AnsweredPoint | null =>
  answeredFor({ severity: parts[0]!.severity, parts }, answered, timesSaid(parts))

const repeats = (finding: PresentFinding, answered: AnsweredPoint[]): boolean =>
  repeated(answered, finding) !== null

/** What a test reads of a point. */
const shape = (point: AnsweredPoint) => ({
  thread: point.thread,
  severity: point.severity,
  words: [...point.said.keys()],
})

describe('which points were answered', () => {
  it('matches an answered thread to the stored finding, in both shapes of the heading', () => {
    for (const firstLine of [
      `**major: ${TITLE}**`,
      `🔴 **${TITLE}**`,
      `🟡 **${TITLE}**`,
      `💬 **${TITLE}**`,
    ]) {
      assert.deepEqual(points([root(1, { firstLine }), reply(2, 1)]).map(shape), [
        { thread: 1, severity: 'major', words: [saidKey(kept())] },
      ])
    }
  })

  it('takes a reply that comes before the comment it answers, as a newest-first list does', () => {
    assert.equal(points([reply(2, 1), root(1)]).length, 1)
  })

  const who: [string, Partial<ThreadComment>, boolean][] = [
    ['the author, whatever the association', { association: 'NONE' }, true],
    ['the author in another case', { login: 'SAM' }, true],
    ['an owner', { login: 'alex', association: 'OWNER' }, true],
    ['a member', { login: 'alex', association: 'MEMBER' }, true],
    ['a collaborator', { login: 'alex', association: 'COLLABORATOR' }, true],
    ['a contributor', { login: 'alex', association: 'CONTRIBUTOR' }, false],
    ['a stranger', { login: 'alex', association: 'NONE' }, false],
    ['an inherited name as association', { login: 'alex', association: 'constructor' }, false],
    ['a bot that is a member', { login: 'acme[bot]', isBot: true, association: 'MEMBER' }, false],
    ['a bot by its name', { login: 'acme[bot]', association: 'MEMBER' }, false],
    ['the account itself', { login: 'Riley', association: 'OWNER' }, false],
    ['a deleted account', { login: null, association: 'MEMBER' }, false],
    ["GitHub's stand-in", { login: 'ghost', association: 'MEMBER' }, false],
  ]
  for (const [what, extra, counted] of who) {
    it(`${counted ? 'counts' : 'does not count'} ${what}`, () => {
      assert.equal(points([root(1), reply(2, 1, extra)]).length, counted ? 1 : 0)
    })
  }

  it('counts the account that posts, and a bot, when it is the author', () => {
    const own = points([root(1), reply(2, 1, { login: 'riley' })], [review()], 'riley', 'Riley')
    assert.equal(own.length, 1)
    const bot = points(
      [root(1), reply(2, 1, { login: 'acme[bot]', isBot: true })],
      [review()],
      'riley',
      'acme[bot]',
    )
    assert.equal(bot.length, 1)
  })

  it('needs a first comment by the account, in a review PRowlet posted', () => {
    const cases: [string, ThreadComment[]][] = [
      ['nobody answered', [root(1)]],
      ['a thread of somebody else', [root(1, { login: 'alex' }), reply(2, 1)]],
      ['a thread the owner opened by hand', [root(1, { reviewId: 555 }), reply(2, 1)]],
      ['no review id', [root(1, { reviewId: null }), reply(2, 1)]],
      ['a reply to another thread', [root(1), reply(2, 7)]],
      ['a reply is not a first comment', [root(1, { replyTo: 9 }), reply(2, 1)]],
      ['no file', [root(1, { path: null }), reply(2, 1)]],
      ['a comment rewritten by hand', [root(1, { firstLine: 'Never mind' }), reply(2, 1)]],
      ['another title', [root(1, { firstLine: '**major: Another**' }), reply(2, 1)]],
      ['another file', [root(1, { path: 'src/other.ts' }), reply(2, 1)]],
    ]
    for (const [what, comments] of cases) assert.deepEqual(points(comments), [], what)
    assert.deepEqual(points([root(1), reply(2, 1)], [review()], null), [])
    assert.deepEqual(points([root(1), reply(2, 1)], [review([kept()], null)]), [])
    assert.deepEqual(points([root(1), reply(2, 1)], []), [])
  })

  it('tells files apart that have the same title', () => {
    const two = [kept(), kept({ id: 'F2', file: 'src/charge.ts', severity: 'minor' })]
    const found = points([root(1), reply(2, 1)], [review(two)])
    assert.deepEqual(found.map(shape), [{ thread: 1, severity: 'major', words: [saidKey(kept())] }])
  })

  it('needs a thread for each comment under one title, and the same words in all of them', () => {
    const twins = [kept(), kept({ id: 'F2', line: 50 })]
    assert.deepEqual(points([root(1), reply(2, 1)], [review(twins)]), [])
    const both = [root(1), reply(2, 1), root(3), reply(4, 3, { at: 3000 })]
    assert.deepEqual(
      points(both, [review(twins)]).map((p) => p.thread),
      [3],
    )
    const other = [kept(), kept({ id: 'F2', line: 50, text: `${TITLE}\nSomething else.` })]
    assert.deepEqual(points(both, [review(other)]), [])
    const carried = [kept(), kept({ id: 'F2', line: null, text: `${TITLE}\nSomething else.` })]
    assert.equal(points([root(1), reply(2, 1)], [review(carried)]).length, 1)
  })

  it('leaves out a finding that never had a comment or has a severity this version does not know', () => {
    for (const extra of [
      { outside: { exists: true } },
      { line: null },
      { answered: true as const },
      { severity: 'grave' },
    ]) {
      assert.deepEqual(points([root(1), reply(2, 1)], [review([kept(extra)])]), [])
    }
  })

  it('reads a thread against the review it was posted in, not another one', () => {
    const older = review([kept({ text: 'An older title\n.' })], 800)
    assert.deepEqual(points([root(1, { reviewId: 800 }), reply(2, 1)], [review(), older]), [])
    assert.deepEqual(postedReviewIds([review(), older, review([], null)]), new Set([900, 800]))
  })

  it('forgets what a later review, or this one, settled as fixed', () => {
    const key = 'src/refund.ts|security|a retried refund pays twice'
    const later = { ...review([], 950), coverage: { answeredFixed: [key] } }
    const thread = [root(1), reply(2, 1)]
    assert.ok(repeats(present(), points(thread)))
    assert.ok(!repeats(present(), points(thread, [later, review()])))
    assert.ok(repeats(present(), points(thread, [review(), later])))
    const now = answeredPoints({
      comments: thread,
      reviews: [review()],
      viewer: 'riley',
      author: 'sam',
      fixedNow: [key],
    })
    assert.ok(!repeats(present(), now))
  })

  it('puts the newest answer first', () => {
    const older = review([kept({ severity: 'blocker' })], 800)
    const found = points(
      [
        root(1, { reviewId: 800 }),
        reply(2, 1, { at: 1500 }),
        root(3),
        reply(4, 3, { at: 3000, login: 'alex', association: 'MEMBER' }),
      ],
      [review(), older],
    )
    assert.deepEqual(
      found.map((p) => [p.thread, p.severity]),
      [
        [3, 'major'],
        [1, 'blocker'],
      ],
    )
  })

  it('uses the newest answered threads only', () => {
    const titles = Array.from({ length: MAX_ANSWERED_THREADS + 20 }, (_, i) => `Point ${i}`)
    const findings = titles.map((title, i) => kept({ id: `F${i}`, text: `${title}\n.` }))
    const comments = titles.flatMap((title, i) => [
      root(10 * i + 1, { firstLine: `**major: ${title}**` }),
      reply(10 * i + 2, 10 * i + 1, { at: i }),
    ])
    const found = points(comments, [review(findings)])
    assert.equal(found.length, MAX_ANSWERED_THREADS)
    assert.ok(found.every((p) => p.thread >= 201))
  })

  it('counts a comment listed twice once, as when one is posted between two pages', () => {
    const found = points([reply(2, 1), root(1), root(1), reply(2, 1)])
    assert.deepEqual(
      found.map((p) => p.thread),
      [1],
    )
  })

  it('takes about four times as long for four times the reviews, not sixteen', () => {
    const body = 'words '.repeat(50)
    /** The quickest of five runs over so many reviews of 60 findings, each with one answered point. */
    const quickest = (count: number): number => {
      const reviews = Array.from({ length: count }, (_, r) => ({
        ...review(
          Array.from({ length: 60 }, (_, i) =>
            kept({ id: `F${i}`, text: `Point ${r} ${i}\n${body}` }),
          ),
          1000 + r,
        ),
        coverage: { foldDuplicates: true, answeredFixed: [`src/x.ts|correctness|point ${r}`] },
      }))
      const comments = Array.from({ length: count }, (_, r) => [
        root(10 * r + 1, { reviewId: 1000 + r, firstLine: `**major: Point ${r} 0**` }),
        reply(10 * r + 2, 10 * r + 1),
      ]).flat()
      const parts = Array.from({ length: 60 }, (_, i) =>
        present({ text: `Point ${i % count} 0\n${body}` }),
      )
      let best = Infinity
      for (let attempt = 0; attempt < 5; attempt++) {
        const from = process.hrtime.bigint()
        const found = points(comments, reviews)
        const now = timesSaid(parts)
        for (const part of parts) answeredFor({ severity: 'major', parts: [part] }, found, now)
        best = Math.min(best, Number(process.hrtime.bigint() - from) / 1e6)
        assert.equal(found.length, count)
      }
      return best
    }
    quickest(25) // the first runs also pay for compiling the code
    const some = quickest(25)
    const many = quickest(100)
    assert.ok(many < some * 10, `${some} ms for 25 reviews, ${many} ms for 100`)
  })

  it('takes hostile titles and bodies without matching what they were not written for', () => {
    const hostile = [
      '**major: .*|.*|.*$**',
      '**major: <!-- prowlet --> **',
      `**major: ${TITLE}|x**`,
      `**major: ${'('.repeat(900)}**`,
      `**major: __proto__**`,
      `💬 **${'** **'.repeat(150)}**`,
    ]
    for (const firstLine of hostile) {
      assert.deepEqual(points([root(1, { firstLine }), reply(2, 1)]), [], firstLine)
    }
  })

  it('works from the answer of GitHub to the point, and keeps no login and nothing a reply said', async () => {
    const secret = 'we accept this because of a private reason'
    const filler = Array.from({ length: 100 }, (_, i) => lineComment(1000 + i, { body: secret }))
    const fake = new FakeGithub().on(
      '/repos/acme/refunds/pulls/7/comments',
      json(
        200,
        [
          lineComment(2, {
            in_reply_to_id: 1,
            body: secret,
            user: { login: 'sam', type: 'User' },
            line: null,
          }),
          lineComment(1),
          ...filler,
        ],
        { link: '<https://api.github.com/x?page=2>; rel="next"' },
      ),
    )
    const read = await readReviewThreads(fake, 'acme/refunds', 7, new AbortController().signal)
    assert.ok(read.known)
    const found = points(read.comments)
    assert.equal(found[0]?.thread, 1)
    assert.ok(!/sam|riley|private/.test(JSON.stringify(found.map(shape))))
  })

  it('reads 5,000 comments in bounded work', () => {
    const comments = Array.from({ length: 2500 }, (_, i) => [
      root(2 * i + 1),
      reply(2 * i + 2, 2 * i + 1),
    ]).flat()
    const found = points(comments)
    assert.deepEqual(
      found.map((p) => p.thread),
      [4999],
    )
  })
})

describe('whether an entry repeats an answered point', () => {
  it('does when it is the same word for word and no more severe', () => {
    const answered = answeredAt('major')
    assert.ok(repeats(present(), answered))
    assert.ok(repeats(present({ severity: 'nit' }), answered))
    assert.equal(repeated(answered, present())?.thread, 1)
  })

  it('follows a renamed file by its former name', () => {
    const answered = answeredAt('major')
    const moved = present({ file: 'src/money/refund.ts' })
    assert.ok(!repeats(moved, answered))
    assert.ok(repeats({ ...moved, previousFile: 'src/refund.ts' }, answered))
  })

  it('does not when anything about it differs', () => {
    const answered = answeredAt('major')
    for (const extra of [
      { severity: 'blocker' },
      { severity: 'grave' as Severity },
      { fixFirst: true },
      { fixFirst: undefined as unknown as boolean },
      { text: `${TITLE}.\nWhen the bank call times out.` },
      { text: `${TITLE}\nWhen the bank call fails.` },
      { fix: 'Retry once.' },
      { file: 'src/charge.ts' },
    ] satisfies Partial<PresentFinding>[]) {
      assert.ok(!repeats(present(extra), answered), JSON.stringify(extra))
    }
    assert.ok(!repeats(present(), []))
  })

  it('does not for one more with the same words, or with a place the comment did not have', () => {
    const answered = answeredAt('major')
    const elsewhere = present({ file: 'src/charge.ts' })
    assert.equal(repeated(answered, present(), present()), null)
    assert.equal(repeated(answered, present(), elsewhere), null)
    assert.equal(repeated(answered, elsewhere, present()), null)
    assert.equal(answeredFor({ severity: 'major', parts: [] }, answered, new Map()), null)
  })

  it('takes what was folded into the comment as said, as the record was written up', () => {
    const second = kept({ id: 'F2', file: 'src/charge.ts', severity: 'minor', sameAs: 'F1' })
    const other = present({ file: 'src/charge.ts', severity: 'minor' })
    for (const foldDuplicates of [true, false, undefined]) {
      const of = {
        ...review([kept(), second]),
        ...(foldDuplicates === undefined ? {} : { coverage: { foldDuplicates } }),
      }
      const answered = points([root(1), reply(2, 1)], [of])
      assert.equal(
        repeated(answered, present(), other) !== null,
        foldDuplicates === true,
        String(foldDuplicates),
      )
      // the comment holds the words of its own finding only
      assert.equal(repeated(answered, other), null)
      // a folded one that became more severe, or has to be fixed first now, keeps the entry's comment
      assert.equal(repeated(answered, present(), { ...other, severity: 'major' }), null)
      assert.equal(repeated(answered, present(), { ...other, fixFirst: true }), null)
    }
  })

  it('is never true for a finding that is more severe or must be fixed, over seeded cases', () => {
    let seed = 7
    const pick = <T>(of: readonly T[]): T => {
      seed = (seed * 48271) % 2147483647
      return of[seed % of.length] as T
    }
    const titles = [TITLE, 'Another', ''] as const
    const paths = ['src/refund.ts', 'src/charge.ts'] as const
    let found = 0
    for (let n = 0; n < 4000; n++) {
      const file = pick(paths)
      const title = pick(titles)
      const answered = points(
        [root(1, { firstLine: `**minor: ${title}**`, path: file }), reply(2, 1)],
        [review([kept({ severity: pick(SEVERITIES), file, text: `${title}\n.` })])],
      )
      const finding = present({
        severity: pick(SEVERITIES),
        fixFirst: pick([true, false]),
        file: pick(paths),
        text: `${pick(titles)}\n.`,
      })
      const point = repeated(answered, finding)
      if (point === null) continue
      found++
      assert.equal(finding.fixFirst, false)
      assert.ok(SEVERITIES.indexOf(finding.severity) <= SEVERITIES.indexOf(point.severity))
    }
    assert.ok(found > 50, `the cases reach a repeat (${found})`)
  })
})
