// The synthetic store the flows run over: every kind of item the window draws, all of it made up (acme, invented
// people, invented titles and figures). Times are relative to the moment of seeding, so the page's ages read normally.

import { keyOfKept } from '../../../src/core/earlierFindings.js'
import { droppedSentence, engineReason, failureSentence } from '../../../src/core/history.js'
import { REASON_PREFIX, REQUEST_PREFIX } from '../../../src/core/notifications.js'
import type { NewNotification } from '../../../src/core/notifications.js'
import { NEEDS_YOU_SUMMARIES } from '../../../src/core/publication-policy.js'
import { NO_USAGE } from '../../../src/core/usage.js'
import { localDay, startOfLocalDay } from '../../../src/core/zonedTime.js'
import type { PassUsage } from '../../../src/core/usage.js'
import type { KeptFinding, NewReviewRecord, WatchStore } from '../../../src/core/watch-ports.js'
import { sha } from '../../fixtures/github.js'

export const ME = 'octo-owner'
export const MIN = 60_000
export const HOUR = 60 * MIN
export const DAY = 24 * HOUR

type Severity = 'blocker' | 'major' | 'minor' | 'nit' | 'question'

export type Seeded = {
  /** The pull request numbers by what they are, so a flow can name them. */
  blockerDraft: number
  blockerDraft2: number
  majorDraft: number
  minorDraft: number
  nitDraft: number
  unratedDraft: number
  sensitive: number
  tooBig: number
  disagreed: number
  fork: number
  other: number
  headMoved: number
  approved: number
  noFindings: number
  commented: number
  held: number
  failed: number
  reviewing: number
  queued: number
  backlog: number
  /** Drafts the fake GitHub knows a pending review for, by number. */
  drafts: number[]
}

/** A repository with a long name (invented): it has a waiting item, a finished review and a backlog job. */
export const LONG_REPO = 'acme-payments-platform/settlement-api'

/** Pull requests only the dismiss flows touch: the plain one, the one with two findings of one title, the one a refusal is made on, and the one with ordinary and security findings for "Remember this". */
export const OWN_PULLS = {
  plain: 141,
  siblings: 142,
  stale: 143,
  dismissedOut: 144,
  remember: 145,
}

export const NUMBERS: Seeded = {
  blockerDraft: 101,
  blockerDraft2: 102,
  majorDraft: 103,
  minorDraft: 104,
  nitDraft: 105,
  unratedDraft: 106,
  sensitive: 111,
  tooBig: 112,
  disagreed: 113,
  fork: 114,
  other: 115,
  headMoved: 116,
  approved: 121,
  noFindings: 123,
  commented: 124,
  held: 125,
  failed: 126,
  reviewing: 131,
  queued: 132,
  backlog: 133,
  drafts: [101, 102, 103, 104, 105, 106],
}

/** The head each pull request is at, as the review recorded it. */
export const headOf = (n: number): string => (0x3c5e7a00 + n).toString(16).padEnd(40, '0')
/** The id of the pending review PRowlet left on a draft. */
export const draftIdOf = (n: number): number => 9000 + n

const finding = (
  id: string,
  severity: Severity,
  title: string,
  file: string,
  line: number,
): KeptFinding => ({
  id,
  severity,
  category: 'correctness',
  file,
  line,
  endLine: null,
  text: `${title}\nA longer explanation of ${title.toLowerCase()} for the reviewer to read.`,
  kept: true,
  lens: id.startsWith('s') ? 'security' : 'trace',
  verdict: 'stands',
})

