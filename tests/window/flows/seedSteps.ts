// The store calls a seed makes for one pull request's life: found, queued, claimed, recorded and announced. The flows'
// seed and the pictures' seed both build their stores out of these.

import { NO_USAGE } from '../../../src/core/usage.js'
import type { NewNotification } from '../../../src/core/notifications.js'
import type { PassUsage } from '../../../src/core/usage.js'
import type { KeptFinding, NewReviewRecord, WatchStore } from '../../../src/core/watch-ports.js'
import { sha } from '../../fixtures/github.js'

export const ME = 'octo-owner'
export const MIN = 60_000
export const HOUR = 60 * MIN
export const DAY = 24 * HOUR

export type Spec = {
  n: number
  repo?: string
  title: string
  author: string
  ageMin: number
  /** How the job was found; a notification when absent. */
  source?: 'notification' | 'search'
  /** How long the review ran (4 minutes when absent) and how long it waited before that (1). */
  tookMin?: number
  waitedMin?: number
  /** The run's passes; one small one when absent, none recorded when empty. */
  passes?: PassUsage[]
  costUsd?: number
  model?: string
  coverage?: NewReviewRecord['coverage']
  lenses?: NewReviewRecord['lenses']
}

type TokenKind = 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'

const tokens = (spec: Spec, kind: TokenKind, otherwise: number): number =>
  spec.passes?.length
    ? spec.passes.reduce((sum, { usage }) => sum + (usage[kind] ?? 0), 0)
    : otherwise

/** The head each pull request is at, as the review recorded it. */
export const headOf = (n: number): string => (0x3c5e7a00 + n).toString(16).padEnd(40, '0')
/** The id of the pending review PRowlet left on a draft. */
export const draftIdOf = (n: number): number => 9000 + n

export function seedSteps(
  store: WatchStore,
  now: number,
  options: { listStart?: (startedAgoMin: number) => boolean } = {},
) {
  const startedAgo = (spec: Spec): number => spec.ageMin + (spec.tookMin ?? 4)
  const checkOf = (spec: Spec) => ({
    repo: spec.repo ?? 'acme/api',
    number: spec.n,
    seenUpdatedAt: null,
    verdict: 'accepted' as const,
    reason: null,
    baseline: false,
    checkedAt: now - (startedAgo(spec) + (spec.waitedMin ?? 1)) * MIN,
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
    const claimed = store.claimNext(now - startedAgo(spec) * MIN)
    if (claimed === undefined || claimed.number !== spec.n)
      throw new Error(`seed: claimed the wrong job for ${spec.n}`)
    // What a row's wait, length and cost are read from: the start in the history and the passes of the run.
    if (options.listStart?.(startedAgo(spec)) ?? true) {
      store.addEvent(
        {
          kind: 'review_started',
          repo: claimed.repo,
          number: claimed.number,
          headSha: claimed.headSha,
          detail: 'review started',
        },
        now - startedAgo(spec) * MIN,
      )
    }
    // a spec with `passes: []` records its own
    const passes = spec.passes ?? [
      { pass: 'correctness', usage: { ...NO_USAGE, costUsd: 0.3, durationMs: 61_000 } },
    ]
    if (passes.length > 0) {
      store.recordUsage(
        { jobId: claimed.id, repo: claimed.repo, number: claimed.number, outcome: 'done' },
        passes,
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
    coverage: spec.coverage ?? {
      readInFull: ['src/a.ts', 'src/b.ts'],
      diffOnly: ['src/c.ts'],
      deleted: [],
      binary: [],
    },
    lenses: spec.lenses ?? [
      { lens: 'trace', ran: true, findings: findings.length, why: null },
      { lens: 'security', ran: true, findings: 0, why: null },
      { lens: 'intent', ran: false, findings: null, why: 'the pull request has no description' },
    ],
    postedKind: posted,
    reviewId,
    model: spec.model ?? 'synthetic-model',
    costUsd: spec.costUsd ?? cost,
    costPartial: false,
    // the record's figures are the sum of the passes a spec gives, so no two screens disagree
    inputTokens: tokens(spec, 'inputTokens', 1830),
    outputTokens: tokens(spec, 'outputTokens', 640),
    cacheReadTokens: tokens(spec, 'cacheReadTokens', 4100),
    cacheWriteTokens: tokens(spec, 'cacheWriteTokens', 270),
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

  const draft = (spec: Spec, findings: KeptFinding[] = []): number => {
    enqueue(spec)
    const id = claim(spec)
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
    return id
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
  ): number => {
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
    return id
  }

  return { checkOf, jobOf, enqueue, claim, record, notice, draft, needsYou, finished }
}
