// The store the pictures of the window are taken over: one good day of invented work (acme, invented people and
// titles), so that the first thing a reader of the documents sees looks like a real day. Times are relative to the
// moment of seeding; the harness's zone makes that about noon.

import { keyOfKept } from '../../../src/core/earlierFindings.js'
import { REQUEST_PREFIX } from '../../../src/core/notifications.js'
import { NEEDS_YOU_SUMMARIES } from '../../../src/core/publication-policy.js'
import type { ProfilePort } from '../../../src/core/ports.js'
import { NO_USAGE } from '../../../src/core/usage.js'
import type { PassUsage } from '../../../src/core/usage.js'
import { localDay, startOfLocalDay } from '../../../src/core/zonedTime.js'
import type { KeptFinding, NewReviewRecord, WatchStore } from '../../../src/core/watch-ports.js'
import { storedTurn } from './asks.js'
import { entry } from './notes.js'
import { harnessZone } from './seed.js'
import { DAY, HOUR, ME, MIN, headOf, seedSteps } from './seedSteps.js'
import type { Spec } from './seedSteps.js'

const SHOP = 'acme/shop_api'
const WEB = 'acme/web'
const BILLING = 'acme/billing'
const MODEL = 'claude-sonnet-5-6'

/** The pull requests the pictures open, and those with a private draft the fake GitHub must know. */
export const PICTURED = {
  needsYou: { repo: SHOP, number: 482 },
  approved: { repo: SHOP, number: 479 },
}
export const DRAFTS = [PICTURED.needsYou, { repo: WEB, number: 318 }]

const finding = (
  id: string,
  severity: 'blocker' | 'major' | 'minor' | 'nit',
  file: string,
  line: number,
  title: string,
  body: string,
  fix: string,
): KeptFinding => ({
  id,
  severity,
  category: 'correctness',
  file,
  line,
  endLine: null,
  text: `${title}\n${body}`,
  fix,
  kept: true,
  lens: 'correctness',
  verdict: 'confirmed',
})

const REFUND = [
  finding(
    'F1',
    'blocker',
    'src/refunds/retry.ts',
    48,
    'A refund that timed out can be paid twice',
    'The retry sends the refund again with a new idempotency key. The payment provider treats it as a second refund.',
    'Make the key from the refund id, so that every try sends the same one.',
  ),
  finding(
    'F2',
    'major',
    'src/refunds/retry.ts',
    71,
    'The retry never gives up',
    'A refund the provider rejects is queued again at once. One bad card keeps a worker busy for good.',
    'Stop after five tries and mark the refund for a person to look at.',
  ),
]

const SIGN_IN = [
  finding(
    'F1',
    'major',
    'src/auth/emailLink.ts',
    33,
    'A sign-in link works more than once',
    'The token is checked but never marked as used. Anyone who sees the mail later can sign in.',
    'Delete the token in the same step that reads it.',
  ),
]

const CART = [
  finding(
    'F1',
    'blocker',
    'src/cart/merge.ts',
    27,
    'Signing in empties the saved cart',
    'The guest cart replaces the saved one even when it is empty. A returning buyer loses every item.',
    'Merge the two carts and skip the replace when the guest cart is empty.',
  ),
]

const STOCK = [
  finding(
    'F1',
    'minor',
    'src/reports/stock.ts',
    54,
    'The stream is not closed on an error',
    'A failed query leaves the response open. The client waits until its own timeout.',
    'Close the response in a finally block.',
  ),
]

const NUMBERING = [
  finding(
    'F1',
    'major',
    'db/migrations/041_invoice_year.sql',
    8,
    'Old invoices get new numbers',
    'The update has no date condition. Invoices already sent would no longer match their copies.',
    'Renumber only the invoices made after the change.',
  ),
]

const PRICES = [
  finding(
    'F1',
    'nit',
    'src/prices/cache.ts',
    12,
    'The lifetime is written as a bare number',
    'The sixty seconds appear twice. A change could miss one of them.',
    'Name the lifetime once and use the name in both places.',
  ),
]

