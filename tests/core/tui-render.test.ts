// The screens as text: snapshots at 80 and 120 columns in plain and in colour, the colour codes, widths, and
// that nothing a stranger wrote can put a control sequence on the screen.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { clip, maxScroll, render, widthOf, wrap } from '../../src/core/tui-render.js'
import type { View } from '../../src/core/tui-render.js'
import { findingEntries, initialState, reduce, withNotice } from '../../src/core/tui-state.js'
import type { UiState } from '../../src/core/tui-state.js'
import {
  NEEDS_FIRST,
  NOW,
  PALETTE_ESCAPE,
  health,
  escapesOf,
  hasControl,
  item,
  snapshot,
  snapshotWithFindings,
  stripEscapes,
} from '../tuiFixtures.js'

const ESC = '\u001b'
const plainView = (columns: number, rows: number): View => ({ columns, rows, color: 'none' })
const keys = (state: UiState, ...pressed: string[]): UiState =>
  pressed.reduce((s, key) => reduce(s, key).state, state)
const inbox = (): UiState => initialState(snapshot())
const strip = stripEscapes

describe('the inbox screen, plain', () => {
  it('at 80 columns', () => {
    assert.deepEqual(render(inbox(), plainView(80, 17)), [
      ' PRowlet  inbox                                                      2 need you',
      '-'.repeat(80),
      '  needs you',
      '   ▾ majors in drafts  2  acme/api 2  oldest 5 h',
      '   > acme/api#412  draft ready  2 h ago  2 major  “Add retry to the uploader”',
      '     acme/api#9    draft ready  5 h ago  1 major, 2 nits  “Fix the flaky sessio…',
      '',
      '  reviewing now',
      '    acme/api#77  for 4 min',
      '',
      '  recent (last 24 h)',
      '   acme/auth#31  approved  12 min ago  “Bump the session library”',
      '   acme/auth#30  review posted  3 h ago  “Drop the old login route”',
      '',
      '-'.repeat(80),
      '  running · last check 40 s ago · 1 reviewing · 2 queued · 0 backlog · 0 failed',
      ' j/k move  enter open  d dismiss  R review again  p pause  ? help  q quit',
    ])
  })

  it('at 120 columns', () => {
    assert.deepEqual(render(inbox(), plainView(120, 17)), [
      ' PRowlet  inbox                                                                                              2 need you',
      '-'.repeat(120),
      '  needs you',
      '   ▾ majors in drafts  2  acme/api 2  oldest 5 h',
      '   > acme/api#412  draft ready  2 h ago  2 major  “Add retry to the uploader”',
      '     acme/api#9    draft ready  5 h ago  1 major, 2 nits  “Fix the flaky session test”',
      '',
      '  reviewing now',
      '    acme/api#77  for 4 min',
      '',
      '  recent (last 24 h)',
      '   acme/auth#31  approved  12 min ago  “Bump the session library”',
      '   acme/auth#30  review posted  3 h ago  “Drop the old login route”',
      '',
      '-'.repeat(120),
      '  running · last check 40 s ago · 1 reviewing · 2 queued · 0 backlog · 0 failed',
      ' j/k move  enter open  d dismiss  R review again  p pause  c copy link  o link  a activity  t dashboard  ? help  q quit',
    ])
  })

  it('keeps help and quit on the key line at any width, with no ellipsis', () => {
    for (const width of [80, 60, 30]) {
      for (const state of [inbox(), keys(inbox(), 'enter'), keys(inbox(), 'a')]) {
        const last = render(state, plainView(width, 20)).at(-1) ?? ''
        assert.ok(last.endsWith('q quit'), `${width}: ${last}`)
        assert.ok(!last.includes('…'), `${width}: ${last}`)
        assert.ok(last.includes('? help  q quit'), `${width}: ${last}`)
      }
    }
    assert.ok(render(inbox(), plainView(60, 20)).at(-1)?.includes('j/k move'))
  })

  it('moves the marker with the selection', () => {
    const lines = render(keys(inbox(), 'j', 'j'), plainView(80, 16))
    assert.ok(lines.some((l) => l.startsWith(' > acme/auth#31')))
    assert.ok(!lines.some((l) => l.startsWith(' > acme/api')))
  })

  it('says so when nothing needs you and nothing finished', () => {
    const lines = render(initialState(snapshot({ needsYou: [], recent: [] })), plainView(80, 10))
    assert.equal(lines[0]?.endsWith('nothing needs you'), true)
    assert.ok(
      lines.some((l) => l.includes('nothing needs you, and nothing finished in the last day')),
    )
  })

  it('says the older items are not shown when the inbox was cut', () => {
    const cut = snapshot()
    const lines = render(
      initialState({ ...cut, inbox: { ...cut.inbox, truncated: true } }),
      plainView(100, 20),
    )
    assert.ok(lines.some((l) => l.includes('older items are not shown: only the newest 1000')))
    assert.ok(!render(inbox(), plainView(100, 20)).some((l) => l.includes('older items')))
  })

  it('says older history is not shown on the activity screen only when it was cut', () => {
    const cut = snapshot()
    const text = (truncated: boolean): string[] =>
      render(keys(initialState({ ...cut, activityTruncated: truncated }), 'a'), plainView(100, 20))
    assert.ok(text(true).some((l) => l.includes('older entries are not shown')))
    assert.ok(!text(false).some((l) => l.includes('older entries')))
  })

  it('says older entries are not shown under Recent only when the last 24 hours held more', () => {
    const cut = snapshot()
    const text = (recentTruncated: boolean): string[] =>
      render(initialState({ ...cut, inbox: { ...cut.inbox, recentTruncated } }), plainView(100, 20))
    assert.ok(text(true).some((l) => l.includes('older entries are not shown')))
    assert.ok(!text(false).some((l) => l.includes('older entries')))
  })

  it("says older records are not shown on a pull request's detail only when its records were cut", () => {
    const cut = snapshot()
    const key = Object.keys(cut.pulls)[0] ?? ''
    const text = (truncated: boolean): string[] =>
      render(
        keys(initialState({ ...cut, pullsTruncated: { [key]: truncated } }), 'enter'),
        plainView(100, 40),
      )
    assert.ok(text(true).some((l) => l.includes('older records are not shown')))
    assert.ok(!text(false).some((l) => l.includes('older records')))
  })

  it('says there is no history yet on an empty activity screen', () => {
    const lines = render(
      keys(initialState({ ...snapshot(), activity: [] }), 'a'),
      plainView(100, 20),
    )
    assert.ok(lines.some((l) => l.includes('nothing has happened yet')))
  })

  it('keeps the selected item on screen in a short window', () => {
    const lines = render(keys(inbox(), 'j', 'j', 'j'), plainView(80, 8))
    assert.equal(lines.length, 8)
    assert.ok(lines.some((l) => l.startsWith(' > acme/auth#30')))
  })

  it('shows the pause and the question', () => {
    const asked = render(keys(inbox(), 'd'), plainView(80, 12))
    assert.equal(asked[11], ' Dismiss acme/api#412 from your inbox on this Mac only? (y/n)')
    const review = render(keys(inbox(), 'R'), plainView(80, 12))
    assert.equal(
      review[11],
      ' Review again acme/api#412? It costs one review of the latest commit. (y/n)',
    )
    const wide = render(keys(inbox(), 'R'), plainView(170, 12))
    assert.equal(
      wide[11],
      ' Review again acme/api#412? It costs one review and posts a new review of the latest commit. A head PRowlet already approved stays as it is. (y/n)',
    )
  })

  it('asks before it posts a draft, always naming it as a Comment, and shows the draft on the detail screen', () => {
    const key = `${NEEDS_FIRST.repo}#${NEEDS_FIRST.number}`
    const base = initialState(
      snapshot({ drafts: { [key]: { head: 'abc1234'.padEnd(40, '0'), reviewId: 5150 } } }),
    )
    const asked = (width: number): string =>
      render(keys(base, 'P'), plainView(width, 12)).at(-1) ?? ''
    assert.equal(
      asked(160),
      ' Post the draft on acme/api#412 as a Comment review, from your GitHub account, with any comment you added to it (commit abc1234)? (y/n)',
    )
    assert.equal(
      asked(110),
      ' Post the draft on acme/api#412 as a Comment, with any comment you added to it (commit abc1234)? (y/n)',
    )
    // the commit is named at every width an owner is likely to have, the name cut from its start before it
    assert.equal(asked(80), ' Post the draft on acme/api#412 as a Comment (abc1234)? (y/n)')
    assert.equal(asked(60), ' Post the draft on …e/api#412 as a Comment (abc1234)? (y/n)')
    const detail = render(keys(base, 'enter'), plainView(120, 30))
    assert.ok(
      detail.includes(
        '  draft         private, on commit abc1234; P posts it as a Comment, with any comment you added to it on GitHub',
      ),
      detail.join('\n'),
    )
    const without = render(keys(inbox(), 'enter'), plainView(100, 30))
    assert.ok(!without.some((line) => line.startsWith('  draft ')))
  })

  it('ends every question with (y/n) and keeps the number of a long name', () => {
    const long = item({ id: 9, repo: 'octo/insights-dashboard-web', number: 1234 })
    const base = initialState(
      snapshot({
        needsYou: [long],
        recent: [],
        drafts: { 'octo/insights-dashboard-web#1234': { head: 'a'.repeat(40), reviewId: 1 } },
      }),
    )
    for (const key of ['d', 'R', 'P']) {
      for (const width of [80, 60, 30]) {
        const line = render(keys(base, key), plainView(width, 12)).at(-1) ?? ''
        assert.ok(line.endsWith('(y/n)'), `${key} ${width}: ${line}`)
        if (width >= 60) assert.ok(line.includes('#1234'), `${key} ${width}: ${line}`)
      }
    }
    assert.equal(
      render(keys(base, 'R'), plainView(80, 12)).at(-1),
      ' Review again octo/insights-dashboard-web#1234? (y/n)',
    )
    assert.equal(
      render(keys(base, 'R'), plainView(52, 12)).at(-1),
      ' Review again …o/insights-dashboard-web#1234? (y/n)',
    )
  })

  it('leaves the last column empty on the key line and the question', () => {
    const long = item({ id: 9, repo: 'octo/insights-dashboard-web', number: 1234 })
    const base = initialState(snapshot({ needsYou: [long], recent: [] }))
    for (const width of [80, 100]) {
      for (const state of [base, keys(base, 'd'), keys(base, 'R'), keys(base, '?')]) {
        const line = render(state, plainView(width, 12)).at(-1) ?? ''
        assert.ok(widthOf(line) <= width - 1, `${width}: ${line}`)
      }
    }
  })

  it('shows the notice above the key list', () => {
    const lines = render(withNotice(inbox(), 'opened in your default browser'), plainView(120, 14))
    assert.equal(lines[12], '  opened in your default browser')
  })
})

