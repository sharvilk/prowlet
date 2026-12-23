// How the window stays live: a cheap poll says whether the store changed, the documents are read again only then (or
// after the fallback interval), a failed poll shows as stale, and a read that never answers cannot stall the page.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')

type Node = { tag: string; attrs: Record<string, unknown>; children: (Node | string)[] }
type Poll = {
  mark: string | null
  fullAt: number | null
  readAt: number | null
  fullReadAt: number | null
  pulseFailedSince: number | null
}
type Fresh = {
  now: number
  readAt: number | null
  fullReadAt?: number | null
  stale: boolean
  readFailed?: boolean
}
type Render = {
  PULSE_MS: number
  FULL_READ_MS: number
  newPoll(): Poll
  pulseSucceeded(poll: Poll, mark: string, now: number): { poll: Poll; reread: boolean }
  pulseFailed(poll: Poll, now: number): Poll
  readSucceeded(poll: Poll, now: number, mark?: string | null): Poll
  readFailed(poll: Poll, now: number): Poll
  readPulse(body: unknown): { mark: string; health: unknown } | null
  ageWords(ms: number): string
  fetchJson(
    fetchFn: (path: string, init: Record<string, unknown>) => Promise<unknown>,
    path: string,
    options?: { timeoutMs?: number },
  ): Promise<unknown>
  Unreachable: new (message?: string) => Error
  statusBarView(health: unknown, fresh?: Fresh | null): Node[]
}
let render: Render

before(async () => {
  render = (await import(pathToFileURL(join(FOLDER, 'render.js')).href)) as Render
})

const NOW = Date.parse('2026-12-07T12:00:00.000Z')
const ago = (ms: number): string => new Date(NOW - ms).toISOString()
const texts = (nodes: (Node | string)[]): string[] =>
  nodes.flatMap((n) => (typeof n === 'string' ? [n] : texts(n.children)))
const find = (nodes: (Node | string)[], cls: string): Node | undefined => {
  for (const n of nodes) {
    if (typeof n === 'string') continue
    if (
      String(n.attrs['class'] ?? '')
        .split(' ')
        .includes(cls)
    )
      return n
    const inner = find(n.children, cls)
    if (inner !== undefined) return inner
  }
  return undefined
}
const health = {
  service: { running: true, pid: 4 },
  lastCheckAt: ago(40_000),
  lastFailure: null,
  reviewingSince: null,
  paused: null,
  adminSwitchedOff: false,
  breaker: null,
  usageLimit: null,
  throttle: null,
  reserve: null,
  interrupted: false,
  queue: { reviewing: 0, queued: 2, backlog: 0, failed: 0 },
  today: { reviews: 3, attempts: 4, outputTokens: 1200, costUsd: null, partial: false },
}

