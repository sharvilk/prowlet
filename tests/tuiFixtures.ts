// Hand-made data for the terminal UI's pure functions: a snapshot with two items that need you and two recent ones,
// at a fixed instant, so renders and key presses are the same on every run.

import type { DashboardData } from '../src/core/tui-data.js'
import type { Snapshot } from '../src/core/tui-state.js'
import type { HealthView, InboxItem, PullView } from '../src/core/views.js'

export const NOW = Date.parse('2026-11-25T21:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN

export const health = (over: Partial<HealthView> = {}): HealthView => ({
  service: { running: true, pid: 4123 },
  lastCheckAt: NOW - 40_000,
  paused: null,
  adminSwitchedOff: false,
  breaker: null,
  usageLimit: null,
  throttle: null,
  reserve: null,
  interrupted: false,
  queue: { reviewing: 1, queued: 2, backlog: 0, failed: 0 },
  today: { reviews: 7, attempts: 8, outputTokens: 95954, costUsd: 7.66, partial: false },
  ...over,
})

export const dashboard = (over: Partial<DashboardData> = {}): DashboardData => ({
  reviewing: [{ repo: 'acme/api', number: 77, since: NOW - 4 * MIN }],
  dailyCap: 20,
  outcomes: { approved: 3, comment: 2, noFindings: 1, failed: 1 },
  outcomesPartial: false,
  hours: [
    ...Array.from({ length: 9 }, () => ({ arrived: 0, reviewed: 0 })),
    { arrived: 2, reviewed: 1 },
    { arrived: 5, reviewed: 3 },
    { arrived: 1, reviewed: 2 },
  ],
  ...over,
})

export const item = (over: Partial<InboxItem> & Pick<InboxItem, 'id'>): InboxItem => ({
  kind: 'needs_you',
  repo: 'acme/api',
  number: 412,
  title: 'Add retry to the uploader',
  why: 'The pull request comes from a fork, so it needs your own review.',
  counts: null,
  at: NOW - 2 * HOUR,
  ageMs: 2 * HOUR,
  url: 'https://github.com/acme/api/pull/412',
  review: null,
  ...over,
})

export const NEEDS_FIRST = item({
  id: 42,
  kind: 'draft_ready',
  why: null,
  counts: { major: 2 },
})
export const NEEDS_SECOND = item({
  id: 43,
  kind: 'draft_ready',
  number: 9,
  title: 'Fix the flaky session test',
  why: null,
  counts: { major: 1, nit: 2 },
  at: NOW - 5 * HOUR,
  ageMs: 5 * HOUR,
  url: 'https://github.com/acme/api/pull/9',
})
export const RECENT_FIRST = item({
  id: 40,
  kind: 'approved',
  repo: 'acme/auth',
  number: 31,
  title: 'Bump the session library',
  why: null,
  at: NOW - 12 * MIN,
  ageMs: 12 * MIN,
  url: 'https://github.com/acme/auth/pull/31',
})
export const RECENT_SECOND = item({
  id: 39,
  kind: 'posted',
  repo: 'acme/auth',
  number: 30,
  title: 'Drop the old login route',
  why: null,
  at: NOW - 3 * HOUR,
  ageMs: 3 * HOUR,
  url: 'https://github.com/acme/auth/pull/30',
})

const pull = (repo: string, number: number, title: string): PullView => ({
  repo,
  number,
  url: `https://github.com/${repo}/pull/${number}`,
  title,
  review: null,
  jobs: [
    {
      id: 5,
      state: 'done',
      headSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      at: NOW - 2 * HOUR,
    },
  ],
  outcomes: [
    { kind: 'draft', headSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', at: NOW - 2 * HOUR },
  ],
  notifications: [],
  activity: [
    {
      id: 3,
      at: NOW - 2 * HOUR,
      repo,
      number,
      headSha: null,
      detail: 'review finished: a draft was left',
    },
  ],
})

export function snapshot(
  over: {
    needsYou?: InboxItem[]
    recent?: InboxItem[]
    health?: HealthView
    dashboard?: DashboardData
  } = {},
): Snapshot {
  const needsYou = over.needsYou ?? [NEEDS_FIRST, NEEDS_SECOND]
  const recent = over.recent ?? [RECENT_FIRST, RECENT_SECOND]
  const pulls: Snapshot['pulls'] = {}
  for (const i of [...needsYou, ...recent]) {
    if (i.repo !== null && i.number !== null)
      pulls[`${i.repo}#${i.number}`] = pull(i.repo, i.number, i.title)
  }
  return {
    inbox: {
      version: 1,
      generatedAt: NOW,
      counts: { needsYou: needsYou.length, superseded: 0, replaced: 0 },
      truncated: false,
      recentTruncated: false,
      needsYou,
      recent,
      health: over.health ?? health(),
    },
    activity: [
      {
        id: 9,
        at: NOW - 12 * MIN,
        repo: 'acme/auth',
        number: 31,
        headSha: null,
        detail: 'approved after a clean review',
      },
      {
        id: 8,
        at: NOW - 2 * HOUR,
        repo: 'acme/api',
        number: 412,
        headSha: null,
        detail: 'review finished: a draft was left',
      },
      {
        id: 7,
        at: NOW - 3 * HOUR,
        repo: null,
        number: null,
        headSha: null,
        detail: 'you resumed reviewing',
      },
    ],
    activityTruncated: false,
    pulls,
    pullsTruncated: {},
    dashboard: over.dashboard ?? dashboard(),
  }
}

const ESC = '\u001b'

/** Every escape sequence (`ESC [ params final`) in the text, without the ESC, in order. */
export function escapesOf(text: string): string[] {
  const found: string[] = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== ESC) continue
    let j = i + 1
    if (text[j] === '[') {
      j++
      while (j < text.length && '0123456789;?'.includes(text[j] as string)) j++
    }
    found.push(text.slice(i + 1, j + 1))
    i = j
  }
  return found
}

/** The text with every escape sequence taken out. */
export function stripEscapes(text: string): string {
  let out = ''
  let at = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== ESC) continue
    out += text.slice(at, i)
    let j = i + 1
    if (text[j] === '[') {
      j++
      while (j < text.length && '0123456789;?'.includes(text[j] as string)) j++
    }
    at = j + 1
    i = j
  }
  return out + text.slice(at)
}

/** Whether the text holds a control, escape or direction-override character (tab and line break are not counted). */
export function hasControl(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp <= 0x08 || cp === 0x0b || cp === 0x0c || (cp >= 0x0e && cp <= 0x1f)) return true
    if ((cp >= 0x7f && cp <= 0x9f) || cp === 0x202e) return true
  }
  return false
}

/** An escape sequence the palette writes: a colour reset, or a reset with a background and a foreground. */
export const PALETTE_ESCAPE = /^\[0(;(48|38);(2;\d+;\d+;\d+|5;\d+))*m$/
