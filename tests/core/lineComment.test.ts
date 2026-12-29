// The comment on a finding's line, case by case, as `publish` hands it to GitHub. Every case has its golden file in
// tests/fixtures/line-comments/. `UPDATE_GOLDEN=1` writes the files again.

import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import type { Finding } from '../../src/core/findings.js'
import { LIMITS, scrubText } from '../../src/core/findings.js'
import { asCleanedFinding, publish } from '../../src/core/publisher.js'
import type { DraftInput, PublishFindings, PublishInput } from '../../src/core/publisher.js'
import { lineComment, titleInComment } from '../../src/core/reviewText.js'
import type {
  CreatePendingReview,
  ReviewComment,
  ReviewWriter,
} from '../../src/core/review-writer-types.js'
import { finding } from '../findingFixtures.js'
import { renderGfm } from '../gfm.js'

const HEAD = `af2655d${'c'.repeat(33)}`

const clean = (id: string, over: Partial<Finding> = {}) => {
  const made = asCleanedFinding(finding(id, over))
  assert.ok(made !== null, `finding ${id} should be accepted`)
  return made
}

const TWICE: Partial<Finding> = {
  severity: 'major',
  path: 'src/billing/refund.ts',
  line: 42,
  title: 'A retried refund pays the customer twice',
  body: 'When the bank call times out, the queue tries again. The refund id is saved only after the call, so nothing stops the second payment.',
  fix: 'Save an idempotency key first and pass it to the bank.',
}
const NEGATIVE: Partial<Finding> = {
  severity: 'minor',
  path: 'src/billing/refund.ts',
  line: 61,
  // a name from code is stored as the cleaner writes it
  title: '\\`amount\\_cents\\` can be negative',
  body: 'The form checks the amount, the route does not, so another client can send a refund of -500 cents.',
  fix: 'Refuse amounts below 1 in the schema.',
}

type Posted = { comments: readonly ReviewComment[]; body: string }

async function posted(
  findings: Partial<PublishFindings>,
  over: Partial<DraftInput> = {},
): Promise<Posted> {
  const creates: CreatePendingReview[] = []
  const writer = {
    createPendingReview: (input: CreatePendingReview) => {
      creates.push(input)
      return Promise.resolve({ ok: true, reviewId: 1 })
    },
  } as unknown as ReviewWriter
  const input: DraftInput = {
    decision: { kind: 'draft', reason: 'gate_revise' },
    reviewedHead: HEAD,
    job: { repo: 'acme/shop', number: 12, head: HEAD },
    findings: { blocking: [], questions: [], dropped: [], nits: [], ...findings },
    lensesRan: ['correctness'],
    changedFiles: 3,
    notOpened: [],
    deleted: [],
    binary: [],
    stateNotes: [],
    ownerLogin: 'riley',
    viewerLogin: 'riley',
    readPull: () =>
      Promise.resolve({
        repo: 'acme/shop',
        number: 12,
        state: 'open',
        merged: false,
        draft: false,
        headSha: HEAD,
        labels: [],
        author: { login: 'sam', isBot: false },
        requestedUsers: ['riley'],
        requestedTeamIds: [],
        repositoryId: '5001',
      }),
    writer,
    ...over,
  }
  await publish(input as PublishInput)
  const made = creates[0]
  assert.ok(made !== undefined, 'a review was written')
  return { comments: made.comments, body: made.body }
}

const GOLDEN = join(process.cwd(), 'tests/fixtures/line-comments')

function golden(name: string, text: string): void {
  const file = join(GOLDEN, `${name}.md`)
  if (process.env.UPDATE_GOLDEN === '1') writeFileSync(file, `${text}\n`)
  assert.equal(`${text}\n`, readFileSync(file, 'utf8'))
}

const only = async (
  one: Partial<Finding>,
  findings: Partial<PublishFindings> = {},
  over: Partial<DraftInput> = {},
): Promise<string> => {
  const made = clean('b1', one)
  const review = await posted({ blocking: [made], fixFirst: [], ...findings }, over)
  assert.equal(review.comments.length, 1)
  return review.comments[0]?.body ?? ''
}