describe('the other screens, plain', () => {
  it('the detail screen at 80 columns', () => {
    assert.deepEqual(render(keys(inbox(), 'j', 'enter'), plainView(80, 20)).slice(0, 15), [
      ' PRowlet  pull request                                               2 need you',
      '-'.repeat(80),
      '  acme/api#9  draft ready  5 h ago',
      '  “Fix the flaky session test”',
      '  https://github.com/acme/api/pull/9',
      '',
      '  findings      1 major, 2 nits',
      '  waiting       yes, on you',
      '',
      '  what PRowlet read',
      '    head a1b2c3d  reviewed  2 h ago',
      '    head a1b2c3d  a private draft left for you  2 h ago',
      '',
      '  history',
      '    2 h ago review finished: a draft was left',
    ])
  })

  it('shows a queued and a running review on the list and in the detail', () => {
    const queued = initialState(
      snapshot({ needsYou: [item({ id: 42, review: { state: 'queued', place: 3 } })], recent: [] }),
    )
    const list = render(queued, plainView(100, 12)).join('\n')
    assert.ok(list.includes('Queued for review · place 3'))
    const detail = render(keys(queued, 'enter'), plainView(100, 20)).join('\n')
    assert.ok(detail.includes('  review        Queued for review · place 3'))
    for (const [held, words] of [
      ['paused', ' (reviews are paused)'],
      ['usage_limit', ' (waiting for the usage limit to reset)'],
    ] as const) {
      const waiting = initialState(
        snapshot({
          needsYou: [item({ id: 42, review: { state: 'queued', place: 3, held } })],
          recent: [],
        }),
      )
      assert.ok(render(waiting, plainView(120, 12)).join('\n').includes(`place 3${words}`), held)
    }
    const running = initialState(
      snapshot({ needsYou: [item({ id: 42, review: { state: 'reviewing' } })], recent: [] }),
    )
    assert.ok(
      render(keys(running, 'enter'), plainView(100, 20))
        .join('\n')
        .includes('  review        Reviewing now'),
    )
    const none = render(keys(inbox(), 'enter'), plainView(100, 20)).join('\n')
    assert.equal(none.includes('Queued for review'), false)
    assert.equal(none.includes('Reviewing now'), false)
  })

  it('the detail screen wraps the link and scrolls', () => {
    const narrow = render(keys(inbox(), 'enter'), plainView(30, 20))
    assert.ok(narrow.every((l) => widthOf(l) <= 30))
    assert.ok(narrow.some((l) => l.includes('https://github.com/acme/')))
    const scrolled = render(keys(inbox(), 'enter', 'j', 'j', 'j'), plainView(80, 12))
    assert.ok(!scrolled.some((l) => l.includes('acme/api#412  needs you')))
  })

  it('the detail of a notice about PRowlet itself has no link and nothing read', () => {
    const notice = item({
      id: 50,
      repo: null,
      number: null,
      url: null,
      title: 'Reviews are failing',
      why: 'Three in a row failed.',
    })
    const lines = render(
      keys(initialState(snapshot({ needsYou: [notice], recent: [] })), 'enter'),
      plainView(80, 16),
    )
    assert.ok(lines.some((l) => l.includes('PRowlet  needs you')))
    assert.ok(lines.some((l) => l.includes('Three in a row failed.')))
    assert.ok(lines.some((l) => l.includes('nothing recorded for it yet')))
    assert.ok(!lines.some((l) => l.includes('https://')))
  })

  it('the activity screen', () => {
    assert.deepEqual(render(keys(inbox(), 'a'), plainView(80, 10)).slice(0, 5), [
      ' PRowlet  activity                                                   2 need you',
      '-'.repeat(80),
      '  12 min ago  acme/auth#31  approved after a clean review',
      '     2 h ago  acme/api#412  review finished: a draft was left',
      '     3 h ago  you resumed reviewing',
    ])
  })

  it('the help screen lists every key and scrolls', () => {
    const text = render(keys(inbox(), '?'), plainView(80, 32)).join('\n')
    for (const word of [
      'enter',
      'esc backspace',
      'refresh',
      'dismiss',
      'review the pull request again',
      'pause',
      'copy',
      'browser',
      'quit',
    ]) {
      assert.ok(text.includes(word), word)
    }
    const short = render(
      keys(
        inbox(),
        '?',
        'j',
        'j',
        'j',
        'j',
        'j',
        'j',
        'j',
        'j',
        'j',
        'j',
        'j',
        'j',
        'j',
        'j',
        'j',
        'j',
        'j',
        'j',
        'j',
        'j',
      ),
      plainView(80, 12),
    ).join('\n')
    assert.ok(short.includes('quit'))
  })

  it('says when the window is too small', () => {
    assert.deepEqual(render(inbox(), plainView(10, 3)), ['the windo…', '', ''])
  })

  it('shows the paused state in the health line', () => {
    const paused = initialState(
      snapshot({ health: { ...snapshot().inbox.health, paused: { by: 'you', since: 1 } } }),
    )
    assert.ok(render(paused, plainView(120, 14)).some((l) => l.includes('paused by you')))
  })
})

