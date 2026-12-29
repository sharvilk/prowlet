// The menu bar's model: the icon for every state, the count, the spoken names, the rows and their words, and the one
// rule about clicks: only a GitHub pull request page is ever opened.

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  ICON_STATES,
  FIRST_RUN_ROW,
  NEEDS_ROWS_MAX,
  RECENT_ROWS_MAX,
  DOCTOR_HINT,
  NO_REPOS_HINT,
  NO_REPOS_LINE,
  REASON_MAX,
  ROW_HARD_MAX,
  SERVICE_HINT,
  SHORT_REASONS,
  ageShort,
  ageSpoken,
  buildMenuModel,
  fitPull,
  shortReason,
  unreachableModel,
} from '../../src/core/menubar-model.js'
import type { IconState, MenuInput, MenuModel, MenuRow } from '../../src/core/menubar-model.js'
import {
  NEEDS_YOU_SUMMARIES,
  unlistedExtensionSentence,
} from '../../src/core/publication-policy.js'
import { health, inbox, item, waiting } from '../menubarFixtures.js'

const ROOT = join(import.meta.dirname, '..', '..', '..')

const model = (parts: Parameters<typeof inbox>[0] = {}, rest: Partial<MenuInput> = {}): MenuModel =>
  buildMenuModel({
    inbox: inbox(parts),
    windowEnabled: true,
    dailyCap: 10,
    ...rest,
  })

const titles = (m: MenuModel): string[] =>
  m.rows.map((r) => (r.kind === 'separator' ? '---' : r.title))
const itemRow = (m: MenuModel, title: string): Extract<MenuRow, { kind: 'item' }> => {
  const found = m.rows.find((r) => r.kind === 'item' && r.title === title)
  assert.ok(found !== undefined && found.kind === 'item', `a row titled ${title}`)
  return found
}

describe('the icon state', () => {
  it('is one of the ten states, and each has its pictures at both sizes', () => {
    assert.deepEqual(
      [...ICON_STATES],
      [
        'idle',
        'needs',
        'reviewing',
        'needs-reviewing',
        'waiting',
        'retrying',
        'quiet',
        'approved',
        'paused',
        'problem',
      ],
    )
    for (const state of ICON_STATES) {
      for (const size of [20, 40]) {
        assert.ok(
          existsSync(join(ROOT, 'src', 'menubar-tiles', `${state}-${size}.png`)),
          `${state}-${size}.png`,
        )
      }
    }
  })

  it('is idle when nothing waits and nothing runs', () => {
    assert.equal(model().icon, 'idle')
  })

  it('shows the needs owl for any count', () => {
    for (const n of [1, 2, 9, 10, 150]) {
      assert.equal(model({ needsYou: waiting(Math.min(n, 5)), total: n }).icon, 'needs')
    }
  })

  it('shows reviewing while a review runs and nothing waits', () => {
    assert.equal(
      model({ health: { queue: { reviewing: 1, queued: 0, backlog: 0, failed: 0 } } }).icon,
      'reviewing',
    )
  })

  it('lets what needs you win over a review in progress', () => {
    const m = model({
      needsYou: waiting(2),
      health: { queue: { reviewing: 1, queued: 0, backlog: 0, failed: 0 } },
    })
    assert.equal(m.icon, 'needs-reviewing')
    assert.equal(m.spoken, 'PRowlet, 2 need you, reviewing a pull request')
  })

  it('shows paused for either pause, which lasts until resumed, and waiting for the usage limit, which ends by itself', () => {
    const paused = (by: 'you' | 'prowlet'): Partial<ReturnType<typeof health>> => ({
      paused: { by, since: null },
    })
    assert.equal(model({ health: paused('you') }).icon, 'paused')
    assert.equal(model({ health: paused('prowlet') }).icon, 'paused')
    assert.equal(
      model({ health: { usageLimit: { until: '2026-12-09T20:00:00.000Z' } } }).icon,
      'waiting',
    )
  })

  it('shows problem for each hold that needs the owner, and it wins over a pause and a count', () => {
    const holds: Partial<ReturnType<typeof health>>[] = [
      { service: { running: false, pid: null } },
      { adminSwitchedOff: true },
      { breaker: { until: null } },
    ]
    for (const hold of holds) {
      assert.equal(model({ health: hold }).icon, 'problem', JSON.stringify(hold))
      assert.equal(
        model({ needsYou: waiting(2), health: { ...hold, paused: { by: 'you', since: null } } })
          .icon,
        'problem',
      )
    }
  })

  it('does not call a throttle or a waiting reserve a problem', () => {
    assert.equal(
      model({ health: { throttle: { until: '2026-12-09T11:00:00.000Z' } } }).icon,
      'retrying',
    )
  })
})