const FIRST = { fixFirst: ['b1'] }

const withoutFix = (one: Partial<Finding>): Partial<Finding> => {
  const rest = { ...one }
  delete rest.fix
  return rest
}

/** The comments of a posted Comment, on a pull request that is open or was merged meanwhile. */
async function commented(
  findings: Partial<PublishFindings>,
  over: Record<string, unknown> = {},
  state: 'open' | 'merged' = 'open',
): Promise<readonly ReviewComment[]> {
  const comments: ReviewComment[] = []
  const writer = {
    createPendingReview: () => Promise.reject(new Error('a Comment was decided')),
    createCommentReview: (input: CreatePendingReview) => {
      comments.push(...input.comments)
      return Promise.resolve({ ok: true, reviewId: 2 })
    },
  } as unknown as ReviewWriter
  const input = {
    decision: { kind: 'comment', reason: 'findings' },
    reviewedHead: HEAD,
    job: { repo: 'acme/shop', number: 12, head: HEAD },
    findings: { blocking: [], questions: [], dropped: [], nits: [], ...findings },
    lensesRan: ['correctness'],
    changedFiles: 3,
    notOpened: [],
    deleted: [],
    binary: [],
    stateNotes: [],
    ownerLogin: 'riley',
    viewerLogin: 'riley',
    readPull: () =>
      Promise.resolve({
        repo: 'acme/shop',
        number: 12,
        state: state === 'open' ? 'open' : 'closed',
        merged: state === 'merged',
        draft: false,
        headSha: HEAD,
        labels: [],
        author: { login: 'sam', isBot: false },
        requestedUsers: state === 'open' ? ['riley'] : [],
        requestedTeamIds: [],
        repositoryId: '5001',
      }),
    writer,
    beforeSubmit: () => Promise.resolve(null),
    lookUpPosted: () => Promise.resolve(null),
    ...over,
  }
  await publish(input as unknown as PublishInput)
  return comments
}