describe('colour', () => {
  const lines = (color: View['color'], columns = 80, rows = 16): string[] =>
    render(inbox(), { columns, rows, color })

  it('has the same words as plain mode, on every line', () => {
    for (const color of ['truecolor', '256'] as const) {
      for (const columns of [80, 120]) {
        const colored = lines(color, columns, 16).map((l) => strip(l).trimEnd())
        const plain = render(inbox(), plainView(columns, 16)).map((l) => l.trimEnd())
        assert.deepEqual(colored, plain, `${color} ${columns}`)
      }
    }
  })

  it('fills every line to the full width, so the background has no gaps', () => {
    for (const l of lines('truecolor', 120, 14)) assert.equal(widthOf(strip(l)), 120)
  })

  it('paints the title in phosphor green on the dark background', () => {
    assert.ok(lines('truecolor')[0]?.startsWith(`${ESC}[0;48;2;11;14;20;38;2;92;242;92m PRowlet`))
    assert.ok(lines('truecolor')[0]?.endsWith(`${ESC}[0m`))
  })

  it('uses the four greens and the light text', () => {
    const all = lines('truecolor').join('')
    for (const rgb of ['92;242;92', '47;184;74', '23;112;47', '216;255;216']) {
      assert.ok(all.includes(`38;2;${rgb}m`), rgb)
    }
  })

  it('shows the selection as a bar of the dim green background across the line', () => {
    const selected = lines('truecolor').find((l) => strip(l).startsWith('   > acme/api#412'))
    assert.ok(selected?.includes(`48;2;23;112;47`))
    assert.ok(
      selected?.endsWith(
        `${ESC}[0;48;2;23;112;47;38;2;216;255;216m${' '.repeat(80 - strip(selected).trimEnd().length)}${ESC}[0m`,
      ),
    )
    const other = lines('truecolor').find((l) => strip(l).includes('acme/auth#31'))
    assert.ok(!other?.includes('48;2;23;112;47'))
  })

  it('falls back to 256 colours', () => {
    const all = lines('256').join('')
    assert.ok(all.includes('48;5;233;38;5;83m'))
    assert.ok(!all.includes('38;2;'))
  })

  it('writes no escape at all in plain mode', () => {
    for (const state of [inbox(), keys(inbox(), 'enter'), keys(inbox(), 'a'), keys(inbox(), '?')]) {
      assert.ok(!render(state, plainView(80, 20)).join('').includes(ESC))
    }
  })
})

