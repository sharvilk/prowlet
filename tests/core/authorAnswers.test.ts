import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  MAX_ANSWERED_THREADS,
  MAX_LINKS,
  answeredFor,
  answeredPoints,
  postedReviewIds,
  repeatsAnswered,
  titleOfComment,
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
  path: 'src/refund.ts',
  category: 'correctness',
  title: TITLE,
  severity: 'major',
  fixFirst: false,
  ...extra,
})

describe('the title of a comment', () => {
  it('is read from the present heading', () => {
    for (const label of [
      'nit',
      'major',
      'major, fix before merging',
      'blocker, fix first',
      'Question (minor)',
      'Refuted (major)',
    ]) {
      assert.equal(titleOfComment(`**${label}: Ratio: a**b**`), 'Ratio: a**b', label)
    }
  })

  it('is read from the heading with a sign', () => {
    const lines = [
      `🔴 **${TITLE}. This needs a fix before merging.**`,
      `🟡 **${TITLE}. This can wait.**`,
      `💬 **${TITLE}.**`,
    ]
    for (const line of lines) assert.equal(titleOfComment(line)?.replace(/\.$/, ''), TITLE)
  })

  it('is nothing for any other line', () => {
    const lines = [
      '',
      TITLE,
      `**${TITLE}**`,
      `**serious: ${TITLE}**`,
      `**major: ${TITLE}`,
      `> **major: ${TITLE}**`,
      `🔴 **${TITLE}.**`,
      `🟡 **${TITLE}. This needs a fix before merging.**`,
      '💬 ****',
      '**major: **',
      `✅ **${TITLE}. This can wait.**`,
    ]
    for (const line of lines) assert.equal(titleOfComment(line), null, line)
  })
})