describe('the count and the spoken name', () => {
  const spoken = (parts: Parameters<typeof inbox>[0]): string => model(parts).spoken

  it('writes no number beside the icon, however many wait, under either model version', () => {
    for (const total of [0, 1, 2, 99, 150]) {
      for (const states of [1, 2] as const) {
        const m = model({ needsYou: waiting(Math.min(total, 5)), total }, { states })
        // the key stays: an applet already installed reads it
        assert.equal(m.countText, '', String(total))
      }
    }
  })

  it('names how many are under review only with several places', () => {
    const queue = { reviewing: 2, queued: 0, backlog: 0, failed: 0 }
    assert.equal(spoken({ health: { places: 3, queue } }), 'PRowlet, reviewing 2 pull requests')
    // one place: a big review standing aside makes two, in today's words
    assert.equal(spoken({ health: { queue } }), 'PRowlet, reviewing a pull request')
  })

  it('names the icon in words, the count included', () => {
    assert.equal(spoken({}), 'PRowlet, all clear')
    assert.equal(spoken({ needsYou: waiting(1) }), 'PRowlet, 1 pull request needs you')
    assert.equal(spoken({ needsYou: waiting(2) }), 'PRowlet, 2 pull requests need you')
    assert.equal(
      spoken({ health: { queue: { reviewing: 1, queued: 0, backlog: 0, failed: 0 } } }),
      'PRowlet, reviewing a pull request',
    )
    assert.equal(
      spoken({ health: { paused: { by: 'you', since: null } } }),
      'PRowlet, paused by you',
    )
    assert.equal(
      spoken({ needsYou: waiting(2), health: { paused: { by: 'you', since: null } } }),
      'PRowlet, paused by you, 2 need you',
    )
    assert.equal(
      spoken({ health: { usageLimit: { until: '2026-12-09T20:00:00.000Z' } } }),
      'PRowlet, waiting for Claude, usage limit reached',
    )
    assert.equal(
      spoken({ health: { service: { running: false, pid: null } } }),
      'PRowlet, problem: service is not running',
    )
    assert.equal(
      spoken({ needsYou: waiting(2), health: { service: { running: false, pid: null } } }),
      'PRowlet, problem: service is not running, 2 need you',
    )
  })

  it('says how many in the spoken name and the menu', () => {
    for (const n of [2, 7, 9, 150]) {
      const m = model({ needsYou: waiting(Math.min(n, 5)), total: n })
      assert.ok(m.spoken.includes(`${n} pull requests need you`), m.spoken)
      assert.ok(titles(m).includes(`Needs you (${n})`))
    }
  })

  it('says "pull request 412" in a row, never "#412"', () => {
    const m = model({ needsYou: [item({ number: 412, why: NEEDS_YOU_SUMMARIES.too_big })] })
    const row = itemRow(m, 'acme/api #412 · Too big to review in full · 2 h')
    assert.equal(
      row.spoken,
      'Needs you: acme/api, pull request 412, Too big to review in full, waiting 2 hours',
    )
    assert.ok(m.rows.every((r) => r.kind === 'separator' || !r.spoken.includes('#')))
  })
})