describe('wide emoji and CJK titles', () => {
  const titles = [
    '✅ Ship the ✅✅✅ retry ⚡⚡⚡ fast path ⚡ for the uploader and every other worker ✅ ❌ ⭐ ⏰',
    '日本語のタイトル：アップローダーの再試行を追加する日本語のタイトル：アップローダーの再試行を追加する',
    '⚡ mixed 日本語 ✅ title that is long enough to be cut at the edge of a narrow window ✅',
  ]
  // an independent count, so the test does not trust the code's own idea of a width
  const drawn = (text: string): number =>
    [...text].reduce(
      (sum, ch) => sum + (/[✅⚡❌⭐⏰]|[\u3000-\u9fff\uff00-\uff60]/u.test(ch) ? 2 : 1),
      0,
    )
  for (const columns of [80, 120]) {
    it(`never draws a row wider than ${columns} columns`, () => {
      const needsYou = titles.map((title, i) =>
        item({
          id: 100 + i,
          number: 500 + i,
          title,
          url: `https://github.com/acme/api/pull/${500 + i}`,
        }),
      )
      const recent = titles.map((title, i) =>
        item({
          id: 200 + i,
          kind: 'approved',
          number: 600 + i,
          title,
          why: null,
          url: `https://github.com/acme/api/pull/${600 + i}`,
        }),
      )
      const base = initialState(snapshot({ needsYou, recent }))
      const screens = [base, keys(base, 'enter'), keys(base, 'a'), keys(base, 'd')]
      for (const state of screens) {
        for (const color of ['none', '256'] as const) {
          const out = render(state, { columns, rows: 24, color })
          assert.equal(out.length, 24)
          for (const line of out) {
            assert.ok(widthOf(strip(line)) <= columns, `${columns}: ${line}`)
            assert.ok(drawn(strip(line)) <= columns, `${columns} cells: ${line}`)
          }
        }
      }
    })
  }
})