/** A run's passes: the whole cost and time split over what a review does. */
const passesOf = (cost: number, minutes: number): PassUsage[] =>
  (
    [
      ['diagnosis', 0.08],
      ['trace', 0.34],
      ['correctness', 0.3],
      ['security', 0.16],
      ['intent', 0.12],
    ] as const
  ).map(([pass, share]) => {
    const figures = {
      inputTokens: Math.round(9000 * cost * share),
      outputTokens: Math.round(2600 * cost * share),
      cacheReadTokens: Math.round(41_000 * cost * share),
      cacheWriteTokens: Math.round(5200 * cost * share),
      costUsd: Math.round(cost * share * 100) / 100,
    }
    return {
      pass,
      usage: {
        ...NO_USAGE,
        ...figures,
        turns: 6,
        durationMs: Math.round(minutes * MIN * share),
        apiDurationMs: Math.round(minutes * MIN * share * 0.9),
        models: [{ model: MODEL, ...figures }],
      },
    }
  })

type Reviewed = Spec & { costUsd: number; tookMin: number }

const reviewed = (
  repo: string,
  n: number,
  title: string,
  author: string,
  ageMin: number,
  tookMin: number,
  costUsd: number,
  findings: KeptFinding[] = [],
): Reviewed => {
  const coverage: NewReviewRecord['coverage'] = {
    readInFull: [...new Set(findings.map((f) => f.file)), `src/index.ts`],
    diffOnly: ['package.json'],
    deleted: [],
    binary: [],
  }
  return {
    repo,
    n,
    title,
    author,
    ageMin,
    tookMin,
    costUsd,
    waitedMin: 1 + (n % 3),
    model: MODEL,
    passes: passesOf(costUsd, tookMin),
    coverage,
    lenses: [
      { lens: 'trace', ran: true, findings: 0, why: null },
      { lens: 'correctness', ran: true, findings: findings.length, why: null },
      { lens: 'security', ran: true, findings: 0, why: null },
      { lens: 'intent', ran: true, findings: 0, why: null },
    ],
  }
}

const NOTES = [
  'Money is kept in whole cents; a float anywhere near an amount is a bug.',
  'Migrations are applied by hand before the code deploys.',
  'The orders export is slow on purpose: it reads the replica in pages of 500.',
  'Routes under /v1 stay until the mobile app stops calling them.',
]