const FINDINGS: Record<number, KeptFinding[]> = {
  101: [
    finding('b1', 'blocker', 'The retry loop never stops', 'src/queue/retry.ts', 41),
    finding('m1', 'major', 'The limit runs after the insert', 'src/queue/limit.ts', 12),
    finding('s1', 'nit', 'A name that says the opposite', 'src/queue/names.ts', 7),
  ],
  102: [finding('b2', 'blocker', 'A missing await drops the error', 'src/jobs/run.ts', 90)],
  103: [finding('m3', 'major', 'The cache key ignores the locale', 'src/cache/key.ts', 18)],
  104: [finding('n4', 'minor', 'A log line prints the whole object', 'src/log/format.ts', 33)],
  105: [finding('n5', 'nit', 'A trailing comma is missing', 'src/util/list.ts', 5)],
  106: [],
  // the pull requests of the dismiss flows: in no list and no count, with a private draft the fake GitHub knows, so
  // dismissing a finding there asks for no review and changes nothing a later flow reads
  141: [
    finding('d1', 'blocker', 'The cursor is never released', 'src/db/cursor.ts', 22),
    finding('d2', 'major', 'The page size ignores the limit', 'src/db/page.ts', 8),
  ],
  // one ordinary finding and one security finding, for "Remember this"
  145: [
    finding('d5', 'blocker', 'The upload retries forever', 'src/upload/retry.ts', 31),
    finding('s5', 'major', 'The token is written to the log', 'src/auth/log.ts', 14),
    finding('d6', 'major', 'The page size is not validated', 'src/upload/page.ts', 9),
  ],
  // two findings with one title in one file and different bodies: dismissing one also reaches the other
  142: [
    finding('d3', 'minor', 'A log line prints the whole object', 'src/log/format.ts', 33),
    {
      ...finding('d4', 'minor', 'A log line prints the whole object', 'src/log/format.ts', 58),
      text: 'A log line prints the whole object\nThe second call site does the same with the request.',
    },
  ],
  // the review read the commit before the author pushed again, so nothing was posted
  116: [
    finding('h1', 'blocker', 'The batch size is never checked', 'src/batch/run.ts', 64),
    finding('h2', 'minor', 'A log line prints the whole request', 'src/batch/log.ts', 12),
    finding('h3', 'nit', 'A name that says the opposite', 'src/batch/names.ts', 3),
    finding('h4', 'minor', 'The timeout is not configurable', 'src/batch/client.ts', 40),
    finding('h5', 'nit', 'A trailing comma is missing', 'src/batch/list.ts', 5),
  ],
  // the verdict said pass while the findings include a blocker
  113: [
    finding(
      'v1',
      'blocker',
      'The migration drops a column that is still read',
      'src/billing/migrate.ts',
      31,
    ),
  ],
  143: [finding('d5', 'major', 'The cache is never cleared', 'src/cache/clear.ts', 14)],
  // one finding stands; the other was dismissed before the review was kept, so the review left it out
  144: [
    finding('x1', 'minor', 'A log line prints the whole object', 'src/log/format.ts', 33),
    finding('x2', 'major', 'The cache is never cleared', 'src/cache/clear.ts', 14),
  ],
}

type Spec = {
  n: number
  repo?: string
  title: string
  author: string
  ageMin: number
  /** How the job was found; a notification when absent. */
  source?: 'notification' | 'search'
}

/**
 * The zone the harness runs the service in: a fixed-offset zone chosen so that it is about noon there when the store is
 * seeded, so the seeded "today" (reviews 3 to 45 minutes old) never crosses the owner's midnight, whatever the hour the
 * harness runs at. `Etc/GMT-N` is N hours EAST of UTC (the sign is inverted).
 */
export function harnessZone(now: number): string {
  const utcHour = new Date(now).getUTCHours()
  const east = 12 - utcHour
  if (east === 0) return 'UTC'
  return `Etc/GMT${east > 0 ? '-' : '+'}${Math.abs(east)}`
}