describe('widths', () => {
  it('never draws a line wider than the window, at any size and on every screen', () => {
    const screens = [
      inbox(),
      keys(inbox(), 'enter'),
      keys(inbox(), 'a'),
      keys(inbox(), '?'),
      keys(inbox(), 'd'),
    ]
    for (const state of screens) {
      for (const columns of [20, 33, 50, 80, 120, 200]) {
        for (const rows of [6, 12, 24]) {
          for (const color of ['none', 'truecolor'] as const) {
            const out = render(state, { columns, rows, color })
            assert.equal(out.length, rows)
            for (const l of out) assert.ok(widthOf(strip(l)) <= columns, `${columns}x${rows} ${l}`)
          }
        }
      }
    }
  })

  it('counts wide characters as two cells', () => {
    assert.equal(widthOf('✅'), 2)
    assert.equal(widthOf('⚡'), 2)
    assert.equal(widthOf('❌'), 2)
    assert.equal(widthOf('abc'), 3)
    assert.equal(widthOf('日本'), 4)
    assert.equal(widthOf('é'), 1)
    assert.equal(clip('日本語の', 6), '日本…')
    assert.equal(clip('short', 10), 'short')
    assert.equal(clip('abcdef', 1), '…')
    assert.equal(clip('abc', 0), '')
  })

  it('counts the squared and enclosed emoji as two cells', () => {
    for (const ch of ['🆕', '🆗', '🀄', '🈁', '🃏', '🆎', '🆑', '🆚'])
      assert.equal(widthOf(ch), 2, ch)
    assert.equal(widthOf('🅰'), 1)
  })

  it('never draws a row with those emoji wider than the window', () => {
    const title = '🆕 🆗 🀄 🈁 add export for the uploader and every other worker 🆕 🆗 🀄 🈁 end'
    const base = initialState(
      snapshot({
        needsYou: [item({ id: 5, number: 5, title, url: 'https://github.com/acme/api/pull/5' })],
        recent: [],
      }),
    )
    const drawn = (text: string): number =>
      [...text].reduce((sum, ch) => sum + (/[🆕🆗🀄🈁]/u.test(ch) ? 2 : 1), 0)
    for (const columns of [30, 50, 80]) {
      for (const state of [base, keys(base, 'enter'), keys(base, 'a')]) {
        for (const line of render(state, plainView(columns, 16)))
          assert.ok(drawn(strip(line)) <= columns, `${columns}: ${line}`)
      }
    }
  })

  it('wraps at spaces and breaks a word that is longer than the line', () => {
    assert.deepEqual(wrap('one two three', 7), ['one two', 'three'])
    assert.deepEqual(wrap('abcdefghij', 4), ['abcd', 'efgh', 'ij'])
    assert.deepEqual(wrap('', 5), [''])
  })
})

describe('text from outside', () => {
  const hostile =
    '\u001b[2J\u001b]0;pwned\u0007Fix‮ the\u0000 bug\r\nGo to https://evil.example\u009b31m'

  it('is cleaned of control sequences on every screen, even if it arrives uncleaned', () => {
    const bad = item({
      id: 60,
      title: hostile,
      why: `why ${hostile}`,
      repo: 'acme/api',
      number: 5,
      url: 'https://github.com/acme/api/pull/5',
    })
    const state = initialState(snapshot({ needsYou: [bad], recent: [] }))
    const activity = {
      ...state,
      snapshot: {
        ...state.snapshot,
        activity: [
          {
            id: 1,
            at: 0,
            kind: 'pass' as const,
            repo: 'acme/api',
            number: 5,
            headSha: null,
            detail: hostile,
          },
        ],
      },
    }
    for (const s of [state, keys(state, 'enter'), keys(activity, 'a')]) {
      const out = render(s, plainView(120, 20)).join('\n')
      assert.ok(!hasControl(out), 'no control character')
      assert.ok(!out.includes(ESC))
      assert.ok(out.includes('Fix the bug'))
    }
  })

  it('is cleaned in colour mode too: the only escapes are the palette', () => {
    const bad = item({ id: 60, title: hostile })
    const out = render(initialState(snapshot({ needsYou: [bad], recent: [] })), {
      columns: 100,
      rows: 12,
      color: 'truecolor',
    })
    for (const l of out) {
      for (const e of escapesOf(l)) assert.match(e, PALETTE_ESCAPE)
      assert.ok(!hasControl(stripEscapes(l)))
    }
  })

  it('keeps the link built from the repository and number, never from the title', () => {
    const out = render(
      keys(initialState(snapshot({ needsYou: [NEEDS_FIRST], recent: [] })), 'enter'),
      plainView(80, 14),
    )
    assert.ok(out.some((l) => l.includes('https://github.com/acme/api/pull/412')))
  })
})