describe('the poll', () => {
  it('reads the documents again only when the change mark moved, and otherwise at most every fallback interval', () => {
    let poll = render.readSucceeded(render.newPoll(), NOW)
    let rereads = 0
    // a minute of polls, nothing changing: only the fallback reads
    for (let t = NOW + render.PULSE_MS; t <= NOW + 60_000; t += render.PULSE_MS) {
      const step = render.pulseSucceeded(poll, 'm1', t)
      poll = step.reread ? render.readSucceeded(step.poll, t) : step.poll
      if (step.reread) rereads++
    }
    assert.equal(rereads, 6, 'one read every 10 seconds while nothing changes, not one every 2')

    const changed = render.pulseSucceeded(poll, 'm2', NOW + 61_000)
    assert.equal(changed.reread, true, 'the mark moved: read now')
    const quiet = render.pulseSucceeded(
      render.readSucceeded(changed.poll, NOW + 61_000),
      'm2',
      NOW + 63_000,
    )
    assert.equal(quiet.reread, false)
  })

  it('does not count the first mark it sees as a change, but reads when nothing was read yet', () => {
    assert.equal(
      render.pulseSucceeded(render.newPoll(), 'm1', NOW).reread,
      true,
      'nothing read yet',
    )
    const read = render.readSucceeded(render.newPoll(), NOW)
    assert.equal(render.pulseSucceeded(read, 'm1', NOW + 2000).reread, false)
  })

  it('takes the mark from the first read, so a change before the first poll is read at once, not after the fallback', () => {
    const first = render.readSucceeded(render.newPoll(), NOW, 'm1')
    assert.equal(first.mark, 'm1')
    assert.equal(render.pulseSucceeded(first, 'm2', NOW + 2000).reread, true)
    assert.equal(render.pulseSucceeded(first, 'm1', NOW + 2000).reread, false)
  })

  it('a manual refresh updates the mark, so the next poll does not read the same thing again', () => {
    let poll = render.readSucceeded(render.newPoll(), NOW, 'm1')
    // the store changed; the owner pressed Refresh before the poll saw it
    poll = render.readSucceeded(poll, NOW + 1000, 'm2')
    assert.equal(poll.mark, 'm2')
    assert.equal(render.pulseSucceeded(poll, 'm2', NOW + 2000).reread, false)
    // a read that could not take a mark keeps the one the poll last saw
    assert.equal(render.readSucceeded(poll, NOW + 3000, null).mark, 'm2')
  })

  it('reads again after a failed poll even when the mark is the same, and clears the failure', () => {
    let poll = render.pulseSucceeded(
      render.readSucceeded(render.newPoll(), NOW),
      'm1',
      NOW + 2000,
    ).poll
    poll = render.pulseFailed(poll, NOW + 4000)
    assert.equal(poll.pulseFailedSince, NOW + 4000)
    assert.equal(
      render.pulseFailed(poll, NOW + 6000).pulseFailedSince,
      NOW + 4000,
      'since the first failure',
    )
    const back = render.pulseSucceeded(poll, 'm1', NOW + 8000)
    assert.equal(back.reread, true)
    assert.equal(back.poll.pulseFailedSince, null)
  })

  it('waits a fallback interval before trying a read that failed again', () => {
    const poll = render.readFailed(render.readSucceeded(render.newPoll(), NOW), NOW + 20_000)
    assert.equal(render.pulseSucceeded({ ...poll, mark: 'm1' }, 'm1', NOW + 22_000).reread, false)
    assert.equal(render.pulseSucceeded({ ...poll, mark: 'm1' }, 'm1', NOW + 30_000).reread, true)
  })

  it('reads again when the clock steps back', () => {
    const poll = { ...render.readSucceeded(render.newPoll(), NOW), mark: 'm1' }
    assert.equal(render.pulseSucceeded(poll, 'm1', NOW - 5000).reread, true)
  })

  it('accepts only a body with a mark and a health block', () => {
    assert.deepEqual(render.readPulse({ mark: '4:9', health }), { mark: '4:9', health })
    for (const bad of [
      null,
      'x',
      3,
      {},
      { mark: 4, health },
      { mark: 'a' },
      { mark: 'a', health: null },
    ]) {
      assert.equal(render.readPulse(bad), null, JSON.stringify(bad))
    }
  })
})

describe('a read that never answers', () => {
  it('is unreachable after the timeout, and the abort signal is sent to the request', async () => {
    let signal: { aborted: boolean } | undefined
    const never = (_path: string, init: Record<string, unknown>): Promise<unknown> => {
      signal = init['signal'] as { aborted: boolean }
      return new Promise(() => undefined)
    }
    await assert.rejects(
      render.fetchJson(never, '/api/pulse', { timeoutMs: 20 }),
      (error: unknown) => error instanceof render.Unreachable,
    )
    assert.equal(signal?.aborted, true)
  })

  it('is unreachable when the body never arrives', async () => {
    const slowBody = (): Promise<unknown> =>
      Promise.resolve({ ok: true, status: 200, json: () => new Promise(() => undefined) })
    await assert.rejects(
      render.fetchJson(slowBody, '/api/pulse', { timeoutMs: 20 }),
      (error: unknown) => error instanceof render.Unreachable,
    )
  })

  it('still returns the body of a prompt answer', async () => {
    const quick = (): Promise<unknown> =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ mark: 'a' }) })
    assert.deepEqual(await render.fetchJson(quick, '/api/pulse', { timeoutMs: 1000 }), {
      mark: 'a',
    })
  })
})

