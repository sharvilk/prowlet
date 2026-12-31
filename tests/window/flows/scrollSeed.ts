// A day with more of everything than any window shows at once, so that every screen has something to scroll: the
// flows' own seed with many invented rows around it, a pull request with a very long review, and a long conversation.

import { NEEDS_YOU_SUMMARIES } from '../../../src/core/publication-policy.js'
import type { ProfilePort } from '../../../src/core/ports.js'
import type { KeptFinding, WatchStore } from '../../../src/core/watch-ports.js'
import { storedTurn } from './asks.js'
import { entry, seedNotes } from './notes.js'
import { seed, seedRequests } from './seed.js'
import { DAY, MIN, headOf, seedSteps } from './seedSteps.js'
import type { Spec } from './seedSteps.js'

const REPOS = ['acme/api', 'acme/web', 'acme/shop_api', 'acme/billing']
const PEOPLE = ['riley', 'sam-r', 'noor', 'kai-m', 'ola-p']
const TITLES = [
  'Retry refunds that time out',
  'Keep the cart after sign-in',
  'Number invoices by year',
  'Page the orders export',
  'Round tax on each line',
  'Cache the price list for a minute',
  'Send one receipt for each order',
  'Read the stock report in pages',
]

/** The pull requests the scroll checks open. `asked` is the long one that needs its owner. */
export const SCROLL_PULLS = {
  asked: { repo: 'acme/api', number: 1001 },
  draft: { repo: 'acme/api', number: 1002 },
  questions: { repo: 'acme/api', number: 1003 },
  files: { repo: 'acme/api', number: 1004 },
}

export const SCROLL_DRAFTS = [
  SCROLL_PULLS.draft,
  ...[101, 102, 103, 104, 105, 106].map((number) => ({ repo: 'acme/api', number })),
]

type Severity = 'blocker' | 'major' | 'minor' | 'nit'

const finding = (
  i: number,
  severity: Severity,
  unsure: boolean,
  outside?: KeptFinding['outside'],
): KeptFinding => ({
  id: `F${i}`,
  severity,
  category: 'correctness',
  file: outside === undefined ? `src/orders/step${i % 9}.ts` : `tests/orders/step${i}.test.ts`,
  line: outside === undefined ? 10 + i : null,
  endLine: null,
  text: `${TITLES[i % TITLES.length]}: case ${i} is not covered\nThe second call sends the same request again with a new key, so the provider treats it as another one. Number ${i}.`,
  fix: 'Make the key from the record id, so that every try sends the same one.',
  // an unsure one is not kept: the write-up asks it as a question
  kept: !unsure,
  lens: 'correctness',
  verdict: unsure ? 'unsure' : 'confirmed',
  ...(outside === undefined ? {} : { outside }),
})

const many = (from: number, n: number, severity: Severity, unsure = false): KeptFinding[] =>
  Array.from({ length: n }, (_, k) => finding(from + k, severity, unsure))

/** 8 questions rated major, 43 rated minor, 20 minors and 23 nits: no major among the findings. */
const QUESTIONS_REVIEW = [
  ...many(1, 8, 'major', true),
  ...many(9, 43, 'minor', true),
  ...many(52, 19, 'minor'),
  finding(71, 'minor', false, { exists: false }),
  ...many(72, 23, 'nit'),
]

const MIXED_REVIEW = [
  ...many(1, 2, 'blocker'),
  ...many(3, 3, 'major'),
  ...many(6, 4, 'major', true),
  finding(10, 'minor', false, { exists: false }),
  finding(11, 'minor', false, { exists: true }),
  finding(12, 'minor', false, { exists: false, folder: true }),
  ...many(13, 8, 'minor'),
  ...many(21, 6, 'nit'),
]

