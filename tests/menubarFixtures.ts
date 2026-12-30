// Inbox documents for the menu bar tests: synthetic data only (acme and octocat).

import type { InboxDocument } from '../src/core/views.js'
import type { NotifyKind } from '../src/core/notifyEvent.js'

type Item = InboxDocument['needsYou'][number]

export function item(overrides: Partial<Item> & { number: number }): Item {
  const repo = overrides.repo === undefined ? 'acme/api' : overrides.repo
  return {
    id: overrides.number,
    kind: 'needs_you' as NotifyKind,
    repo,
    title: 'Add retry to the uploader',
    why: null,
    counts: null,
    at: '2026-12-09T10:00:00.000Z',
    ageMs: 7_200_000,
    url: repo === null ? null : `https://github.com/${repo}/pull/${overrides.number}`,
    review: null,
    ...overrides,
  }
}

type Health = InboxDocument['health']

export function health(overrides: Partial<Health> = {}): Health {
  return {
    service: { running: true, pid: 4242 },
    zone: 'UTC',
    lastCheckAt: '2026-12-09T10:00:00.000Z',
    lastFailure: null,
    reviewingSince: null,
    paused: null,
    adminSwitchedOff: false,
    breaker: null,
    usageLimit: null,
    throttle: null,
    reserve: null,
    quietHours: null,
    dailyCap: null,
    interrupted: false,
    queue: { reviewing: 0, queued: 0, backlog: 0, failed: 0 },
    failedLastDay: 0,
    today: { reviews: 7, attempts: 7, outputTokens: null, costUsd: null, partial: false },
    ...overrides,
  }
}

export function inbox(
  parts: { needsYou?: Item[]; recent?: Item[]; health?: Partial<Health>; total?: number } = {},
): InboxDocument {
  const needsYou = parts.needsYou ?? []
  return {
    version: 2,
    generatedAt: '2026-12-09T10:00:00.000Z',
    counts: { needsYou: parts.total ?? needsYou.length, superseded: 0, replaced: 0 },
    truncated: false,
    recentTruncated: false,
    needsYou,
    recent: parts.recent ?? [],
    health: health(parts.health),
  } as InboxDocument
}

/** `n` waiting items, each a different pull request in acme/api. */
export const waiting = (n: number): Item[] =>
  Array.from({ length: n }, (_, i) => item({ number: 100 + i }))