describe('a very short window', () => {
  it('keeps the question on screen, dropping the notice and the health lines first', () => {
    const paused = snapshot({
      health: health({ paused: { by: 'you', since: NOW - 3_600_000 } }),
    })
    const asking = keys(initialState(paused), 'd')
    const noticed = { ...asking, notice: 'press y or n' }
    for (const rows of [6, 7, 8]) {
      const out = render(noticed, plainView(80, rows))
      assert.equal(out.length, rows)
      assert.ok(out.at(-1)?.includes('(y/n)'), `${rows}: ${out.at(-1)}`)
    }
  })

  it('shows the key line when nothing is asked', () => {
    const out = render(inbox(), plainView(80, 6))
    assert.ok(out.at(-1)?.includes('j/k move'))
  })
})

describe('how far a screen scrolls', () => {
  it('is what render can show: zero on the inbox, then the lines past the window', () => {
    const view = plainView(80, 10)
    assert.equal(maxScroll(inbox(), view), 0)
    const help = keys(inbox(), '?')
    const most = maxScroll(help, view)
    assert.ok(most > 0)
    const atEnd = render({ ...help, scroll: most }, view)
    assert.deepEqual(render({ ...help, scroll: most + 40 }, view), atEnd)
    assert.notDeepEqual(render({ ...help, scroll: most - 1 }, view), atEnd)
  })

  it('is zero in a window too small to draw', () => {
    assert.equal(maxScroll(keys(inbox(), '?'), plainView(10, 3)), 0)
  })
})