describe('the comment on a line, case by case', () => {
  it('has to be fixed first', async () => {
    golden('must-fix', await only(TWICE, FIRST))
  })

  it('can wait', async () => {
    golden('can-wait', await only(NEGATIVE))
  })

  it('has no fix', async () => {
    golden('without-a-fix', await only(withoutFix(NEGATIVE)))
  })

  it('names two other places and counts the rest', async () => {
    const folded = {
      b1: [77, 90, 93, 99].map((line) => clean(`m${line}`, { ...TWICE, line })),
    }
    golden('other-places', await only(TWICE, { ...FIRST, folded }))
  })

  it('carries its diagram, and leaves it out with diagrams off', async () => {
    const drawn = { ...TWICE, diagram: 'queue -> bank\nqueue -> bank' }
    golden('with-a-diagram', await only(drawn, FIRST))
    const review = await posted(
      { blocking: [clean('b1', drawn)], fixFirst: ['b1'] },
      { diagrams: false },
    )
    // a draft always has its diagram
    assert.match(review.comments[0]?.body ?? '', /queue -> bank/)
  })

  it('writes no suggestion', async () => {
    const text = await only({ ...TWICE, suggestion: 'const key = newKey()' }, FIRST)
    golden('with-a-suggestion', text)
  })

  it('says neither where the owner does not have PRowlet say what to fix first', async () => {
    golden('not-ranked', await only(TWICE, FIRST, { fixFirst: false }))
  })

  it('says what to fix first on a merged pull request', async () => {
    const findings = { blocking: [clean('b1', TWICE)], fixFirst: ['b1'] }
    const comments = await commented(findings, {}, 'merged')
    golden('merged', comments[0]?.body ?? '')
  })

  const NIT: Partial<Finding> = {
    severity: 'nit',
    path: 'src/billing/refund.ts',
    line: 88,
    title: 'The log line names the wrong amount',
    body: 'It logs the request amount. The stored one differs after rounding.',
    fix: 'Log the stored amount.',
  }

  it('keeps a posted nit to one sentence, with a yellow sign', async () => {
    const comments = await commented(
      { nits: [clean('n1', NIT)] },
      { foldNits: false, nitDetail: 'short' },
    )
    golden('nit', comments[0]?.body ?? '')
  })

  it('writes a nit in full in a private draft', async () => {
    const review = await posted({ nits: [clean('n1', NIT)] })
    golden('nit-in-a-draft', review.comments[0]?.body ?? '')
  })

  it('writes hostile words as text', async () => {
    const hostile = 'ping @mallory see #123 <img src=x> [click](https://evil.example) <!-- x'
    const scrubbed = (kind: 'line' | 'prose'): string => scrubText(hostile, kind)?.text ?? ''
    const text = await only(
      { ...TWICE, title: scrubbed('line'), body: scrubbed('prose'), fix: scrubbed('line') },
      FIRST,
    )
    golden('hostile', text)
    const html = renderGfm(text)
    assert.doesNotMatch(html, /<img|href="https:\/\/evil|class="mention"/)
    assert.ok(!text.includes('<!--'))
  })
})

describe('the comment’s own guard', () => {
  it('opens no HTML comment, whatever the words it is given hold', () => {
    const raw = '<!-- prowlet'
    const text = lineComment(
      { title: raw, path: 'a.ts', line: 1, endLine: null, text: raw, fix: raw, onLine: false },
      'fix',
      { repo: 'acme/shop', head: HEAD, read: { total: 0, inFull: 0, diffOnly: [] } },
      ['a.ts'],
    )
    assert.ok(!text.includes('<!--'), text)
  })
})

describe('a fix that does not hold up', () => {
  it('is left out, never the finding', () => {
    for (const fix of ['see <img>', 'x'.repeat(LIMITS.fix + 1), '', 'two\nlines', 7]) {
      const made = asCleanedFinding(finding('b1', { fix: fix as string }))
      assert.ok(made !== null, String(fix))
      assert.equal(made.fix, undefined, String(fix))
    }
    assert.equal(clean('b1', { fix: 'Save the key first.' }).fix, 'Save the key first.')
  })
})

describe('a finding without a comment on its line', () => {
  it('says the same in the review, the fix included', async () => {
    const general = clean('b1', { ...TWICE, anchor: 'general' })
    const review = await posted({ blocking: [general], fixFirst: ['b1'] })
    assert.equal(review.comments.length, 0)
    assert.match(
      review.body,
      /\n {3}When the bank call times out.*\n\n {3}\*\*What would fix it:\*\* Save an idempotency key first/,
    )
  })
})

describe('the title read back out of a comment', () => {
  it('is the title of a comment written now', async () => {
    for (const [one, extra] of [
      [TWICE, FIRST],
      [NEGATIVE, {}],
    ] as const) {
      assert.equal(titleInComment(await only(one, extra)), one.title)
    }
    const unranked = await only(TWICE, FIRST, { fixFirst: false })
    assert.equal(titleInComment(unranked), TWICE.title)
  })

  it('is the title of a comment as versions up to beta 25 wrote it', () => {
    for (const first of [
      '**major: A title**',
      '**blocker, fix before merging: A title**',
      '**minor, fix first: A title**',
      '**nit: A title**',
    ]) {
      assert.equal(titleInComment(`${first}\n\nThe body.`), 'A title', first)
      assert.equal(titleInComment(`${first}\r\n\r\nThe body.`), 'A title', first)
    }
  })

  it('is null for anything else, and nothing makes it throw', () => {
    for (const other of [
      '',
      'Looks good to me',
      '**Note:** read this',
      '🔴 broken',
      'text\n🔴 **not the first line**',
      undefined,
      null,
      7,
      {},
    ]) {
      assert.equal(titleInComment(other), null, String(other))
    }
  })
})
