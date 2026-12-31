// The window never says something untrue and never dead-ends: a screen that could not be read, a session that ended, a
// service that stopped, the one form of a time, what a list does not show, and where a list was left.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')

type Node = { tag: string; attrs: Record<string, unknown>; children: (Node | string)[] }
type Health = Record<string, unknown>
type Render = {
  setShownZone(zone: string): boolean
  holdWords(health: Health): string | null
  clockTime(ms: number, options?: { zone?: string; withZoneName?: boolean }): string
  absoluteTime(iso: string, options?: { zone?: string }): string
  cannotReadView(title: string, answered: boolean): Node[]
  signedOutView(options?: { mac: boolean }): Node[]
  newSignInRetry(): { take(): boolean; rearm(): void }
  toDom(doc: unknown, node: Node): unknown
  nothingShown(last: { hash: string } | null, hash: string): boolean
  heldMove(moves: number[]): number
  newScrollMemory(): {
    leave(hash: string, top: number): void
    arrive(hash: string, state: unknown): number
  }
  setServiceRunning(running: unknown): boolean
  setConnectionLost(lost: boolean): boolean
  reviewWords(review: unknown): string | null
  againWords(review: unknown): string | null
  pullView(doc: unknown, now: number): Node[]
  homeAlert(inbox: unknown): Node
  statusBarView(health: Health, fresh?: Record<string, unknown>): Node[]
  confirmView(action: unknown, doc: unknown): { text: string }
  bannerText(state: Record<string, unknown>, zone?: string): string | null
  reasonKey(action: Record<string, unknown>): string
  refreshFailed(
    state: Record<string, unknown>,
    now: number,
    options: { manual: boolean; answered: boolean },
  ): { state: Record<string, unknown> }
  refreshSucceeded(
    state: Record<string, unknown>,
    route: unknown,
    data: unknown,
    now: number,
    options: { manual: boolean },
  ): { state: Record<string, unknown> }
  newRefreshState(): Record<string, unknown>
  hourWords(label: string): string
  backlogView(doc: unknown, now: number, ui: undefined, health: Health | null): Node[]
}
let render: Render

before(async () => {
  const load = (name: string): Promise<object> =>
    import(pathToFileURL(join(FOLDER, name)).href) as Promise<object>
  render = {
    ...(await load('render.js')),
    ...(await load('pull.js')),
    ...(await load('home.js')),
    ...(await load('lists.js')),
  } as Render
})