export async function seedPictures(
  store: WatchStore,
  profile: ProfilePort,
  now: number,
): Promise<void> {
  const { enqueue, claim, draft, needsYou, finished } = seedSteps(store, now)

  // Usage over the 20 days before today: a few reviews on a working day, next to none at a weekend.
  const zone = harnessZone(now)
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short' })
  const perDay = [5, 4, 6, 3, 5, 4, 7, 4, 5, 3, 6, 5]
  const costs = [1.4, 2.6, 0.9, 3.8, 1.7, 2.1, 4.9, 1.1, 2.9, 0.8, 5.6, 1.9]
  let job = 9000
  for (let back = 1; back < 20; back++) {
    const day = weekday.format(now - back * DAY)
    const count = day === 'Sun' ? 0 : day === 'Sat' ? 1 : (perDay[back % perDay.length] ?? 4)
    for (let i = 0; i < count; i++) {
      job++
      const cost = costs[job % costs.length] ?? 2
      store.recordUsage(
        { jobId: job, repo: [SHOP, WEB, BILLING][job % 3]!, number: job - 8700, outcome: 'done' },
        passesOf(cost, 3 + (job % 7)),
        now - back * DAY - i * 40 * MIN,
      )
    }
  }

  // Finished today.
  finished(
    reviewed(SHOP, 479, 'Cache the price list for a minute', 'sam', 34, 4, 1.35, PRICES),
    'approved',
    'approved',
    null,
    PRICES,
  )
  finished(
    reviewed(WEB, 316, 'Fix the date on receipts', 'noor', 78, 3, 0.86),
    'approved',
    'approved',
    null,
  )
  finished(
    reviewed(BILLING, 95, 'Rename the plan columns', 'kai', 118, 5, 1.62),
    'no_findings',
    'approved',
    null,
  )
  finished(
    reviewed(SHOP, 476, 'Stream the stock report', 'riley', 152, 6, 2.18, STOCK),
    'posted',
    'posted',
    null,
    STOCK,
  )
  {
    // changes asked: the request stands, resting on the blocker
    const spec = reviewed(WEB, 312, 'Keep the cart after sign-in', 'riley', 96, 8, 3.42, CART)
    const jobId = finished(spec, 'posted', 'posted', `${REQUEST_PREFIX}1 blocker.`, CART)
    const at = now - spec.ageMin * MIN
    store.logChangeRequest({
      jobId,
      repo: WEB,
      number: spec.n,
      headSha: headOf(spec.n),
      repositoryId: '5001',
      now: at,
      findingKeys: CART.map(keyOfKept),
    })
    store.recordChangeRequest(jobId, 7000 + spec.n, at)
  }

  finished(
    reviewed(WEB, 320, 'Show the order total', 'noor', 2, 3, 1.18),
    'approved',
    'approved',
    null,
  )

  // Waiting on the owner.
  const big = reviewed(SHOP, 482, 'Retry refunds that time out', 'riley', 52, 9, 4.27, REFUND)
  draft(big, REFUND)
  draft(reviewed(WEB, 318, 'Add a sign-in link by email', 'sam', 27, 6, 2.54, SIGN_IN), SIGN_IN)
  needsYou(
    reviewed(BILLING, 97, 'Number invoices by year', 'noor', 64, 2, 0.92, NUMBERING),
    NEEDS_YOU_SUMMARIES.sensitive_files,
    NUMBERING,
  )

  // One review running, two in line.
  const running: Spec = {
    repo: WEB,
    n: 324,
    title: 'Add a dark theme',
    author: 'kai',
    ageMin: 0,
    tookMin: 5,
    passes: [],
  }
  enqueue(running)
  claim(running)
  enqueue({ repo: SHOP, n: 488, title: 'Page the orders export', author: 'noor', ageMin: 3 })
  enqueue({ repo: BILLING, n: 99, title: 'Round tax on each line', author: 'riley', ageMin: 1 })

  const startedToday = Object.values(store.countReviewsEndedSince(startOfLocalDay(now, zone)))
  store.addReviews(
    localDay(now, zone),
    startedToday.reduce((sum, n) => sum + n, 1),
  )

  store.noteHeadSeen(SHOP, 479, headOf(479), now - 5 * MIN, 'merged')
  for (const row of store.listUnsent(now + HOUR, 1000)) store.markSent(row.id, row.createdAt)
  store.patchState({
    login: ME,
    lastPassAt: now - 2 * MIN,
    lastReview: { at: now - 27 * MIN, dry: false },
  })

  storedTurn(store, 482, {
    repo: SHOP,
    question: 'Why can the same refund be paid twice?',
    answer:
      'Each retry makes a new idempotency key, so the payment provider cannot see that it is the same refund.\n\n' +
      'The key is made on line 48 of src/refunds/retry.ts. Making it from the refund id would fix it.',
    sources: [
      {
        kind: 'finding',
        id: 'F1',
        title: REFUND[0]!.text.split('\n')[0],
        file: REFUND[0]!.file,
        numbered: true,
      },
      { kind: 'file', path: 'src/refunds/retry.ts', line: 48 },
    ],
    askedAt: now - 21 * MIN,
  })
  storedTurn(store, 482, {
    repo: SHOP,
    question: 'Do the tests cover a timeout?',
    answer:
      'One test covers a single timeout and expects one more try. No test sends a second timeout, so neither the ' +
      'missing limit nor the new key is caught.',
    sources: [{ kind: 'file', path: 'test/refunds/retry.test.ts', line: 22 }],
    askedAt: now - 8 * MIN,
  })

  await profile.write(
    'repos/acme__shop_api.md',
    `repo: ${SHOP}\n\n${NOTES.map((fact, i) => entry(`m-c000000${i}`, fact, 3 + i * 4)).join('\n')}`,
  )
  store.markNotesShown(['m-c0000000', 'm-c0000001', 'm-c0000002'], now - 52 * MIN)
  store.markNotesShown(['m-c0000000', 'm-c0000003'], now - 27 * MIN)
}