describe('the findings on the detail screen', () => {
  const detail = (...pressed: string[]): UiState =>
    keys(initialState(snapshotWithFindings()), 'enter', ...pressed)
  const text = (state: UiState, columns = 100, rows = 40): string =>
    render(state, plainView(columns, rows)).join('\n')

  it('lists each finding with its id, marks the chosen one, and shows a dismissal with its reason', () => {
    const shown = text(detail(']'))
    assert.match(shown, /what holds the approval/)
    assert.match(shown, /^ {4}F1 major src\/a\.ts The loop skips the last row$/m)
    assert.match(shown, /^ {2}> F2 minor src\/b\.ts The retry charges twice$/m)
    assert.match(shown, /dismissed by you 30 min ago: the retry is idempotent/)
    assert.match(shown, /D1 A thing that was fixed \(not in the newest review\)/)
    assert.match(shown, /dismissed by you 2 h ago: test code/)
  })

  it('says what would fix a finding under it, with control characters taken out', () => {
    const state = detail(']')
    const held = state.snapshot.pulls['acme/api#412']?.findings?.holding[0]
    assert.ok(held)
    assert.doesNotMatch(text(state), /What would fix it/)
    held.fix = 'Use <= in\u001b[31m the loop.'
    const shown = text(state, 140)
    assert.match(shown, /^ +What would fix it: Use <= in.*the loop\.$/m)
    assert.ok(!shown.includes('\u001b'))
  })

  it('says of a finding outside the changed files where it is and how it goes away', () => {
    const state = detail(']')
    const held = state.snapshot.pulls['acme/api#412']?.findings?.holding[0]
    assert.ok(held)
    held.outside = { exists: false }
    const shown = text(state, 140)
    assert.match(shown, /F1 major No such file at this commit: src\/a\.ts/)
    assert.match(shown, /It clears when the file is changed .* maintainer dismisses it\./)
  })

  it('says which findings can follow later, and never that they hold the approval', () => {
    const withFollowing = (ids: readonly string[]): string => {
      const state = detail()
      const found = state.snapshot.pulls['acme/api#412']?.findings
      assert.ok(found)
      for (const f of found.holding) if (ids.includes(f.id)) f.canFollow = true
      return text(state)
    }
    const one = withFollowing(['F2'])
    assert.match(one, /what holds the approval/)
    assert.equal(one.split('can follow later: it does not hold the approval').length, 2)
    const all = withFollowing(['F1', 'F2'])
    assert.match(all, /what can follow later/)
    assert.doesNotMatch(all, /what holds the approval/)
  })

  it('shows a minor question as counted toward the limit, with the strict note', () => {
    const state = detail(']')
    const pull = state.snapshot.pulls['acme/api#412']
    assert.ok(pull?.findings)
    const holding = pull.findings.holding.map((f) =>
      f.id === 'F2' ? { ...f, kind: 'question' as const, countsAsMinor: true } : f,
    )
    const shown = text({
      ...state,
      snapshot: {
        ...state.snapshot,
        pulls: {
          ...state.snapshot.pulls,
          'acme/api#412': { ...pull, findings: { ...pull.findings, holding } },
        },
      },
    })
    assert.match(shown, /F2 minor src\/b\.ts The retry charges twice$/m)
    assert.match(
      shown,
      /a question rated minor: it holds the approval only when it must be fixed before merging/,
    )
    assert.equal(shown.match(/a question rated minor/g)?.length, 1)
  })

  it('shows a finding an owner’s note set aside with the note that did it', () => {
    const state = detail()
    const pull = state.snapshot.pulls['acme/api#412']
    assert.ok(pull?.findings)
    const findings = {
      ...pull.findings,
      holding: pull.findings.holding.map((f) =>
        f.id === 'F1' ? { ...f, setAsideByNote: 'm-3f9a1c20' } : f,
      ),
    }
    const rigged: UiState = {
      ...state,
      snapshot: {
        ...state.snapshot,
        pulls: { ...state.snapshot.pulls, 'acme/api#412': { ...pull, findings } },
      },
    }
    assert.match(
      text(rigged),
      /set aside by your note m-3f9a1c20; it holds again once the note is removed/,
    )
    assert.doesNotMatch(text(detail()), /set aside by your note/)
  })

  it('shows a title as plain text, not as GitHub escaped it, in the list and in the question before a dismissal', () => {
    const snap = snapshotWithFindings()
    const pull = snap.pulls['acme/api#412']
    assert.ok(pull?.findings)
    const escaped = 'A 4xx -&gt; loops on required\\_reviewers'
    const rigged = keys(
      initialState({
        ...snap,
        pulls: {
          ...snap.pulls,
          'acme/api#412': {
            ...pull,
            findings: {
              ...pull.findings,
              holding: pull.findings.holding.map((f) =>
                f.id === 'F1' ? { ...f, title: escaped } : f,
              ),
            },
          },
        },
      }),
      'enter',
    )
    assert.match(text(rigged, 140, 60), /A 4xx -> loops on required_reviewers/)
    assert.equal(findingEntries(rigged)[0]?.title, 'A 4xx -> loops on required_reviewers')
  })

  it('a pull request with no record has no such section', () => {
    const none = keys(inbox(), 'enter')
    assert.doesNotMatch(text(none), /what holds the approval/)
  })

  it('the key line names the finding keys on the detail screen', () => {
    assert.match(text(detail(), 140, 40), /\[ \] finding {2}x dismiss finding {2}u undo/)
  })

  it('names the finding keys in the key line, the way the inbox names its own, when the detail is opened from a group', () => {
    const fromGroup = keys(initialState(snapshotWithFindings('acme/api#9')), 'down', 'enter')
    const line = render(fromGroup, plainView(140, 40)).at(-1) ?? ''
    assert.match(
      line,
      /esc back {2}j\/k scroll {2}\[ \] finding {2}x dismiss finding {2}u undo {2}d dismiss/,
    )
    assert.match(line, / {2}\? help {2}q quit/)
    const confirming = keys(fromGroup, 'x', 'o', 'k', 'enter')
    assert.equal(
      render(confirming, plainView(140, 40)).at(-1),
      ' Dismiss F1 (The loop skips the last row) of acme/api#9 because "ok" on this Mac only? A review of it is queued. (y/n)',
    )
  })

  it('asks for the reason on one line, then confirms with the reason shown, always ending in (y/n)', () => {
    const asking = detail('x', 'b', 'y', ' ', 'd', 'e', 's', 'i', 'g', 'n')
    const prompt = render(asking, plainView(100, 40)).at(-1) ?? ''
    assert.equal(prompt, ' Why is F1 of acme/api#412 not a problem? by design\u2581 (enter, esc)')
    const confirming = keys(asking, 'enter')
    const line = render(confirming, plainView(140, 40)).at(-1) ?? ''
    assert.equal(
      line,
      ' Dismiss F1 (The loop skips the last row) of acme/api#412 because "by design" on this Mac only? A review of it is queued. (y/n)',
    )
    for (const columns of [30, 50, 70]) {
      const narrow = render(confirming, plainView(columns, 40)).at(-1) ?? ''
      assert.ok(narrow.endsWith('(y/n)'), narrow)
      assert.ok(widthOf(narrow) <= columns - 1, narrow)
    }
  })

  it('a long reason shows its end while typing and is cut with a quote kept when confirming', () => {
    const typed = keys(
      detail('x'),
      ...'a very long reason that does not fit on a narrow screen at all'.split(''),
    )
    const prompt = render(typed, plainView(40, 30)).at(-1) ?? ''
    assert.ok(widthOf(prompt) <= 39, prompt)
    assert.ok(prompt.includes('\u2581'), 'the cursor is on screen')
    assert.match(prompt, /all/)
    const confirming = keys(typed, 'enter')
    const line = render(confirming, plainView(60, 30)).at(-1) ?? ''
    assert.ok(line.endsWith('(y/n)') && widthOf(line) <= 59, line)
  })

  it('asks before undoing a dismissal', () => {
    const line = render(detail(']', 'u'), plainView(140, 40)).at(-1) ?? ''
    assert.equal(
      line,
      ' Undo the dismissal of F2 (The retry charges twice) of acme/api#412? The next review holds the approval on it again. (y/n)',
    )
  })

  it('text a stranger wrote in a title or a reason cannot put a control sequence on the screen', () => {
    const state = detail()
    const pull = state.snapshot.pulls['acme/api#412']
    assert.ok(pull?.findings)
    const hostile = `${ESC}[31mred${ESC}]0;x\u0007`
    const findings = {
      ...pull.findings,
      holding: pull.findings.holding.map((f) => ({
        ...f,
        title: hostile,
        dismissed: f.dismissed === null ? null : { ...f.dismissed, reason: hostile },
      })),
    }
    const rigged: UiState = {
      ...state,
      snapshot: {
        ...state.snapshot,
        pulls: { ...state.snapshot.pulls, 'acme/api#412': { ...pull, findings } },
      },
    }
    assert.equal(hasControl(strip(text(rigged))), false)
  })
})