const textOf = (node: Node | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('')
const words = (nodes: Node[]): string => nodes.map(textOf).join(' ')
const find = (nodes: (Node | string)[], test: (n: Node) => boolean): Node[] =>
  nodes.flatMap((n) =>
    typeof n === 'string' ? [] : [...(test(n) ? [n] : []), ...find(n.children, test)],
  )

const health = (over: Health = {}): Health => ({
  service: { running: true, pid: 4 },
  paused: null,
  adminSwitchedOff: false,
  breaker: null,
  usageLimit: null,
  throttle: null,
  reserve: null,
  interrupted: false,
  lastCheckAt: null,
  queue: { reviewing: 1, queued: 0, backlog: 0, failed: 0 },
  reviewingSince: '2026-12-07T12:00:00.000Z',
  today: { costUsd: null, partial: false },
  ...over,
})
const stopped = { service: { running: false }, interrupted: true }

describe('a kept reason', () => {
  it('belongs to one finding by its fingerprint, not by its number, which a newer review gives to another', () => {
    const first = { repo: 'acme/api', number: 12, id: 'F1', ref: 'a'.repeat(16) }
    assert.equal(render.reasonKey(first), render.reasonKey({ ...first, id: 'F3' }))
    assert.notEqual(render.reasonKey(first), render.reasonKey({ ...first, ref: 'b'.repeat(16) }))
    assert.notEqual(render.reasonKey(first), render.reasonKey({ ...first, number: 13 }))
    assert.notEqual(render.reasonKey(first), render.reasonKey({ ...first, repo: 'acme/web' }))
  })
})

describe('a time of day', () => {
  it('has one form, the one the dates in the lists have', () => {
    const iso = '2026-12-07T15:05:00.000Z'
    const time = render.clockTime(Date.parse(iso), { zone: 'UTC' })
    assert.match(time, /^3:05.PM$/)
    assert.ok(render.absoluteTime(iso, { zone: 'UTC' }).endsWith(time))
    assert.match(render.hourWords('14:00'), /^2:00.PM$/)
    assert.match(render.hourWords('00:00'), /^12:00.AM$/)
  })
})

describe('why no review is starting', () => {
  it('names the first hold that applies, and says nothing while reviews run', () => {
    assert.equal(render.holdWords(health()), null)
    const limit = { until: '2026-12-07T15:05:00.000Z' }
    const paused = { by: 'you' }
    assert.equal(
      render.holdWords(health({ ...stopped, paused, usageLimit: limit })),
      'PRowlet is not running.',
    )
    assert.match(
      render.holdWords(health({ paused, usageLimit: limit })) ?? '',
      /usage limit, until Dec \d, .*[AP]M [A-Z+\d:]+\.$/,
      'paused, nothing keeps checking',
    )
    assert.match(render.holdWords(health({ usageLimit: limit })) ?? '', /until .* or sooner\.$/)
    const bar = (over: Record<string, unknown>): string =>
      words(render.statusBarView(health({ usageLimit: limit, ...over })))
    assert.match(bar({}), /Claude usage limit until .* or sooner/)
    assert.doesNotMatch(bar(stopped), /or sooner/, 'stopped, nothing keeps checking')
    assert.equal(render.holdWords(health({ paused })), 'Reviewing is paused.')
    assert.match(render.holdWords(health({ breaker: { until: null } })) ?? '', /in a row/)
    assert.match(render.holdWords(health({ adminSwitchedOff: true })) ?? '', /switched off/)
    assert.match(render.holdWords(health({ throttle: limit })) ?? '', /rate limit/)
  })

  it('names the next check of a usage-limit wait, or the one under way, in the owner’s zone', () => {
    render.setShownZone('America/Los_Angeles')
    try {
      const until = '2026-12-07T20:52:00.000Z'
      const said = (more: Record<string, unknown>): string =>
        render.holdWords(health({ usageLimit: { until, ...more } })) ?? ''
      assert.match(
        said({ nextCheckAt: '2026-12-07T18:37:00.000Z' }),
        /until Dec 7, 12:52.PM PST · next check 10:37.AM PST\.$/,
      )
      assert.match(said({ checking: true }), /until Dec 7, 12:52.PM PST · checking now\.$/)
      assert.match(
        said({ nextCheckAt: '2026-12-08T08:05:00.000Z' }),
        /next check Dec 8, 12:05.AM PST\.$/,
        'another day than the end',
      )
      assert.match(
        words(
          render.statusBarView(
            health({ usageLimit: { until, nextCheckAt: '2026-12-07T18:37:00.000Z' } }),
          ),
        ),
        /Claude usage limit until Dec 7, 12:52.PM PST · next check 10:37.AM PST/,
      )
    } finally {
      render.setShownZone(Intl.DateTimeFormat().resolvedOptions().timeZone)
    }
  })

  it('names the request reserve, the daily cap and quiet hours too', () => {
    const until = '2026-12-07T15:05:00.000Z'
    assert.match(render.holdWords(health({ reserve: { until, remaining: 3 } })) ?? '', /GitHub/)
    assert.match(render.holdWords(health({ dailyCap: { cap: 40 } })) ?? '', /limit of 40 reviews/)
    assert.match(render.holdWords(health({ quietHours: { until } })) ?? '', /quiet hours/)
  })

  it("is said by Home's alert in the same words", () => {
    const until = '2026-12-07T15:05:00.000Z'
    for (const over of [
      stopped,
      { adminSwitchedOff: true },
      { breaker: { until: null } },
      { usageLimit: { until } },
      { paused: { by: 'you' } },
      { throttle: { until } },
      { reserve: { until, remaining: 3 } },
      { dailyCap: { cap: 40 } },
      { quietHours: { until } },
    ]) {
      const words = render.holdWords(health(over)) ?? 'nothing'
      assert.ok(textOf(render.homeAlert({ health: health(over) })).includes(words), words)
    }
  })

  it('is said by the Backlog, which otherwise only says what Review now does', () => {
    const doc = { total: 0, rows: [], truncated: false }
    const held = words(render.backlogView(doc, 0, undefined, health({ paused: { by: 'you' } })))
    assert.match(held, /Reviewing is paused\. Nothing starts until that changes\./)
    assert.doesNotMatch(words(render.backlogView(doc, 0, undefined, health())), /until that/)
    assert.doesNotMatch(held, /has been reviewed/)
  })
})

describe('a stopped service', () => {
  it('reviews nothing: the status bar says what was cut off, with no running time', () => {
    const bar = words(render.statusBarView(health(stopped)))
    assert.match(bar, /0 reviewing, 1 interrupted/)
    assert.doesNotMatch(bar, /since/)
    assert.match(words(render.statusBarView(health())), /1 reviewing since/)
  })
})

describe('a service that cannot be reached', () => {
  it('leaves nothing said to be under way now', () => {
    assert.equal(render.setConnectionLost(true), true)
    assert.equal(render.reviewWords({ state: 'reviewing' }), 'Reviewing when last read')
    assert.equal(render.againWords({ state: 'reviewing' }), 'Reviewing again when last read')
    assert.equal(render.setConnectionLost(false), true)
    for (const fresh of [{ stale: true }, { readFailed: true }]) {
      const bar = words(
        render.statusBarView(health(), { now: 0, readAt: 0, fullReadAt: 0, ...fresh }),
      )
      assert.match(bar, /1 reviewing when last read/)
      assert.doesNotMatch(bar, /since/)
    }
  })

  it('says when the figures were read, and how to find out how to start it', () => {
    const read = Date.parse('2026-12-07T15:04:00.000Z')
    const state = render.refreshSucceeded(render.newRefreshState(), { name: 'usage' }, {}, read, {
      manual: false,
    }).state
    const lost = render.refreshFailed(state, read + 60_000, {
      manual: false,
      answered: false,
    }).state
    assert.match(
      render.bannerText(lost, 'UTC') ?? '',
      /since 3:05.PM\. The figures shown are from before that, read at 3:04.PM\. If it does not come back, run prowlet status in a terminal\.$/,
    )
  })
})

describe('a screen that could not be read', () => {
  it('says what could not be read and why, with a way to try again', () => {
    const lost = render.cannotReadView('Usage', false)
    assert.match(words(lost), /Cannot read Usage.*could not be reached.*prowlet status/)
    assert.equal(find(lost, (n) => n.attrs['data-retry'] !== undefined).length, 1)
    assert.match(words(render.cannotReadView('Home', true)), /answered with an error/)
  })

  it('takes the place only of another address, never of this one', () => {
    assert.equal(render.nothingShown(null, '#/'), true)
    assert.equal(render.nothingShown({ hash: '#/' }, '#/usage'), true)
    assert.equal(render.nothingShown({ hash: '#/usage' }, '#/usage'), false)
  })

  it('claims figures shown only when some were read', () => {
    const at = Date.parse('2026-12-07T15:05:00.000Z')
    const options = { manual: false, answered: true }
    const first = render.refreshFailed(render.newRefreshState(), at, options).state
    assert.doesNotMatch(render.bannerText(first, 'UTC') ?? '', /figures/)
    const read = render.refreshSucceeded(first, { name: 'usage' }, {}, at, { manual: false }).state
    const later = render.refreshFailed(read, at, options).state
    assert.match(
      render.bannerText(later, 'UTC') ?? '',
      /The figures shown are from before that, read at/,
    )
  })
})

describe('the signed-out screen', () => {
  it('keeps the marks its two buttons are found by when drawn into the page', () => {
    const drawn: string[] = []
    const element = () => ({
      setAttribute: (name: string, value: string) => drawn.push(`${name}=${value}`),
      appendChild: () => undefined,
    })
    const doc = {
      createElement: element,
      createTextNode: element,
      createElementNS: element,
      querySelector: () => ({ namespaceURI: 'svg' }),
    }
    for (const node of [...render.signedOutView(), ...render.cannotReadView('Home', false)])
      render.toDom(doc, node)
    assert.ok(drawn.includes('data-copy=command'))
    assert.ok(drawn.includes('data-retry='))
  })

  it('gives the command to copy', () => {
    const view = render.signedOutView()
    assert.equal(textOf(find(view, (n) => n.tag === 'code')[0] as Node), 'prowlet open')
    assert.equal(find(view, (n) => n.attrs['data-copy'] === 'command').length, 1)
  })

  it('leaves out the menu bar where there is none, and keeps the command', () => {
    const elsewhere = words(render.signedOutView({ mac: false }))
    assert.doesNotMatch(elsewhere, /menu bar|Click the owl/)
    assert.match(elsewhere, /From a terminal.*prowlet open/s)
  })

  it('says the easy way back first: the menu bar, then the command', () => {
    assert.match(
      words(render.signedOutView({ mac: true })),
      /From the menu bar.*Click the owl, then Open PRowlet\..*From a terminal.*prowlet open/s,
    )
  })

  it('tries the session once for each time the window is shown', () => {
    const retry = render.newSignInRetry()
    assert.equal(retry.take(), true)
    // focus and visibility both tell of one showing
    assert.equal(retry.take(), false)
    assert.equal(retry.take(), false)
    retry.rearm()
    assert.equal(retry.take(), true)
    assert.equal(retry.take(), false)
  })
})

describe('where a list was left', () => {
  it('is restored on an entry gone back to, and not on one a click made', () => {
    const memory = render.newScrollMemory()
    memory.leave('#/backlog', 1500)
    assert.equal(memory.arrive('#/backlog', { seen: true }), 1500)
    assert.equal(memory.arrive('#/backlog', null), 0)
    assert.equal(memory.arrive('#/usage', { seen: true }), 0)
  })
})

describe('what is read, over a redraw', () => {
  const cases: [string, number[], number][] = [
    ['nothing in view is still there', [], 0],
    ['a row came in above', [44, 44, 44], 44],
    ['a row above went away', [-44, -44, -44], -44],
    ['only one row is still there', [44], 44],
    ['a group opened under the topmost row', [0, 206, 206], 0],
    ['a group closed under the topmost row', [0, -206, -206], 0],
    ['a row went away right after the topmost one', [0, -44, -44, -44], 0],
    ['the topmost row went to another place, the others stayed', [-300, 0, 0], 0],
    ['the topmost row went to another place, and one came in above the others', [-300, 44, 44], 44],
    ['two rows changed places', [44, -44, 0, 0], 0],
    ['the topmost moved and no two moved alike', [30, 80], 30],
  ]
  for (const [what, moves, by] of cases) {
    it(`scrolls by ${by} when ${what}`, () => {
      assert.equal(render.heldMove(moves), by)
    })
  }
})

describe('a review under way when the service stops', () => {
  const doc = {
    repo: 'acme/api',
    number: 7,
    title: 'Add a theme',
    jobs: [{ id: 1, state: 'reviewing', headSha: 'a'.repeat(40), at: '2026-12-07T12:00:00.000Z' }],
    outcomes: [],
    notifications: [],
    activity: [],
    review: { state: 'reviewing' },
    story: {
      state: { label: 'Reviewing now', next: 'It takes a few minutes.' },
      sameStop: null as string | null,
    },
  }

  it('is interrupted everywhere it was said to be running', () => {
    assert.equal(render.reviewWords({ state: 'reviewing' }), 'Reviewing now')
    assert.equal(render.setServiceRunning(false), true)
    assert.equal(render.reviewWords({ state: 'reviewing' }), 'Interrupted')
    assert.equal(render.againWords({ state: 'reviewing' }), 'Interrupted')
    const page = words(render.pullView(doc, 0))
    assert.match(page, /Interrupted.*prowlet status.*Copy command/)
    assert.doesNotMatch(page, /Reviewing now/)
    assert.equal(render.setServiceRunning(true), true)
    assert.match(words(render.pullView(doc, 0)), /Reviewing now/)
  })

  it('says beside the pull request what the dialog says about asking again', () => {
    const failed = {
      ...doc,
      jobs: [{ ...doc.jobs[0], state: 'failed' }],
      review: null,
      story: {
        state: { label: 'The review failed', next: 'Review again tries it again.' },
        sameStop: 'Expect the same stop, unless it changed.',
      },
    }
    const page = words(render.pullView(failed, 0))
    assert.match(page, /Expect the same stop/)
    assert.doesNotMatch(page, /tries it again/)
  })

  it('is told with the one command, and a button that copies it', () => {
    const alert = render.homeAlert({ health: health(stopped) })
    assert.match(textOf(alert), /If it does not come back, run prowlet status in a terminal\./)
    assert.equal(find([alert], (n) => n.attrs['data-copy'] === 'status').length, 1)
  })
})

describe('Review again after a stop with a fixed cause', () => {
  const action = { kind: 'review-again', repo: 'acme/api', number: 7 }
  const doc = (sameStop: string | null) => ({
    repo: 'acme/api',
    number: 7,
    story: { sameStop },
  })
  it('says in the question what to expect, and still asks', () => {
    const view = render.confirmView(action, doc('Expect the same stop, unless it changed.'))
    assert.match(
      view.text,
      /^Review acme\/api#7 again\?.*Expect the same stop, unless it changed\.$/,
    )
    assert.doesNotMatch(render.confirmView(action, doc(null)).text, /same stop/)
    assert.doesNotMatch(
      render.confirmView({ ...action, number: 8 }, doc('Expect the same stop.')).text,
      /same stop/,
    )
  })
})