export async function seed(store: WatchStore, now: number): Promise<void> {
  const checkOf = (spec: Spec) => ({
    repo: spec.repo ?? 'acme/api',
    number: spec.n,
    seenUpdatedAt: null,
    verdict: 'accepted' as const,
    reason: null,
    baseline: false,
    checkedAt: now - spec.ageMin * MIN - 5 * MIN,
    fingerprint: null,
    detail: null,
  })
  const jobOf = (spec: Spec, state: 'queued' | 'backlog') => ({
    repo: spec.repo ?? 'acme/api',
    number: spec.n,
    headSha: headOf(spec.n),
    baseSha: sha(0x9001),
    baseRef: 'main',
    title: spec.title,
    author: spec.author,
    via: 'user' as const,
    state,
    source: spec.source ?? ('notification' as const),
  })
  const enqueue = (spec: Spec, state: 'queued' | 'backlog' = 'queued'): void => {
    store.saveCheck(checkOf(spec), jobOf(spec, state))
  }
  const claim = (spec: Spec): number => {
    const claimed = store.claimNext(now - spec.ageMin * MIN - 4 * MIN)
    if (claimed === undefined || claimed.number !== spec.n)
      throw new Error(`seed: claimed the wrong job for ${spec.n}`)
    // What a row's wait, length and cost are read from: the start in the history and the passes of the run. A start
    // that would fall among the routine checks of 50 to 80 minutes ago is left out, so Activity still lists them as
    // one run; those rows show the unknown wait and length.
    const startedAgo = spec.ageMin + 4
    if (startedAgo < 50 || startedAgo > 80) {
      store.addEvent(
        {
          kind: 'review_started',
          repo: claimed.repo,
          number: claimed.number,
          headSha: claimed.headSha,
          detail: 'review started',
        },
        now - startedAgo * MIN,
      )
    }
    // the big one records its own passes
    if (spec.n !== 101) {
      store.recordUsage(
        { jobId: claimed.id, repo: claimed.repo, number: claimed.number, outcome: 'done' },
        [{ pass: 'correctness', usage: { ...NO_USAGE, costUsd: 0.3, durationMs: 61_000 } }],
        now - spec.ageMin * MIN,
      )
    }
    return claimed.id
  }
  const record = (
    spec: Spec,
    jobId: number,
    findings: KeptFinding[],
    posted: NewReviewRecord['postedKind'],
    reviewId: number | null,
    cost: number,
  ): NewReviewRecord => ({
    jobId,
    repo: spec.repo ?? 'acme/api',
    number: spec.n,
    headSha: headOf(spec.n),
    baseSha: sha(0x9001),
    gate: findings.some((f) => f.severity === 'blocker' || f.severity === 'major')
      ? 'REVISE'
      : 'PASS',
    reasons: [],
    findingsText: findings.map((f) => f.text).join('\n\n'),
    findings,
    draftText: posted === 'nothing' ? null : `Findings for ${spec.title}.`,
    coverage: {
      readInFull: ['src/a.ts', 'src/b.ts'],
      diffOnly: ['src/c.ts'],
      deleted: [],
      binary: [],
      // One pull request was large enough to be reviewed in parts.
      ...(spec.n === 101
        ? {
            big: {
              shape: 'mostly_data',
              byFolder: false,
              groups: 2,
              notReached: ['src/export/totals.ts'],
              notReachedCount: 1,
              inPart: ['src/export/rows.ts'],
              inPartCount: 1,
              skimmed: ['tests/fixtures/orders.json'],
              skimmedCount: 1,
            },
          }
        : {}),
    },
    lenses: [
      { lens: 'trace', ran: true, findings: findings.length, why: null },
      { lens: 'security', ran: true, findings: 0, why: null },
      { lens: 'intent', ran: false, findings: null, why: 'the pull request has no description' },
    ],
    postedKind: posted,
    reviewId,
    model: 'synthetic-model',
    costUsd: cost,
    costPartial: false,
    inputTokens: 1830,
    outputTokens: 640,
    cacheReadTokens: 4100,
    cacheWriteTokens: 270,
    createdAt: now - spec.ageMin * MIN,
  })
  const notice = (spec: Spec, jobId: number, over: Partial<NewNotification>): NewNotification => ({
    kind: 'draft_ready',
    jobId,
    repo: spec.repo ?? 'acme/api',
    number: spec.n,
    headSha: headOf(spec.n),
    title: spec.title,
    summary: null,
    counts: null,
    reviewId: null,
    condition: null,
    episode: null,
    dry: false,
    createdAt: now - spec.ageMin * MIN,
    ...over,
  })
  const counts = (findings: KeptFinding[]): Record<string, number> => {
    const out: Record<string, number> = {}
    for (const f of findings) out[f.severity] = (out[f.severity] ?? 0) + 1
    return out
  }

  const draft = (spec: Spec): void => {
    enqueue(spec)
    const id = claim(spec)
    const findings = FINDINGS[spec.n] ?? []
    store.finish(
      id,
      'done',
      now - spec.ageMin * MIN,
      findings.length,
      false,
      notice(spec, id, {
        kind: 'draft_ready',
        counts: counts(findings),
        reviewId: String(draftIdOf(spec.n)),
      }),
      {
        kind: 'draft',
        reviewId: draftIdOf(spec.n),
        postedHead: headOf(spec.n),
        repositoryId: '5001',
      },
    )
    store.saveReviewRecord(record(spec, id, findings, 'draft', draftIdOf(spec.n), 0.37))
    if (spec.n !== 101) return
    const passes: PassUsage[] = (
      ['diagnosis', 'trace', 'correctness', 'lighter', 'skimmed', 'across'] as const
    ).map((pass) => ({ pass, usage: { ...NO_USAGE, costUsd: 0.05, durationMs: 41_000 } }))
    store.recordUsage(
      { jobId: id, repo: 'acme/api', number: spec.n, outcome: 'done' },
      passes,
      now - spec.ageMin * MIN,
    )
  }
  const needsYou = (spec: Spec, summary: string, findings: KeptFinding[] = []): void => {
    enqueue(spec)
    const id = claim(spec)
    store.finish(
      id,
      'done',
      now - spec.ageMin * MIN,
      0,
      false,
      notice(spec, id, { kind: 'needs_you', summary }),
      { kind: 'needs_you', reviewId: null, postedHead: headOf(spec.n), repositoryId: '5001' },
    )
    if (findings.length > 0)
      store.saveReviewRecord(record(spec, id, findings, 'nothing', null, 0.3))
  }
  const finished = (
    spec: Spec,
    kind: 'approved' | 'no_findings' | 'posted',
    /** What was written on GitHub; null when nothing was. */
    outcomeKind: 'approved' | 'posted' | null,
    summary: string | null,
    findings: KeptFinding[] = [],
  ): void => {
    enqueue(spec)
    const id = claim(spec)
    store.finish(
      id,
      'done',
      now - spec.ageMin * MIN,
      findings.length,
      false,
      notice(spec, id, { kind, summary, counts: findings.length > 0 ? counts(findings) : null }),
      outcomeKind === null
        ? undefined
        : {
            kind: outcomeKind,
            reviewId: 7000 + spec.n,
            postedHead: headOf(spec.n),
            repositoryId: '5001',
          },
    )
    store.saveReviewRecord(
      record(
        spec,
        id,
        findings,
        outcomeKind === null ? 'nothing' : outcomeKind === 'approved' ? 'approval' : 'comment',
        outcomeKind === null ? null : 7000 + spec.n,
        0.21,
      ),
    )
  }

  // Waiting on the owner: drafts with each worst severity (the older first within a group).
  draft({ n: 101, title: 'Add retry to the uploader', author: 'sam-r', ageMin: 300 })
  draft({ n: 102, title: 'Move the job runner to a pool', author: 'kai-m', ageMin: 190 })
  draft({
    n: 103,
    repo: 'acme/web',
    title: 'Cache the settings page',
    author: 'sam-r',
    ageMin: 140,
  })
  draft({ n: 104, title: 'Format the audit log lines', author: 'lee-t', ageMin: 95 })
  draft({ n: 105, title: 'Tidy the list helpers', author: 'lee-t', ageMin: 80 })
  draft({
    n: 106,
    repo: 'acme/web',
    title: 'Rename the settings keys',
    author: 'kai-m',
    ageMin: 70,
  })
  // Waiting on the owner: every reason PRowlet gives for not drafting.
  needsYou(
    { n: 111, title: 'Update the deploy workflow', author: 'ash-w', ageMin: 260 },
    NEEDS_YOU_SUMMARIES.sensitive_files,
  )
  needsYou(
    { n: 112, repo: 'acme/web', title: 'Replace the build tooling', author: 'ash-w', ageMin: 220 },
    NEEDS_YOU_SUMMARIES.too_big,
  )
  needsYou(
    { n: 113, title: 'Split the billing module', author: 'kai-m', ageMin: 150 },
    NEEDS_YOU_SUMMARIES.inconsistent_verdict,
    FINDINGS[113],
  )
  needsYou(
    { n: 114, repo: 'acme/infra', title: 'Fix a typo in the guide', author: 'out-s', ageMin: 120 },
    NEEDS_YOU_SUMMARIES.fork,
  )
  needsYou(
    { n: 115, repo: 'acme/infra', title: 'Bump a pinned image', author: 'out-s', ageMin: 60 },
    NEEDS_YOU_SUMMARIES.unknown_gate,
  )
  // The head moved while the review ran: nothing was posted, the owner was told, the new commit waits in the backlog.
  {
    const spec: Spec = { n: 116, title: 'Add the batch endpoint', author: 'ash-w', ageMin: 50 }
    enqueue(spec)
    const id = claim(spec)
    const findings = FINDINGS[116] ?? []
    store.finish(
      id,
      'done',
      now - spec.ageMin * MIN,
      findings.length,
      false,
      notice(spec, id, { kind: 'needs_you', summary: NEEDS_YOU_SUMMARIES.head_moved }),
      { kind: 'needs_you', reviewId: null, postedHead: headOf(spec.n), repositoryId: '5001' },
    )
    store.saveReviewRecord(record(spec, id, findings, 'nothing', null, 0.4))
    store.saveCheck(checkOf({ ...spec, ageMin: 5 }), {
      ...jobOf(spec, 'backlog'),
      headSha: headOf(1116),
    })
  }
  // Outcomes of the last day.
  finished(
    { n: 121, title: 'Fix the date parser', author: 'sam-r', ageMin: 45 },
    'approved',
    'approved',
    null,
  )
  finished(
    { n: 122, repo: 'acme/web', title: 'Fix the footer links', author: 'lee-t', ageMin: 40 },
    'approved',
    'approved',
    null,
  )
  finished(
    { n: 123, title: 'Update a comment', author: 'lee-t', ageMin: 35 },
    'no_findings',
    null,
    null,
  )
  finished(
    { n: 124, title: 'Add a timeout to the client', author: 'kai-m', ageMin: 30 },
    'posted',
    'posted',
    null,
    [
      finding('c3', 'blocker', 'The timeout never fires on a retry', 'src/client.ts', 31),
      finding('c4', 'major', 'The client keeps the socket after a timeout', 'src/client.ts', 17),
      finding('c1', 'minor', 'The timeout is not configurable', 'src/client.ts', 9),
    ],
  )
  finished(
    { n: 125, repo: 'acme/web', title: 'Add the export button', author: 'ash-w', ageMin: 25 },
    'posted',
    'posted',
    `${REASON_PREFIX}the review left a required file unread.`,
    [finding('c2', 'nit', 'The button label is long', 'src/export.tsx', 3)],
  )
  // A failure.
  const failedSpec: Spec = { n: 126, title: 'Rewrite the scheduler', author: 'ash-w', ageMin: 20 }
  enqueue(failedSpec)
  const failedId = claim(failedSpec)
  store.finish(
    failedId,
    'failed',
    now - 20 * MIN,
    0,
    false,
    notice(failedSpec, failedId, {
      kind: 'failed',
      summary: failureSentence(engineReason('exit-code')),
    }),
    undefined,
    engineReason('exit-code'),
  )
  // The dismiss flows' own pull requests: a finished review and a private draft, in no list and no count.
  for (const n of Object.values(OWN_PULLS)) {
    const spec: Spec = { n, title: `Own pull request ${n}`, author: 'sam-r', ageMin: 3 * 24 * 60 }
    enqueue(spec)
    const id = claim(spec)
    const own = FINDINGS[n] ?? []
    const findings = own.map((f) =>
      n === OWN_PULLS.dismissedOut && f.id === 'x2' ? { ...f, dismissed: true as const } : f,
    )
    store.finish(id, 'done', now - spec.ageMin * MIN, findings.length, false, undefined, {
      kind: 'draft',
      reviewId: draftIdOf(n),
      postedHead: headOf(n),
      repositoryId: '5001',
    })
    store.saveReviewRecord(record(spec, id, findings, 'draft', draftIdOf(n), 0.3))
    const gone = findings.find((f) => f.dismissed === true)
    if (gone !== undefined) {
      store.dismissFinding({
        repo: 'acme/api',
        number: n,
        fingerprint: keyOfKept(gone),
        title: 'The cache is never cleared',
        reason: 'The cache is cleared by the caller',
        severity: 'major',
        security: false,
        headSha: headOf(n),
        now: now - spec.ageMin * MIN + MIN,
      })
    }
  }
  // One repository whose name is long (invented): a waiting item, a finished review and a backlog job, so the middle cut
  // of a long name is on screen in the sidebar, the lists and Home.
  const longRepo = LONG_REPO
  needsYou(
    { n: 151, repo: longRepo, title: 'Settle the day’s payments', author: 'ola-p', ageMin: 55 },
    NEEDS_YOU_SUMMARIES.too_big,
  )
  finished(
    { n: 152, repo: longRepo, title: 'Round the fees the same way', author: 'ola-p', ageMin: 42 },
    'approved',
    'approved',
    null,
  )
  enqueue(
    {
      n: 153,
      repo: longRepo,
      title: 'Retry a settlement that timed out',
      author: 'ola-p',
      ageMin: 1500,
      source: 'search',
    },
    'backlog',
  )
  // Running now, queued, and in the backlog.
  const runningSpec: Spec = {
    n: 131,
    repo: 'acme/web',
    title: 'Add a dark theme',
    author: 'kai-m',
    ageMin: 10,
  }
  enqueue(runningSpec)
  claim(runningSpec)
  enqueue({ n: 132, title: 'Group the settings screen', author: 'lee-t', ageMin: 8 })
  enqueue(
    {
      n: 133,
      title: 'An old pull request a notification found later',
      author: 'sam-r',
      ageMin: 600,
    },
    'backlog',
  )
  enqueue(
    {
      n: 134,
      repo: 'acme/web',
      title: 'Rework the invoice export',
      author: 'ana-k',
      ageMin: 2900,
      source: 'search',
    },
    'backlog',
  )

  // Usage over the last 20 days: a few attempts a day, some days none.
  let jobId = 9000
  for (let back = 0; back < 20; back++) {
    if (back % 6 === 5) continue
    const attempts = (back % 3) + 1
    for (let a = 0; a < attempts; a++) {
      const at = now - back * DAY - (a + 1) * 2 * HOUR
      const passes: PassUsage[] = [
        ['trace', 0.13, 260],
        ['correctness', 0.09, 190],
        ['security', 0.05, 90],
      ].map(([pass, cost, out]) => ({
        pass: pass as PassUsage['pass'],
        usage: {
          ...NO_USAGE,
          inputTokens: 900,
          outputTokens: out as number,
          cacheReadTokens: 2000,
          cacheWriteTokens: 120,
          costUsd: cost as number,
          turns: 4,
          durationMs: 61_000,
          apiDurationMs: 55_000,
          models: [
            {
              model: 'synthetic-model',
              inputTokens: 900,
              outputTokens: out as number,
              cacheReadTokens: 2000,
              cacheWriteTokens: 120,
              costUsd: cost as number,
            },
          ],
        },
      }))
      store.recordUsage(
        {
          jobId: ++jobId,
          repo: 'acme/api',
          number: 400 + jobId - 9000,
          outcome: a === 2 ? 'failed' : 'done',
        },
        passes,
        at,
      )
    }
  }

  // History rows for Activity.
  const event = (
    kind: Parameters<WatchStore['addEvent']>[0]['kind'],
    n: number | null,
    detail: string,
    ago: number,
  ): void =>
    store.addEvent(
      {
        kind,
        repo: n === null ? null : 'acme/api',
        number: n,
        headSha: n === null ? null : headOf(n),
        detail,
      },
      now - ago,
    )
  event('review_started', 131, 'started a review', 10 * MIN)
  event('review_done', 121, 'finished a review: no findings', 45 * MIN)
  event('posted_draft', 124, 'you posted the draft as a Comment review from the window', 30 * MIN)
  event('review_failed', 126, 'the review failed', 20 * MIN)
  event('notification', 101, 'a draft is ready', 5 * HOUR)
  event('usage_limit', null, 'Claude said its usage limit was reached; waiting', 6 * HOUR)
  // Routine checks between them, as the service writes one every pass, and a review the owner asked for that was dropped.
  event('dropped', 127, droppedSentence('not_requested'), 35 * MIN)
  for (let i = 0; i < 6; i++) event('pass', null, 'found: 1 skipped', (50 + i) * MIN)
  event('pass', null, 'found: 1 queued, 1 skipped', 80 * MIN)
  for (let i = 0; i < 3; i++) event('pass', null, 'found: 1 skipped', (100 + i) * MIN)

  // The daily counter agrees with the reviews that ended today (in the harness's zone), so "Started today" never reads
  // less than what ended; it is what the claim path would have counted.
  const zone = harnessZone(now)
  const endedToday = Object.values(store.countReviewsEndedSince(startOfLocalDay(now, zone))).reduce(
    (sum, n) => sum + n,
    0,
  )
  store.addReviews(localDay(now, zone), Math.max(1, endedToday))

  // What the head-move pass last read of the pull requests PRowlet spoke on (the window's "Now" column).
  store.noteHeadSeen('acme/api', 121, headOf(121), now - 5 * MIN, 'merged')
  store.noteHeadSeen('acme/web', 122, headOf(122), now - 5 * MIN, 'open')
  store.noteHeadSeen('acme/api', 124, headOf(1124), now - 5 * MIN, 'open')
  store.noteHeadSeen(LONG_REPO, 152, headOf(152), now - 5 * MIN, 'open')
  store.noteHeadSeen('acme/web', 125, headOf(125), now - 5 * MIN, 'closed')

  // What the notifications still to send do not matter here: mark every row sent.
  for (const row of store.listUnsent(now + HOUR, 1000)) store.markSent(row.id, row.createdAt)
  store.patchState({
    login: ME,
    lastPassAt: now - 3 * MIN,
    lastReview: { at: now - 20 * MIN, dry: false },
  })
}