describe('the rows', () => {
  it('lay out the approved menu: status, needs you, recent, then the actions', () => {
    const m = model({
      needsYou: [
        item({ number: 412, why: NEEDS_YOU_SUMMARIES.too_big, ageMs: 7_200_000 }),
        item({
          number: 58,
          repo: 'acme/web',
          kind: 'draft_ready',
          counts: { minor: 1 },
          ageMs: 1_200_000,
        }),
      ],
      recent: [item({ number: 31, repo: 'acme/auth', kind: 'approved', ageMs: 720_000 })],
    })
    assert.deepEqual(titles(m), [
      'Running · 7 of 10 reviews today',
      '---',
      'Needs you (2)',
      'acme/api #412 · Too big to review in full · 2 h',
      'acme/web #58 · 1 finding · draft ready · 20 min',
      'Recent',
      'Approved · acme/auth #31 · 12 min',
      '---',
      'Open PRowlet',
      'Pause reviewing',
      'Quit (reviews keep running)',
    ])
  })

  it('give each row its action: the window, the pull request, pause, quit', () => {
    const m = model({ needsYou: [item({ number: 412, why: NEEDS_YOU_SUMMARIES.fork })] })
    assert.deepEqual(itemRow(m, 'Running · 7 of 10 reviews today').action, { type: 'open' })
    assert.deepEqual(itemRow(m, 'acme/api #412 · From a fork · 2 h').action, {
      type: 'link',
      url: 'https://github.com/acme/api/pull/412',
    })
    assert.deepEqual(itemRow(m, 'Open PRowlet').action, { type: 'open' })
    assert.equal(itemRow(m, 'Open PRowlet').key, 'o')
    assert.deepEqual(itemRow(m, 'Pause reviewing').action, { type: 'pause' })
    assert.deepEqual(itemRow(m, 'Quit (reviews keep running)').action, { type: 'quit' })
  })

  it('offers Resume reviewing while paused, and Pause reviewing otherwise', () => {
    const paused = model({ health: { paused: { by: 'you', since: null } } })
    assert.deepEqual(itemRow(paused, 'Resume reviewing').action, { type: 'resume' })
    assert.ok(!titles(paused).includes('Pause reviewing'))
    assert.ok(titles(model()).includes('Pause reviewing'))
  })

  it('says so when nothing needs you, and hides an empty Recent', () => {
    const t = titles(model())
    assert.ok(t.includes('Nothing needs you'))
    assert.ok(!t.includes('Recent'))
    assert.ok(!t.some((x) => x.startsWith('Needs you')))
  })

  it('caps the needs-you rows and points at the window for the rest', () => {
    const m = model({ needsYou: waiting(8) })
    const rows = m.rows.filter((r) => r.kind === 'item' && r.title.startsWith('acme/api #'))
    assert.equal(rows.length, NEEDS_ROWS_MAX)
    assert.ok(titles(m).includes('Needs you (8)'))
    assert.deepEqual(itemRow(m, 'See all 8 in PRowlet').action, { type: 'open' })
    assert.ok(
      !titles(model({ needsYou: waiting(NEEDS_ROWS_MAX) })).some((t) => t.startsWith('See all')),
    )
  })

  it('counts the pull requests that wait, even when fewer are listed', () => {
    const m = model({ needsYou: waiting(3), total: 40 })
    assert.ok(titles(m).includes('Needs you (40)'))
    assert.equal(m.spoken, 'PRowlet, 40 pull requests need you')
  })

  it('caps Recent at three rows and uses plain words', () => {
    const kinds = ['approved', 'posted', 'no_findings', 'draft_ready', 'failed'] as const
    const m = model({ recent: kinds.map((kind, i) => item({ number: 200 + i, kind })) })
    const recent = m.rows.filter((r) => r.kind === 'item' && / · acme\/api #2\d\d · /.test(r.title))
    assert.equal(recent.length, RECENT_ROWS_MAX)
    assert.ok(titles(m).includes('Approved · acme/api #200 · 2 h'))
    assert.ok(titles(m).includes('Commented · acme/api #201 · 2 h'))
    assert.ok(titles(m).includes('No findings · acme/api #202 · 2 h'))
    const more = model({
      recent: [item({ number: 5, kind: 'failed' }), item({ number: 6, kind: 'draft_ready' })],
    })
    assert.ok(titles(more).includes('Failed · acme/api #5 · 2 h'))
    assert.ok(titles(more).includes('Draft ready · acme/api #6 · 2 h'))
  })

  it('keeps every row to one short line', () => {
    const m = model({
      needsYou: waiting(5).map((i) => ({ ...i, why: 'x'.repeat(500) })),
      recent: [item({ number: 9, repo: 'a'.repeat(39) + '/' + 'b'.repeat(100) })],
    })
    for (const row of m.rows) {
      if (row.kind !== 'separator') assert.ok([...row.title].length <= ROW_HARD_MAX, row.title)
    }
  })
})

describe('the status line', () => {
  const status = (parts: Parameters<typeof inbox>[0], rest: Partial<MenuInput> = {}): string =>
    titles(model(parts, rest))[0] as string

  it('says how many reviews ran today, against the daily cap when there is one', () => {
    assert.equal(status({}), 'Running · 7 of 10 reviews today')
    assert.equal(status({}, { dailyCap: null }), 'Running · 7 reviews today')
    assert.equal(
      status({ health: { today: { ...health().today, reviews: 1 } } }, { dailyCap: null }),
      'Running · 1 review today',
    )
  })

  it('names the pull request while a review runs', () => {
    const running = { health: { queue: { reviewing: 1, queued: 0, backlog: 0, failed: 0 } } }
    assert.equal(
      status(running, { reviewing: [{ repo: 'acme/api', number: 412 }] }),
      'Reviewing acme/api #412',
    )
    assert.equal(status(running), 'Reviewing', 'no name known: the plain word')
    assert.equal(
      status(
        { health: { queue: { reviewing: 2, queued: 0, backlog: 0, failed: 0 } } },
        {
          reviewing: [
            { repo: 'acme/api', number: 412 },
            { repo: 'acme/web', number: 58 },
          ],
        },
      ),
      'Reviewing 2 pull requests',
    )
  })

  it('says the daily limit is reached, and it is not a problem', () => {
    const spent = { health: { today: { ...health().today, reviews: 10 } } }
    assert.equal(status(spent), 'Daily limit reached (10 of 10)')
    assert.equal(
      status({ health: { today: { ...health().today, reviews: 9 } } }),
      'Running · 9 of 10 reviews today',
    )
    const m = model(spent)
    assert.equal(m.icon, 'idle')
    assert.equal(m.attention, 'none')
    assert.equal(status(spent, { dailyCap: null }), 'Running · 10 reviews today')
  })

  it('says nothing has run yet on a first run, with the row that explains it', () => {
    const fresh = {
      health: {
        today: { reviews: 0, attempts: 0, outputTokens: null, costUsd: null, partial: false },
      },
    }
    const m = model(fresh)
    assert.equal(titles(m)[0], 'Running · no reviews yet')
    assert.equal(FIRST_RUN_ROW, 'Reviews start with new pull requests')
    assert.ok(titles(m).includes('Nothing needs you'))
    assert.ok(titles(m).includes(FIRST_RUN_ROW))
    assert.ok(!titles(m).includes('Recent'))
    const row = itemRow(m, FIRST_RUN_ROW)
    assert.equal(row.action, undefined)
    for (const other of [
      model({ ...fresh, recent: [item({ number: 3, kind: 'approved' })] }),
      model({ ...fresh, needsYou: waiting(1) }),
      model({ health: { today: { ...fresh.health.today, attempts: 1 } } }),
      model(),
    ]) {
      assert.ok(!titles(other).includes(FIRST_RUN_ROW))
      assert.notEqual(titles(other)[0], 'Running · no reviews yet')
    }
  })

  it('says what is wrong with GitHub: a sign-in that is gone or another account is a problem', () => {
    for (const kind of ['token_unavailable', 'account_unavailable', 'auth'] as const) {
      const m = model({}, { githubFailure: kind })
      assert.equal(titles(m)[0], 'GitHub sign-in expired', kind)
      assert.equal(m.icon, 'problem')
      assert.equal(m.attention, 'problem')
      assert.equal(m.spoken, 'PRowlet, problem: GitHub sign-in expired')
      assert.ok(titles(m).includes('Open PRowlet to see why'))
    }
    const other = model({}, { githubFailure: 'account_mismatch' })
    assert.equal(titles(other)[0], 'GitHub is another account')
    assert.equal(other.icon, 'problem')
    assert.equal(other.spoken, 'PRowlet, problem: GitHub is answering as another account')
    assert.ok(titles(other).includes('Open PRowlet to see why'))
  })

  it('says GitHub is unreachable or rate-limiting and retrying, without a problem icon', () => {
    const cases: [Partial<MenuInput>, string][] = [
      [{ githubFailure: 'network' }, 'GitHub unreachable · retrying'],
      [{ githubFailure: 'server' }, 'GitHub unreachable · retrying'],
      [{ githubFailure: 'rate_limited' }, 'GitHub is rate-limiting · retrying'],
    ]
    for (const [rest, line] of cases) {
      const m = model({}, rest)
      assert.equal(titles(m)[0], line)
      assert.equal(m.icon, 'retrying')
      assert.match(m.spoken, /^PRowlet, (GitHub unreachable|GitHub is rate-limiting), retrying$/)
      assert.equal(m.attention, 'none')
      assert.ok(titles(m).includes('Open PRowlet'))
    }
    const held = model({
      health: {
        reserve: {
          until: '2026-12-09T11:00:00.000Z',
          remaining: 1,
          limit: 5000,
          budget: null,
          dry: false,
        },
      },
    })
    assert.equal(titles(held)[0], 'GitHub is rate-limiting · retrying')
    assert.equal(held.icon, 'retrying')
  })

  it('leaves a failure that is not about the account or the connection out of it', () => {
    for (const kind of ['forbidden', 'bad_response', 'bad_request', null] as const) {
      assert.equal(titles(model({}, { githubFailure: kind }))[0], 'Running · 7 of 10 reviews today')
    }
  })

  it('lets a harder condition win over a GitHub one, and a GitHub problem over a pause', () => {
    const down = model(
      { health: { service: { running: false, pid: null } } },
      { githubFailure: 'auth' },
    )
    assert.equal(titles(down)[0], "PRowlet isn't running")
    const paused = model(
      { health: { paused: { by: 'you', since: null } } },
      { githubFailure: 'auth' },
    )
    assert.equal(titles(paused)[0], 'GitHub sign-in expired')
    const quiet = model(
      { health: { paused: { by: 'you', since: null } } },
      { githubFailure: 'network' },
    )
    assert.equal(titles(quiet)[0], 'Paused · reviews wait')
  })

  it('says what holds reviews, in the menu wording', () => {
    assert.equal(
      status({ health: { paused: { by: 'you', since: null } } }),
      'Paused · reviews wait',
    )
    assert.equal(
      status({ health: { paused: { by: 'prowlet', since: null } } }),
      'Paused · usage limit · reviews wait',
    )
    assert.equal(
      status({ health: { usageLimit: { until: '2026-12-09T20:00:00.000Z' } } }),
      'Waiting for Claude until 20:00',
    )
    assert.equal(
      status({ health: { service: { running: false, pid: null } } }),
      "PRowlet isn't running",
    )
    assert.equal(
      status({ health: { adminSwitchedOff: true } }),
      'Paused · Claude is off for this account',
    )
    assert.equal(status({ health: { breaker: { until: null } } }), 'Paused · reviews keep failing')
  })

  it('names the way to the fix on the row that opens the window', () => {
    const down = model({ health: { service: { running: false, pid: null } } })
    assert.equal(titles(down)[1], SERVICE_HINT)
    assert.ok(!titles(down).includes('Open PRowlet'))
    assert.ok(
      titles(model({ health: { breaker: { until: null } } })).includes('Open PRowlet to see why'),
    )
  })
})

describe('the window switched off ([window] enabled = false)', () => {
  const off = (parts: Parameters<typeof inbox>[0] = {}): MenuModel =>
    model(parts, { windowEnabled: false })

  it('says so in the status line and opens no window from any row', () => {
    const m = off({ needsYou: waiting(8) })
    assert.equal(titles(m)[0], 'Window is off · 7 of 10 reviews today')
    assert.equal((m.rows[0] as { action?: unknown }).action, undefined)
    assert.ok(!titles(m).includes('Open PRowlet'))
    assert.ok(!titles(m).some((t) => t.startsWith('See all')))
    for (const row of m.rows) {
      if (row.kind === 'item') assert.notDeepEqual(row.action, { type: 'open' }, row.title)
    }
  })

  it('still opens a pull request and still pauses', () => {
    const m = off({ needsYou: [item({ number: 412, why: NEEDS_YOU_SUMMARIES.fork })] })
    assert.deepEqual(itemRow(m, 'acme/api #412 · From a fork · 2 h').action, {
      type: 'link',
      url: 'https://github.com/acme/api/pull/412',
    })
    assert.deepEqual(itemRow(m, 'Pause reviewing').action, { type: 'pause' })
  })

  it('does not offer a window it cannot open for a notice with no pull request', () => {
    const m = off({ needsYou: [item({ number: 1, repo: null, title: 'PRowlet notice' })] })
    const row = m.rows.find((r) => r.kind === 'item' && r.title.startsWith('PRowlet notice'))
    assert.ok(row !== undefined && row.kind === 'item')
    assert.equal(row.action, undefined)
  })
})

describe('what a click may open', () => {
  const urlOf = (url: string | null): MenuRow | undefined =>
    model({ needsYou: [item({ number: 412, url })] }).rows.find(
      (r) => r.kind === 'item' && r.title.startsWith('acme/api #412'),
    )

  it('is a GitHub pull request page', () => {
    const row = urlOf('https://github.com/acme/api/pull/412')
    assert.ok(row?.kind === 'item')
    assert.deepEqual(row.action, { type: 'link', url: 'https://github.com/acme/api/pull/412' })
  })

  it('is never anything else: the row opens the window instead', () => {
    const refused = [
      'http://github.com/acme/api/pull/412',
      'https://evil.example/acme/api/pull/412',
      'https://github.com.evil.example/acme/api/pull/412',
      'https://github.com/acme/api/pull/412?x=1',
      'https://github.com/acme/api/pull/412#files',
      'https://github.com/acme/api/issues/412',
      'https://user@github.com/acme/api/pull/412',
      'https://github.com:444/acme/api/pull/412',
      'https://github.com/acme/api/pull/0',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'x-apple.systempreferences:',
      '',
      null,
    ]
    for (const url of refused) {
      const row = urlOf(url)
      assert.ok(row?.kind === 'item', String(url))
      assert.deepEqual(row.action, { type: 'open' }, String(url))
    }
  })

  it('never puts a refused address anywhere in the model', () => {
    const text = JSON.stringify(
      model({ needsYou: [item({ number: 412, url: 'https://evil.example/x' })] }),
    )
    assert.ok(!text.includes('evil.example'))
  })
})

describe('the words', () => {
  it('give every reason PRowlet has a short phrase, and the sentences it knows map to it', () => {
    for (const [reason, sentence] of Object.entries(NEEDS_YOU_SUMMARIES)) {
      const short = SHORT_REASONS[reason as keyof typeof SHORT_REASONS]
      assert.ok(short !== undefined && short.length <= REASON_MAX, reason)
      assert.equal(shortReason(sentence), short)
      assert.ok(!/needs your own review/.test(short), reason)
    }
  })

  it('gives the sentence that names an unlisted extension the short phrase of its reason', () => {
    for (const ext of ['yml', 'a-long-extension']) {
      assert.equal(shortReason(unlistedExtensionSentence(ext)), SHORT_REASONS.files_not_ordinary)
    }
  })

  it('shortens a sentence it does not know by dropping the tail, never inventing words', () => {
    assert.equal(
      shortReason('A new thing happened, so it needs your own review.'),
      'A new thing happened',
    )
    assert.equal(shortReason('Nothing special.'), 'Nothing special')
    assert.equal(shortReason('y'.repeat(200)), 'Needs your own review')
  })

  it('writes waits as `now`, minutes, hours, `yesterday`, days and weeks', () => {
    const minute = 60_000
    const cases: [number, string][] = [
      [0, 'now'],
      [59_000, 'now'],
      [minute, '1 min'],
      [59 * minute, '59 min'],
      [60 * minute, '1 h'],
      [23 * 60 * minute, '23 h'],
      [24 * 60 * minute, 'yesterday'],
      [3 * 24 * 60 * minute, '3 d'],
      [14 * 24 * 60 * minute, '2 wk'],
    ]
    for (const [ms, text] of cases) assert.equal(ageShort(ms), text, String(ms))
    assert.equal(ageShort(-5), 'now')
  })

  it('spells the same waits for a screen reader', () => {
    assert.equal(ageSpoken(30_000), 'less than a minute')
    assert.equal(ageSpoken(60_000), '1 minute')
    assert.equal(ageSpoken(12 * 60_000), '12 minutes')
    assert.equal(ageSpoken(60 * 60_000), '1 hour')
    assert.equal(ageSpoken(2 * 60 * 60_000), '2 hours')
    assert.equal(ageSpoken(50 * 60 * 60_000), '2 days')
  })

  it('cleans text from outside: control, bidirectional and invisible characters never reach a row', () => {
    const hostile = `acme/${String.fromCharCode(0x202e)}api${String.fromCharCode(0x200b)}${String.fromCharCode(10)}`
    const why = `Bad${String.fromCharCode(0x202e, 7)} reason, so it needs your own review.`
    const m = model({ needsYou: [item({ number: 3, repo: hostile, why })] })
    const invisible = /[\p{Cc}\u202a-\u202e\u2066-\u2069\u200b-\u200f]/u
    const rows = m.rows.filter((r) => r.kind === 'item' && r.title.startsWith('acme/api #3'))
    assert.equal(rows.length, 1, 'the control: the cleaned row is there')
    for (const row of m.rows) {
      if (row.kind === 'separator') continue
      assert.ok(!invisible.test(row.title), row.title)
      assert.ok(!invisible.test(row.spoken), row.spoken)
    }
  })

  it('has a fixed menu for when the applet cannot read the model', () => {
    const m = unreachableModel()
    assert.equal(m.icon, 'problem')
    assert.deepEqual(titles(m), [
      "Can't reach PRowlet",
      DOCTOR_HINT,
      '---',
      'Quit (reviews keep running)',
    ])
    assert.ok((ICON_STATES as readonly IconState[]).includes(m.icon))
  })
})

describe('a draft-ready row', () => {
  const rowOf = (over: Parameters<typeof item>[0]): string =>
    (
      model({ needsYou: [item(over)] }).rows.find(
        (r) => r.kind === 'item' && r.title.startsWith('acme/'),
      ) as { title: string }
    ).title

  it('keeps its reason and says the draft is ready', () => {
    assert.equal(
      rowOf({
        number: 58,
        repo: 'acme/web',
        kind: 'draft_ready',
        why: NEEDS_YOU_SUMMARIES.sensitive_files,
        ageMs: 7_200_000,
      }),
      'acme/web #58 · Sensitive files · draft ready · 2 h',
    )
    assert.equal(
      rowOf({ number: 9, kind: 'draft_ready', why: NEEDS_YOU_SUMMARIES.gate_reasons }),
      'acme/api #9 · Partial review · draft ready · 2 h',
    )
    assert.equal(
      rowOf({ number: 9, kind: 'draft_ready', why: NEEDS_YOU_SUMMARIES.gate_stop }),
      'acme/api #9 · Serious concern · draft ready · 2 h',
    )
  })

  it('keeps the reason when the count of findings is known too, and shows the count only without one', () => {
    assert.equal(
      rowOf({
        number: 9,
        kind: 'draft_ready',
        why: NEEDS_YOU_SUMMARIES.fork,
        counts: { minor: 2 },
      }),
      'acme/api #9 · From a fork · draft ready · 2 h',
    )
    assert.equal(
      rowOf({ number: 9, kind: 'draft_ready', counts: { minor: 2, nit: 1 } }),
      'acme/api #9 · 3 findings · draft ready · 2 h',
    )
    assert.equal(rowOf({ number: 9, kind: 'draft_ready' }), 'acme/api #9 · Draft ready · 2 h')
  })

  it('says it in the spoken row too', () => {
    const m = model({
      needsYou: [item({ number: 9, kind: 'draft_ready', why: NEEDS_YOU_SUMMARIES.fork })],
    })
    const row = m.rows.find((r) => r.kind === 'item' && r.title.startsWith('acme/api #9'))
    assert.ok(row?.kind === 'item')
    assert.equal(
      row.spoken,
      'Needs you: acme/api, pull request 9, From a fork, draft ready, waiting 2 hours',
    )
  })

  it('shortens the marker, never the reason or the wait, when the row would be too long', () => {
    const over = {
      number: 4821,
      repo: 'acme/web-application',
      kind: 'draft_ready' as const,
      ageMs: 25 * 3_600_000,
    }
    const m = model({
      needsYou: [item({ ...over, why: NEEDS_YOU_SUMMARIES.teams_not_listable })],
    })
    const row = m.rows.find((r) => r.kind === 'item' && r.spoken.startsWith('Needs you: '))
    assert.ok(row?.kind === 'item')
    assert.equal(row.title, '…tion #4821 · Team request unconfirmed · yesterday')
    assert.ok(row.spoken.includes('Team request unconfirmed, draft ready'), row.spoken)
  })
})

describe('the length of a row', () => {
  it('keeps the approved example rows whole', () => {
    const rows = model({
      needsYou: [
        item({ number: 412, why: NEEDS_YOU_SUMMARIES.too_big }),
        item({
          number: 58,
          repo: 'acme/web',
          kind: 'draft_ready',
          why: NEEDS_YOU_SUMMARIES.sensitive_files,
        }),
      ],
      recent: [item({ number: 31, repo: 'acme/auth', kind: 'approved', ageMs: 720_000 })],
    }).rows.flatMap((r) => (r.kind === 'item' ? [r.title] : []))
    assert.ok(rows.includes('acme/api #412 · Too big to review in full · 2 h'))
    assert.ok(rows.includes('acme/web #58 · Sensitive files · draft ready · 2 h'))
    assert.ok(rows.includes('Approved · acme/auth #31 · 12 min'))
  })

  it('drops the owner before anything else gives way', () => {
    const m = model({
      needsYou: [
        item({
          number: 20629,
          repo: 'acme-platform-team/api',
          why: 'You are no longer a requested reviewer of the pull request, so the review stays a private draft for you to send.',
          ageMs: 5 * 86_400_000,
        }),
      ],
    })
    assert.ok(titles(m).includes('api #20629 · Review no longer asked · 5 d'))
    const row = itemRow(m, 'api #20629 · Review no longer asked · 5 d')
    assert.equal(
      row.spoken,
      'Needs you: acme-platform-team/api, pull request 20629, Review no longer asked, waiting 5 days',
    )
  })

  it('takes the reason from a sentence that has more after it', () => {
    const m = model({
      needsYou: [
        item({
          number: 7,
          why: `${NEEDS_YOU_SUMMARIES.fork} 1 local path was replaced with markers (home-path x1).`,
        }),
      ],
    })
    assert.ok(titles(m).includes('acme/api #7 · From a fork · 2 h'))
  })

  it("counts a draft's findings when its sentence says what changed, not why it waits", () => {
    const m = model({
      needsYou: [
        item({
          number: 7,
          kind: 'draft_ready',
          why: 'Since the last review: fixed 1, still open 2.',
          counts: { minor: 2 },
        }),
      ],
    })
    assert.ok(titles(m).includes('acme/api #7 · 2 findings · draft ready · 2 h'))
  })
})

describe('a pause', () => {
  const NOW = Date.parse('2026-12-09T10:00:00.000Z')
  const since = (ms: number): string => new Date(NOW - ms).toISOString()
  const pausedModel = (
    by: 'you' | 'prowlet',
    ms: number | null,
    queued = 26,
    rest: Partial<MenuInput> = {},
  ): MenuModel =>
    model(
      {
        health: {
          paused: { by, since: ms === null ? null : since(ms) },
          queue: { reviewing: 0, queued, backlog: 0, failed: 0 },
        },
      },
      rest,
    )

  it('says since when and how many reviews wait, at every age', () => {
    const day = 86_400_000
    const cases: [number | null, string][] = [
      [30_000, 'Paused just now · 26 waiting'],
      [59 * 60_000, 'Paused 59 min ago · 26 waiting'],
      [23 * 3_600_000, 'Paused 23 h ago · 26 waiting'],
      [day, 'Paused yesterday · 26 waiting'],
      [6 * day, 'Paused 6 d ago · 26 waiting'],
      [40 * day, 'Paused 5 wk ago · 26 waiting'],
      [null, 'Paused · 26 waiting'],
    ]
    for (const [ms, line] of cases) assert.equal(titles(pausedModel('you', ms))[0], line)
    assert.equal(titles(pausedModel('you', day * 6, 0))[0], 'Paused 6 d ago · reviews wait')
    assert.equal(
      titles(pausedModel('prowlet', day * 6))[0],
      'Paused 6 d ago · usage limit · 26 waiting',
    )
    const first = pausedModel('you', day * 6).rows[0]
    assert.equal(
      first?.kind === 'item' && first.spoken,
      'Paused by you 6 days ago, 26 reviews waiting',
    )
  })

  it('says no age for a pause that starts in the future', () => {
    assert.equal(titles(pausedModel('you', -3_600_000))[0], 'Paused · 26 waiting')
  })

  it('puts Resume directly under that line, once', () => {
    for (const rest of [{}, { windowEnabled: false }]) {
      const m = pausedModel('you', 1000, 1, rest)
      assert.equal(titles(m)[1], 'Resume reviewing')
      assert.equal(titles(m).filter((t) => t === 'Resume reviewing').length, 1)
      assert.ok(!titles(m).includes('Pause reviewing'))
    }
  })

  it('says when a usage limit lifts', () => {
    const m = model({ health: { usageLimit: { until: '2026-12-09T13:00:00.000Z' } } })
    assert.equal(titles(m)[0], 'Waiting for Claude until 13:00')
    assert.equal(titles(m)[1], 'Check now')
  })
})

describe('a menu no row of which can help says what to run', () => {
  const down = { health: { service: { running: false, pid: null } } }

  it('offers no window while the service is stopped, which serves it', () => {
    const m = model({ ...down, needsYou: waiting(8) })
    assert.equal(titles(m)[1], SERVICE_HINT)
    for (const row of m.rows) {
      if (row.kind === 'item') assert.notDeepEqual(row.action, { type: 'open' }, row.title)
    }
    assert.ok(titles(m).includes('3 more: run prowlet inbox in Terminal'))
  })

  it('names doctor for a problem while the window is off', () => {
    const off = model({}, { windowEnabled: false, githubFailure: 'auth' })
    assert.equal(titles(off)[1], DOCTOR_HINT)
    assert.ok(!titles(model({}, { githubFailure: 'auth' })).includes(DOCTOR_HINT))
    assert.ok(titles(unreachableModel()).includes(DOCTOR_HINT))
  })

  it('says no repository is set up, and does not promise reviews', () => {
    const fresh = {
      health: {
        today: { reviews: 0, attempts: 0, outputTokens: null, costUsd: null, partial: false },
      },
    }
    const m = model(fresh, { noRepos: true })
    assert.deepEqual(titles(m).slice(0, 2), [NO_REPOS_LINE, NO_REPOS_HINT])
    assert.ok(!titles(m).includes(FIRST_RUN_ROW))
  })

  it('still says a review runs or the daily limit is reached while the window is off', () => {
    const off = { windowEnabled: false }
    assert.equal(
      titles(
        model({ health: { queue: { reviewing: 1, queued: 0, backlog: 0, failed: 0 } } }, off),
      )[0],
      'Reviewing',
    )
    assert.equal(
      titles(model({ health: { today: { ...health().today, reviews: 10 } } }, off))[0],
      'Daily limit reached (10 of 10)',
    )
  })

  it('says Claude is rate-limiting while a throttle holds', () => {
    const m = model({ health: { throttle: { until: '2026-12-09T11:00:00.000Z' } } })
    assert.equal(titles(m)[0], 'Claude is rate-limiting · retrying')
    assert.equal(m.icon, 'retrying')
  })
})

describe('the words for speech', () => {
  it('says one needs you, and names the repository under review whole', () => {
    const paused = model({
      needsYou: waiting(1),
      health: { paused: { by: 'you', since: null } },
    })
    assert.equal(paused.spoken, 'PRowlet, paused by you, 1 needs you')
    const repo = `acme/${'r'.repeat(90)}`
    const m = model(
      { health: { queue: { reviewing: 1, queued: 0, backlog: 0, failed: 0 } } },
      { reviewing: [{ repo, number: 4 }] },
    )
    const first = m.rows[0]
    assert.equal(first?.kind === 'item' && first.spoken, `Reviewing ${repo}, pull request 4`)
  })
})

describe('what the applet announces', () => {
  it('is a problem, or something waiting, whatever the icon shows', () => {
    assert.equal(model().attention, 'none')
    assert.equal(model({ needsYou: waiting(2) }).attention, 'needs')
    assert.equal(
      model({ needsYou: waiting(2), health: { paused: { by: 'you', since: null } } }).attention,
      'needs',
      'a pause hides the count tile, not the need',
    )
    assert.equal(model({ health: { paused: { by: 'you', since: null } } }).attention, 'none')
    assert.equal(model({ health: { service: { running: false, pid: null } } }).attention, 'problem')
    assert.equal(
      model({ needsYou: waiting(2), health: { breaker: { until: null } } }).attention,
      'problem',
      'a problem comes before the count',
    )
    assert.equal(unreachableModel().attention, 'problem')
  })
})

describe('the spoken name of a recent row', () => {
  it('says how long ago, in words', () => {
    const m = model({
      recent: [item({ number: 31, repo: 'acme/auth', kind: 'approved', ageMs: 720_000 })],
    })
    const row = m.rows.find((r) => r.kind === 'item' && r.title.startsWith('Approved'))
    assert.ok(row?.kind === 'item')
    assert.equal(row.spoken, 'Approved: acme/auth, pull request 31, 12 minutes ago')
  })
})

describe('a long owner or repository name', () => {
  const status = (parts: Parameters<typeof inbox>[0], rest: Partial<MenuInput> = {}): string =>
    titles(model(parts, rest))[0] as string
  const owner39 = 'o'.repeat(39)
  const longRepo = `acme/${'r'.repeat(95)}`
  const longBoth = `${owner39}/${'r'.repeat(100)}`

  it('shortens the repository first, keeping the owner when there is room, and the number always', () => {
    assert.equal(fitPull('acme/api', 412, 30), 'acme/api #412')
    const cut = fitPull(longRepo, 412, 30)
    assert.equal([...cut].length, 30)
    assert.ok(cut.startsWith('acme/…') && cut.endsWith('rrr #412'), cut)
  })

  it('keeps the end of the repository when the owner leaves no room', () => {
    const cut = fitPull(longBoth, 7, 24)
    assert.equal([...cut].length, 24)
    assert.ok(cut.startsWith('…rrr') && cut.endsWith(' #7'), cut)
  })

  it('never lets a row pass 50 characters and always shows the number, the draft marker and the wait', () => {
    for (const repo of [longRepo, longBoth, `${owner39}/api`]) {
      const m = model({
        needsYou: [
          item({
            kind: 'draft_ready',
            why: NEEDS_YOU_SUMMARIES.gate_reasons,
            repo,
            number: 4821,
            ageMs: 3 * 3_600_000,
          }),
        ],
        recent: [item({ kind: 'approved', repo, number: 4821, ageMs: 600_000 })],
      })
      for (const row of m.rows) {
        if (row.kind === 'separator') continue
        assert.ok([...row.title].length <= ROW_HARD_MAX, row.title)
      }
      const needs = m.rows.find((r) => r.kind === 'item' && r.spoken.startsWith('Needs you: '))
      assert.ok(
        needs?.kind === 'item' && needs.title.includes(' #4821') && needs.title.endsWith(' · 3 h'),
        String(needs?.kind === 'item' && needs.title),
      )
      const recent = m.rows.find((r) => r.kind === 'item' && r.title.startsWith('Approved'))
      assert.ok(
        recent?.kind === 'item' &&
          recent.title.includes(' #4821') &&
          recent.title.endsWith(' · 10 min'),
        String(recent?.kind === 'item' && recent.title),
      )
    }
  })

  it('caps the status line at 50 characters while it reviews such a repository', () => {
    for (const repo of [longRepo, longBoth]) {
      const line = status(
        { health: { queue: { reviewing: 1, queued: 0, backlog: 0, failed: 0 } } },
        { reviewing: [{ repo, number: 4821 }] },
      )
      assert.ok([...line].length <= ROW_HARD_MAX, line)
      assert.ok(line.startsWith('Reviewing ') && line.endsWith(' #4821'), line)
    }
  })
})

describe('the row that asks Claude during a usage-limit wait', () => {
  const usageLimit = { until: '2026-12-09T20:00:00.000Z' }
  const row = (health: Parameters<typeof inbox>[0]) =>
    model(health).rows.find((r) => r.kind === 'item' && r.title === 'Check now')

  it('runs resume, only while the wait holds and reviews are not paused', () => {
    assert.deepEqual(row({ health: { usageLimit } }), {
      kind: 'item',
      title: 'Check now',
      spoken: 'Check now',
      action: { type: 'resume' },
    })
    assert.equal(row({}), undefined)
    assert.equal(row({ health: { usageLimit, paused: { by: 'you', since: null } } }), undefined)
  })
})