describe('the status bar says how fresh it is', () => {
  const bar = (over: Record<string, unknown>, fresh: Fresh | null): string =>
    texts(render.statusBarView({ ...health, ...over }, fresh)).join('|')

  it('words the age of a time', () => {
    assert.equal(render.ageWords(1000), 'just now')
    assert.equal(render.ageWords(12_000), '12 s ago')
    assert.equal(render.ageWords(59_999), '59 s ago')
    assert.equal(render.ageWords(3 * 60_000), '3 min ago')
    assert.equal(render.ageWords(2 * 3_600_000), '2 h ago')
  })

  it('shows the last GitHub check and when the window last heard from the service', () => {
    const text = bar({}, { now: NOW, readAt: NOW - 3000, stale: false })
    assert.match(text, /Last GitHub check 40 s ago\|updated just now/)
    assert.doesNotMatch(text, /Stale/)
  })

  it('says stale, with the age of the last read, once a poll failed', () => {
    const text = bar({}, { now: NOW, readAt: NOW, fullReadAt: NOW - 24_000, stale: true })
    assert.match(text, /Last GitHub check 40 s ago\|Stale: last read 24 s ago/)
    const node = find(
      render.statusBarView(health, {
        now: NOW,
        readAt: NOW,
        fullReadAt: NOW - 24_000,
        stale: true,
      }),
      'sb-fresh',
    )
    assert.match(String(node?.attrs['class']), /sb-warn/)
  })

  it('keeps the stale age of the last full read, whatever a poll since then moved', () => {
    const view = { now: NOW, readAt: NOW - 1000, fullReadAt: NOW - 90_000, stale: true }
    assert.match(bar({}, view), /Stale: last read 1 min ago/)
    assert.match(bar({}, { ...view, fullReadAt: null }), /Stale: last read never/)
    let poll = render.readSucceeded(render.newPoll(), NOW - 90_000)
    poll = render.pulseSucceeded(poll, 'm1', NOW - 1000).poll
    assert.equal(poll.fullReadAt, NOW - 90_000)
    assert.equal(poll.readAt, NOW - 1000)
  })

  it('says the page could not be read, not "Not reachable", when the poll works and a read failed', () => {
    const fresh = {
      now: NOW,
      readAt: NOW - 1000,
      fullReadAt: NOW - 30_000,
      stale: false,
      readFailed: true,
    }
    const words = bar({}, fresh)
    assert.match(words, /^Running\|/)
    assert.doesNotMatch(words, /Not reachable|Stale/)
    assert.match(words, /Could not read the page: retrying/)
    const node = find(render.statusBarView(health, fresh), 'sb-fresh')
    assert.match(String(node?.attrs['class']), /sb-warn/)
    // the poll failing outranks it
    assert.match(bar({}, { ...fresh, stale: true }), /^Not reachable\|/)
  })

  it('keeps the freshness in a segment of its own, apart from the ones a narrow window drops', () => {
    const view = render.statusBarView(health, {
      now: NOW,
      readAt: NOW,
      fullReadAt: NOW,
      stale: false,
    })
    const classes = (node: Node | undefined) => String(node?.attrs['class'])
    assert.equal(classes(find(view, 'sb-fresh')).includes('sb-checked'), false)
    assert.match(classes(find(view, 'sb-checked')), /sb-checked/)
  })

  it('says "Not reachable" in amber instead of "Running" while the last poll failed, and keeps the stale age', () => {
    const stale = { now: NOW, readAt: NOW, fullReadAt: NOW - 24_000, stale: true }
    const view = render.statusBarView(health, stale)
    const state = find(view, 'sb-state')
    assert.match(String(state?.attrs['class']), /problem/)
    const words = bar({}, stale)
    assert.match(words, /^Not reachable\|/)
    assert.doesNotMatch(words, /Running/)
    assert.match(words, /Stale: last read 24 s ago/)
    // a fresh read, or no freshness at all, still says what the health block says
    assert.match(bar({}, { now: NOW, readAt: NOW - 1000, stale: false }), /^Running\|/)
    assert.match(bar({}, null), /^Running\|/)
  })

  it('says so when no check has happened, and says nothing about a check while the service is off', () => {
    assert.match(
      bar({ lastCheckAt: null }, { now: NOW, readAt: NOW, stale: false }),
      /No GitHub check yet/,
    )
    const off = bar(
      { lastCheckAt: null, service: { running: false, pid: null } },
      { now: NOW, readAt: NOW, stale: false },
    )
    assert.doesNotMatch(off, /GitHub check/)
  })

  it('names a failed job as one that is not retried, and the sentence says how it differs from the Failed list', () => {
    const text = bar({ queue: { reviewing: 0, queued: 0, backlog: 0, failed: 2 } }, null)
    assert.match(text, /2 failed jobs/)
    assert.match(
      bar({ queue: { reviewing: 0, queued: 0, backlog: 0, failed: 1 } }, null),
      /1 failed job(?!s)/,
    )
    const seg = render
      .statusBarView({ ...health, queue: { reviewing: 0, queued: 0, backlog: 0, failed: 2 } })
      .find((n) => typeof n !== 'string' && texts([n]).join('') === '2 failed jobs') as Node
    assert.match(String(seg.attrs['title']), /not being retried/)
    assert.match(String(seg.attrs['title']), /last 24 hours/)
  })

  it('says a running review is running, and since when', () => {
    const text = bar(
      {
        queue: { reviewing: 1, queued: 0, backlog: 0, failed: 0 },
        reviewingSince: ago(5 * 60_000),
      },
      null,
    )
    assert.match(text, /1 reviewing since \d{1,2}:\d\d.[AP]M/)
    assert.match(bar({}, null), /0 reviewing\|/)
  })

  it('shows an interrupted review and a failed GitHub check, each with its sentence', () => {
    assert.match(
      bar({ interrupted: true }, null),
      /Interrupted: the service stopped while a review was running/,
    )
    const text = bar(
      { lastFailure: { sentence: 'GitHub is rate-limiting requests', at: ago(60_000) } },
      null,
    )
    assert.match(text, /GitHub check failed: GitHub is rate-limiting requests/)
    assert.doesNotMatch(bar({}, null), /GitHub check failed|Interrupted/)
  })
})