describe('what stopped a review, on the inbox row', () => {
  const STOP = 'An invisible character (U+FEFF, byte order mark) is in tests/a.test.ts, line 38.'
  const HIDDEN_WHY =
    'The pull request text has hidden characters or phrases aimed at an AI reviewer, so it needs your own review.'
  const withStop = (stop: string | undefined): UiState => {
    const base = snapshot({ needsYou: [item({ id: 60, why: HIDDEN_WHY })], recent: [] })
    const pull = base.pulls['acme/api#412']
    assert.ok(pull)
    const findings = {
      head: 'a'.repeat(40),
      holding: [],
      gone: [],
      ...(stop === undefined ? {} : { stop }),
    }
    return initialState({
      ...base,
      pulls: { ...base.pulls, 'acme/api#412': { ...pull, findings } },
    })
  }
  const rows = (state: UiState, columns: number): string[] => render(state, plainView(columns, 17))

  it('follows the reason on the selected row when the row has room for both', () => {
    const line = rows(withStop(STOP), 200).find((l) => l.includes(HIDDEN_WHY))
    assert.ok(line?.trim().endsWith(STOP), line)
  })

  it('leaves the reason alone when the row is too narrow, or the record kept no place', () => {
    const narrow = rows(withStop(STOP), 120).find((l) => l.includes('hidden characters or phrases'))
    assert.ok(narrow !== undefined && !narrow.includes('An invisible'), narrow)
    assert.ok(narrow.trim().endsWith('own review.'), narrow)
    const none = rows(withStop(undefined), 200).find((l) => l.includes(HIDDEN_WHY))
    assert.equal(none?.trim(), HIDDEN_WHY)
  })
})

describe('a held item’s headline', () => {
  const why = 'Not approved because: a check is failing and the branch is behind its base branch.'
  const screen = (headline: string): string =>
    render(
      initialState(snapshot({ needsYou: [item({ id: 1, why, headline })] })),
      plainView(160, 30),
    ).join('\n')

  it('is shown in the row in lower case', () => {
    assert.match(
      screen('Draft ready, your own review needed'),
      /draft ready, your own review needed {2}2 h ago/,
    )
  })

  it('that is the reason keeps its capitals and is cut, so the age stays in view', () => {
    assert.match(
      screen(why.replace(/\.$/, '')),
      /Not approved because: a check is failing[^\n]*\u2026 {2}2 h ago/,
    )
  })
})

describe('the terminal UI with several reviews at once', () => {
  const screen = (places: number | undefined, pressed: string[] = []): string => {
    const base = snapshot()
    const dashboard = {
      ...base.dashboard,
      ...(places === undefined ? {} : { places, ownHeld: 1 }),
    }
    const state = keys(initialState(snapshot({ dashboard })), ...pressed)
    return render(state, plainView(80, 40)).join('\n')
  }

  it('says how many run of how many may, and why your own wait', () => {
    assert.match(screen(3), /reviewing now \(1 of 3\)/)
    assert.match(screen(3), /1 queued: your own, leaving one place free/)
    assert.match(screen(3, ['t']), /reviewing +1 of 3/)
  })

  it('says today’s words with one place', () => {
    const text = screen(undefined)
    assert.match(text, /reviewing now\n/)
    assert.doesNotMatch(text + screen(undefined, ['t']), / of 3|one place free/)
  })
})