/** The pull requests `seedRequests` makes, on acme/api. */
export const REQUEST_PULLS = { standing: 301, takenBack: 302 } as const

/**
 * Two pull requests PRowlet requested changes on: one request still stands (it rests on the blocker), one was taken back
 * because the problems were fixed. Seeded after every other flow has run, so their counts, tabs and rows are in none
 * of the other flows' expectations.
 */
export function seedRequests(store: WatchStore, now: number): void {
  const make = (
    n: number,
    title: string,
    ageMin: number,
    asked: KeptFinding[],
    how: 'standing' | 'taken back',
  ): void => {
    // a request rests only on findings the verifier checked and confirmed
    const findings = asked.map((f): KeptFinding => ({ ...f, verdict: 'confirmed' }))
    const spec = { repo: 'acme/api', n, title, author: 'sam-r', ageMin }
    store.saveCheck(
      {
        repo: spec.repo,
        number: n,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: now - (ageMin + 5) * MIN,
        fingerprint: null,
        detail: null,
      },
      {
        repo: spec.repo,
        number: n,
        headSha: headOf(n),
        baseSha: sha(0x9001),
        baseRef: 'main',
        title,
        author: spec.author,
        via: 'user',
        state: 'queued',
        source: 'notification',
      },
    )
    // other flows leave jobs waiting in the queue: take them in turn until this pull request's own comes up, then put
    // the others back
    const others: number[] = []
    let claimed = store.claimNext(now - (ageMin + 4) * MIN)
    while (claimed !== undefined && !(claimed.repo === spec.repo && claimed.number === n)) {
      others.push(claimed.id)
      claimed = store.claimNext(now - (ageMin + 4) * MIN)
    }
    if (claimed === undefined) throw new Error(`seed: no job for ${n}`)
    for (const id of others) store.requeue(id, now)
    const counts: Record<string, number> = {}
    for (const f of findings) counts[f.severity] = (counts[f.severity] ?? 0) + 1
    const words = Object.entries(counts)
      .map(([severity, c]) => `${c} ${severity}`)
      .join(', ')
    store.finish(
      claimed.id,
      'done',
      now - ageMin * MIN,
      findings.length,
      false,
      {
        kind: 'posted',
        jobId: claimed.id,
        repo: spec.repo,
        number: n,
        headSha: headOf(n),
        title,
        summary: `${REQUEST_PREFIX}${words}.`,
        counts,
        reviewId: null,
        condition: null,
        episode: null,
        dry: false,
        createdAt: now - ageMin * MIN,
      },
      { kind: 'posted', reviewId: 7000 + n, postedHead: headOf(n), repositoryId: '5001' },
    )
    store.saveReviewRecord({
      jobId: claimed.id,
      repo: spec.repo,
      number: n,
      headSha: headOf(n),
      baseSha: sha(0x9001),
      gate: 'REVISE',
      reasons: [],
      findingsText: findings.map((f) => f.text).join('\n\n'),
      findings,
      draftText: `Findings for ${title}.`,
      coverage: { readInFull: ['src/a.ts'], diffOnly: [], deleted: [], binary: [] },
      lenses: [{ lens: 'trace', ran: true, findings: findings.length, why: null }],
      postedKind: 'changes_requested',
      reviewId: 7000 + n,
      model: 'synthetic-model',
      costUsd: 0.21,
      costPartial: false,
      inputTokens: 1830,
      outputTokens: 640,
      cacheReadTokens: 4100,
      cacheWriteTokens: 270,
      createdAt: now - ageMin * MIN,
    })
    store.logChangeRequest({
      jobId: claimed.id,
      repo: spec.repo,
      number: n,
      headSha: headOf(n),
      repositoryId: '5001',
      now: now - ageMin * MIN + MIN,
      findingKeys: findings.filter((f) => f.severity === 'blocker').map((f) => keyOfKept(f)),
    })
    store.recordChangeRequest(claimed.id, 7000 + n, now - ageMin * MIN + 2 * MIN)
    if (how === 'taken back') store.settleChangeRequest(claimed.id, 'fixed', now - 3 * MIN)
  }
  make(
    REQUEST_PULLS.standing,
    'Guard the token refresh',
    14,
    [
      finding('b9', 'blocker', 'The refresh token is logged in full', 'src/auth/refresh.ts', 27),
      finding('m9', 'major', 'The refresh is retried without a limit', 'src/auth/refresh.ts', 51),
    ],
    'standing',
  )
  make(
    REQUEST_PULLS.takenBack,
    'Tighten the retry loop',
    9,
    [finding('b8', 'blocker', 'The loop never exits on a timeout', 'src/queue/loop.ts', 18)],
    'taken back',
  )
}