export async function seedScroll(
  store: WatchStore,
  profile: ProfilePort,
  now: number,
): Promise<void> {
  const { enqueue, draft, needsYou, finished, claim, notice } = seedSteps(store, now)
  const spec = (n: number, ageMin: number): Spec => ({
    n,
    repo: REPOS[n % REPOS.length]!,
    title: TITLES[n % TITLES.length]!,
    author: PEOPLE[n % PEOPLE.length]!,
    ageMin,
  })
  // before the flows' own seed: it leaves a job in the queue, which a claim here would take
  let n = 2000
  for (let i = 0; i < 24; i++) {
    const severity = (['blocker', 'major', 'minor'] as const)[i % 3]!
    draft(spec(n++, 60 + i * 11), [finding(1, severity, false)])
  }
  const reasons = Object.values(NEEDS_YOU_SUMMARIES)
  for (let i = 0; i < 14; i++) needsYou(spec(n++, 70 + i * 13), reasons[i % 3]!)
  for (let i = 0; i < 18; i++) finished(spec(n++, 3 + i * 17), 'approved', 'approved', null)
  for (let i = 0; i < 18; i++)
    finished(spec(n++, 4 + i * 19), 'posted', 'posted', null, [finding(1, 'minor', false)])
  for (let i = 0; i < 16; i++) finished(spec(n++, 5 + i * 23), 'no_findings', null, null)
  for (let i = 0; i < 16; i++) {
    const s = spec(n++, 6 + i * 29)
    enqueue(s)
    const id = claim(s)
    const why = 'the review ran out of time'
    store.finish(
      id,
      'failed',
      now - s.ageMin * MIN,
      0,
      false,
      notice(s, id, { kind: 'failed', summary: why }),
      undefined,
      why,
    )
  }
  needsYou(
    {
      ...SCROLL_PULLS.asked,
      n: 1001,
      title: 'Retry refunds that time out',
      author: 'riley',
      ageMin: 52,
    },
    NEEDS_YOU_SUMMARIES.sensitive_files,
    QUESTIONS_REVIEW,
  )
  // enough files read that the side column's list is far higher than any window here
  needsYou(
    {
      ...SCROLL_PULLS.files,
      n: 1004,
      title: 'Move the order steps into their own files',
      author: 'riley',
      ageMin: 53,
      coverage: {
        readInFull: Array.from({ length: 45 }, (_, i) => `src/orders/steps/step${i}.ts`),
        diffOnly: [],
        deleted: [],
        binary: [],
      },
    },
    NEEDS_YOU_SUMMARIES.sensitive_files,
    MIXED_REVIEW,
  )
  draft(
    { repo: 'acme/api', n: 1002, title: 'Keep the cart after sign-in', author: 'noor', ageMin: 41 },
    MIXED_REVIEW,
  )

  await seed(store, now)
  seedRequests(store, now)
  await seedNotes(profile, store, now)

  for (let i = 0; i < 45; i++)
    enqueue({ ...spec(3000 + i, 500 + i * 90), source: 'search' }, 'backlog')
  for (let i = 0; i < 14; i++) enqueue(spec(4000 + i, 2 + i))

  for (let i = 0; i < 90; i++) {
    const number = 2000 + i
    store.addEvent(
      {
        kind: 'review_done',
        repo: REPOS[number % REPOS.length]!,
        number,
        headSha: headOf(number),
        detail: `review done: ${i % 7} findings; posted a Comment review as review ${number}; large pull request, planned as a change in several parts`,
      },
      now - (i + 2) * 9 * MIN,
    )
  }
  for (let i = 0; i < 110; i++) {
    store.recordUsage(
      { jobId: 20_000 + i, repo: REPOS[i % REPOS.length]!, number: 2000 + i, outcome: 'done' },
      [
        {
          pass: 'correctness',
          usage: {
            inputTokens: 900,
            outputTokens: 300,
            cacheReadTokens: 2000,
            cacheWriteTokens: 100,
            costUsd: 0.4,
            turns: 4,
            durationMs: 61_000,
            apiDurationMs: 55_000,
            models: [],
          },
        },
      ],
      now - (i % 20) * DAY - i * MIN,
    )
  }
  const notes = Array.from({ length: 30 }, (_, i) =>
    entry(
      `m-d${String(i).padStart(7, '0')}`,
      `${TITLES[i % TITLES.length]}: this is deliberate here, number ${i + 1}. Do not ask for it to change.`,
      (i % 27) + 1,
    ),
  )
  await profile.write('repos/acme__api.md', `repo: acme/api\n\n${notes.join('\n')}`)
  for (let i = 0; i < 6; i++) {
    await profile.write(
      `repos/acme__lib${i}.md`,
      `repo: acme/lib${i}\n\n${entry(`m-e${String(i).padStart(7, '0')}`, 'Generated files are not reviewed.', 3)}`,
    )
  }

  for (let i = 0; i < 12; i++) {
    storedTurn(store, 1001, {
      question: `${i + 1}. Why can the same refund be paid twice, and what would a test of it look like?`,
      answer:
        'Each retry makes a new key, so the provider cannot see that it is the same refund.\n\n' +
        'The key is made in src/orders/step1.ts. Making it from the refund id would fix it. '.repeat(
          3,
        ),
      sources: [{ kind: 'file', path: 'src/orders/step1.ts', line: 48 }],
      askedAt: now - (130 - i * 10) * MIN,
    })
  }
}