describe('which points were answered', () => {
  it('matches an answered thread to the stored finding, in both shapes of the heading', () => {
    for (const firstLine of [
      `**major: ${TITLE}**`,
      `🔴 **${TITLE}. This needs a fix before merging.**`,
    ]) {
      assert.deepEqual(points([root(1, { firstLine }), reply(2, 1)]), [
        {
          key: 'src/refund.ts|correctness|a retried refund pays twice',
          severity: 'major',
          path: 'src/refund.ts',
          threadUrlIds: [1],
          by: 'author',
        },
      ])
    }
  })

  it('takes a reply that comes before the comment it answers, as a newest-first list does', () => {
    assert.equal(points([reply(2, 1), root(1)]).length, 1)
  })

  const who: [string, Partial<ThreadComment>, string | null][] = [
    ['the author, whatever the association', { association: 'NONE' }, 'author'],
    ['the author in another case', { login: 'SAM' }, 'author'],
    ['an owner', { login: 'alex', association: 'OWNER' }, 'owner'],
    ['a member', { login: 'alex', association: 'MEMBER' }, 'member'],
    ['a collaborator', { login: 'alex', association: 'COLLABORATOR' }, 'collaborator'],
    ['a contributor', { login: 'alex', association: 'CONTRIBUTOR' }, null],
    ['a stranger', { login: 'alex', association: 'NONE' }, null],
    ['an inherited name as association', { login: 'alex', association: 'constructor' }, null],
    ['a bot that is a member', { login: 'acme[bot]', isBot: true, association: 'MEMBER' }, null],
    ['a bot by its name', { login: 'acme[bot]', association: 'MEMBER' }, null],
    ['the account itself', { login: 'Riley', association: 'OWNER' }, null],
    ['a deleted account', { login: null, association: 'MEMBER' }, null],
    ["GitHub's stand-in", { login: 'ghost', association: 'MEMBER' }, null],
  ]
  for (const [what, extra, by] of who) {
    it(`${by === null ? 'does not count' : 'counts'} ${what}`, () => {
      assert.equal(points([root(1), reply(2, 1, extra)])[0]?.by ?? null, by)
    })
  }

  it('counts the account that posts, and a bot, when it is the author', () => {
    const own = points([root(1), reply(2, 1, { login: 'riley' })], [review()], 'riley', 'Riley')
    assert.equal(own[0]?.by, 'author')
    const bot = points(
      [root(1), reply(2, 1, { login: 'acme[bot]', isBot: true })],
      [review()],
      'riley',
      'acme[bot]',
    )
    assert.equal(bot[0]?.by, 'author')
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

  it('tells files apart that have the same title, and takes two candidates as not answered', () => {
    const two = [kept(), kept({ id: 'F2', file: 'src/charge.ts', severity: 'minor' })]
    const found = points([root(1), reply(2, 1)], [review(two)])
    assert.deepEqual(
      found.map((p) => [p.path, p.severity]),
      [['src/refund.ts', 'major']],
    )
    for (const second of [kept({ id: 'F2' }), kept({ id: 'F2', category: 'security' })]) {
      assert.deepEqual(points([root(1), reply(2, 1)], [review([kept(), second])]), [])
    }
  })

  it('leaves out a finding that never had a comment or has a severity this version does not know', () => {
    const outside = kept({ outside: { exists: true } })
    assert.deepEqual(points([root(1), reply(2, 1)], [review([outside])]), [])
    const unknown = kept({ severity: 'grave' })
    assert.deepEqual(points([root(1), reply(2, 1)], [review([unknown])]), [])
  })

  it('reads a thread against the review it was posted in, not another one', () => {
    const older = review([kept({ text: 'An older title\n.' })], 800)
    assert.deepEqual(points([root(1, { reviewId: 800 }), reply(2, 1)], [review(), older]), [])
    assert.deepEqual(postedReviewIds([review(), older, review([], null)]), new Set([900, 800]))
  })

  it('makes one point of two threads on one problem: the higher severity, the newest answer first', () => {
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
    assert.equal(found.length, 1)
    assert.deepEqual(
      [found[0]?.severity, found[0]?.threadUrlIds, found[0]?.by],
      ['blocker', [3, 1], 'member'],
    )
  })

  it('uses the newest answered threads only, and links only a few of one point', () => {
    const titles = Array.from({ length: MAX_ANSWERED_THREADS + 20 }, (_, i) => `Point ${i}`)
    const findings = titles.map((title, i) => kept({ id: `F${i}`, text: `${title}\n.` }))
    const comments = titles.flatMap((title, i) => [
      root(10 * i + 1, { firstLine: `**major: ${title}**` }),
      reply(10 * i + 2, 10 * i + 1, { at: i }),
    ])
    const found = points(comments, [review(findings)])
    assert.equal(found.length, MAX_ANSWERED_THREADS)
    assert.ok(found.every((p) => Number(p.key.split(' ').at(-1)) >= 20))
    const many = Array.from({ length: 9 }, (_, i) => [
      root(10 * i + 1),
      reply(10 * i + 2, 10 * i + 1),
    ])
    assert.equal(points(many.flat())[0]?.threadUrlIds.length, MAX_LINKS)
  })

  it('counts a comment listed twice once, as when one is posted between two pages', () => {
    const found = points([reply(2, 1), root(1), root(1), reply(2, 1)])
    assert.deepEqual(found[0]?.threadUrlIds, [1])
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
    assert.deepEqual(found[0]?.threadUrlIds, [1])
    assert.ok(!/sam|riley|private/.test(JSON.stringify(found)))
  })

  it('reads 5,000 comments in bounded work', () => {
    const comments = Array.from({ length: 2500 }, (_, i) => [
      root(2 * i + 1),
      reply(2 * i + 2, 2 * i + 1),
    ]).flat()
    const found = points(comments)
    assert.equal(found.length, 1)
    assert.equal(found[0]?.threadUrlIds.length, MAX_LINKS)
  })
})

describe('whether a finding repeats an answered point', () => {
  it('does when it is the same, no more severe, and can wait', () => {
    const answered = answeredAt('major')
    assert.ok(repeatsAnswered(present(), answered))
    assert.ok(repeatsAnswered(present({ severity: 'nit' }), answered))
    assert.ok(repeatsAnswered(present({ title: 'a retried refund pays twice.' }), answered))
    assert.deepEqual(answeredFor(present(), answered)?.threadUrlIds, [1])
  })

  it('follows a renamed file by its former name', () => {
    const answered = answeredAt('major')
    const moved = present({ path: 'src/money/refund.ts' })
    assert.ok(!repeatsAnswered(moved, answered))
    assert.ok(repeatsAnswered({ ...moved, previousPath: 'src/refund.ts' }, answered))
  })

  it('does not when anything about it differs', () => {
    const answered = answeredAt('major')
    for (const extra of [
      { severity: 'blocker' },
      { severity: 'grave' as Severity },
      { fixFirst: true },
      { fixFirst: undefined as unknown as boolean },
      { title: 'A refund is paid twice' },
      { category: 'security' },
      { path: 'src/charge.ts' },
    ] satisfies Partial<PresentFinding>[]) {
      assert.ok(!repeatsAnswered(present(extra), answered), JSON.stringify(extra))
    }
    assert.ok(!repeatsAnswered(present(), []))
  })

  it('is never true for a finding that is more severe or must be fixed, over seeded cases', () => {
    let seed = 7
    const pick = <T>(of: readonly T[]): T => {
      seed = (seed * 48271) % 2147483647
      return of[seed % of.length] as T
    }
    const titles = [TITLE, 'Another', ''] as const
    const paths = ['src/refund.ts', 'src/charge.ts'] as const
    const categories = ['correctness', 'security'] as const
    let repeats = 0
    for (let n = 0; n < 4000; n++) {
      const path = pick(paths)
      const title = pick(titles)
      const answered = points(
        [root(1, { firstLine: `**minor: ${title}**`, path }), reply(2, 1)],
        [
          review([
            kept({
              severity: pick(SEVERITIES),
              file: path,
              category: pick(categories),
              text: `${title}\n.`,
            }),
          ]),
        ],
      )
      const finding = present({
        severity: pick(SEVERITIES),
        fixFirst: pick([true, false]),
        path: pick(paths),
        category: pick(categories),
        title: pick(titles),
      })
      if (!repeatsAnswered(finding, answered)) continue
      repeats++
      const point = answeredFor(finding, answered) as AnsweredPoint
      assert.equal(finding.fixFirst, false)
      assert.ok(SEVERITIES.indexOf(finding.severity) <= SEVERITIES.indexOf(point.severity))
    }
    assert.ok(repeats > 50, `the cases reach a repeat (${repeats})`)
  })
})
