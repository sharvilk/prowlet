// The writer behind the steps: rewriting in place, a small terminal, and giving the terminal back on every end.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { commandsIn, progress, shortReason, takePlain, wantsLive } from '../../src/core/progress.js'
import type { LiveTerminal } from '../../src/core/ports.js'
import { fixedClock } from '../fakes.js'
import { fakeLive } from '../liveScreen.js'
import type { FakeLive } from '../liveScreen.js'

const STEPS = [
  { id: 'a', name: 'One' },
  { id: 'b', name: 'Two', why: 'Waiting for two.', maxMs: 90_000 },
  { id: 'c', name: 'Three' },
]

function made(terminal: FakeLive = fakeLive(), extra: { ownsSignals?: boolean } = {}) {
  const clock = fixedClock(0)
  const io = {
    out: (text: string) => terminal.write(text),
    err: (text: string) => terminal.write(text),
  }
  const view = progress({ io, clock, env: {}, terminal, plain: false, ...extra })
  return { view, clock, terminal }
}

const given = (terminal: FakeLive): void => {
  assert.ok(terminal.cursorShown(), 'the cursor is visible')
  assert.equal(terminal.timers.size, 0, 'no timer is left')
  assert.equal(terminal.guards.size, 0, 'no guard is left')
}

describe('when the list is drawn', () => {
  it('needs a terminal, a TERM that moves, colour allowed and no --plain', () => {
    const tty = fakeLive()
    assert.ok(wantsLive(tty, {}, false))
    assert.ok(wantsLive(tty, { NO_COLOR: '' }, false))
    const no: [LiveTerminal | undefined, Record<string, string>, boolean][] = [
      [undefined, {}, false],
      [fakeLive(80, 40, false), {}, false],
      [tty, { TERM: 'dumb' }, false],
      [tty, { NO_COLOR: '1' }, false],
      [tty, {}, true],
    ]
    for (const [terminal, env, plain] of no) assert.ok(!wantsLive(terminal, env, plain))
    assert.deepEqual(takePlain(['a', '--plain']), { plain: true, args: ['a'] })
  })

  it('prints every line as it is said, and draws nothing, when plain', () => {
    const seen: string[] = []
    const view = progress({
      io: { out: (t) => seen.push(`out ${t}`), err: (t) => seen.push(`err ${t}`) },
      clock: fixedClock(0),
      env: {},
      terminal: undefined,
      plain: false,
    })
    view.begin('t', STEPS)
    view.start('a')
    view.chatter('one')
    view.line('two')
    view.error('three')
    view.waiting('four')
    view.done('a', 'x')
    view.finish(1, { title: 'no' })
    view.dispose()
    assert.deepEqual(seen, ['out one\n', 'out two\n', 'err three\n'])
  })
})

describe('the list on a terminal', () => {
  it('rewrites in place, holds what is said until the end, and leaves the list once', () => {
    const { view, clock, terminal } = made()
    view.begin('Title', STEPS)
    view.start('a')
    view.chatter('never shown')
    view.line('a note')
    assert.ok(!terminal.cursorShown())
    view.done('a', 'found')
    view.start('b')
    clock.set(5_000)
    terminal.tick()
    assert.ok(terminal.text().includes('5 s, can take up to 90 s'))
    assert.ok(!terminal.text().includes('a note'))
    view.done('b', 'fine')
    view.start('c')
    view.done('c', 'fine')
    view.finish(0, { title: 'All set', next: [['Look', 'prowlet tui']] })
    assert.equal(
      terminal.text(),
      [
        '  Title · 3 steps',
        '',
        '    ✔   One     found',
        '    ✔   Two     fine',
        '    ✔   Three   fine',
        '',
        'a note',
        '',
        '  (^ ^) All set · 5 s',
        '',
        '        Look   prowlet tui',
        '',
      ].join('\n'),
    )
    given(terminal)
  })

  it('does not write again when nothing changed', () => {
    const { view, terminal } = made()
    view.begin('T', STEPS)
    view.start('a')
    const before = terminal.raw.length
    terminal.tick()
    assert.equal(terminal.raw.length, before)
    view.dispose()
  })

  it('marks the running step failed, leaves the rest waiting and says what to type', () => {
    const { view, terminal } = made()
    view.begin('T', STEPS)
    view.start('a')
    view.done('a', 'ok')
    view.start('b')
    view.error('prowlet: Claude: not signed in; run `claude auth login`')
    view.finish(1, { rest: 'Nothing was written.', again: 'prowlet init' })
    const screen = terminal.text()
    assert.ok(screen.includes('✖   Two     not signed in\n    ○   Three\n'), screen)
    assert.ok(screen.includes('(● ●)? Claude: not signed in; run `claude auth login`'))
    assert.ok(screen.includes('          claude auth login\n          prowlet init\n'))
    assert.ok(screen.endsWith('        Nothing was written.\n'))
    given(terminal)
  })

  it('gives the terminal back when disposed, on exit and on a stop request', () => {
    const disposed = made()
    disposed.view.begin('T', STEPS)
    disposed.view.start('a')
    disposed.view.line('kept')
    disposed.view.dispose()
    disposed.view.dispose()
    assert.ok(disposed.terminal.text().endsWith('○   Three\nkept\n'))
    given(disposed.terminal)

    const killed = made()
    killed.view.begin('T', STEPS)
    killed.view.start('a')
    killed.view.line('kept')
    const [guard] = [...killed.terminal.guards]
    assert.equal(guard?.signals, true)
    guard.restore()
    assert.ok(killed.terminal.text().endsWith('○   Three\nkept\n'))
    given(killed.terminal)
  })

  it('leaves the stop requests to a command that handles them', () => {
    const { view, terminal } = made(fakeLive(), { ownsSignals: true })
    view.waiting('x')
    assert.equal([...terminal.guards][0]?.signals, false)
    view.clear()
    assert.equal(terminal.text(), '')
    given(terminal)
  })

  it('takes itself off the screen for a question and draws again after', () => {
    const { view, terminal } = made()
    terminal.write('before\n')
    view.begin('T', STEPS)
    view.start('a')
    view.line('about to ask')
    view.pause()
    assert.equal(terminal.text(), 'before\nabout to ask\n')
    given(terminal)
    view.done('a', 'ok')
    view.dispose()
    assert.ok(
      terminal.text().startsWith('before\nabout to ask\n  T · 3 steps\n\n    ✔   One     ok'),
    )
  })

  it('prints each finished step once where the list cannot fit', () => {
    for (const [columns, rows] of [
      [59, 40],
      [80, 6],
    ]) {
      const { view, terminal } = made(fakeLive(columns, rows))
      view.begin('T', STEPS)
      view.start('a')
      view.done('a', 'ok')
      view.start('b')
      view.done('b', 'ok')
      view.dispose()
      assert.equal(terminal.text(), '  T · 3 steps\n\n  ✔ One: ok\n  ✔ Two: ok\n')
      given(terminal)
    }
  })

  it('turns to one line a step when the window is made small, without leaving the list behind', () => {
    const { view, terminal } = made()
    view.begin('T', STEPS)
    view.start('a')
    view.done('a', 'ok')
    view.start('b')
    terminal.resize(50, 40)
    terminal.tick()
    view.done('b', 'ok')
    view.dispose()
    assert.equal(terminal.text(), '  T · 3 steps\n\n  ✔ One: ok\n  ✔ Two: ok\n')
  })

  it('moves back over the rows a narrower window wrapped its lines into', () => {
    const { view, terminal } = made(fakeLive(100, 40))
    view.begin('T', STEPS)
    view.start('a')
    view.done('a', 'x'.repeat(70))
    terminal.resize(60, 40)
    view.start('b')
    const last = terminal.raw.at(-1) ?? ''
    // five lines were drawn, and the long one now takes two rows
    assert.ok(last.startsWith('\r\x1b[6A'), JSON.stringify(last.slice(0, 12)))
    view.dispose()
  })

  it('never shows a home folder, a token or a control character in a result', () => {
    const { view, terminal } = made()
    view.begin('T', STEPS)
    view.done('a', '/Users/somebody/x ghp_0123456789abcdefghijklmnopqrstuvwxyzAB \x1b[2J\r ok')
    view.dispose()
    const screen = terminal.text()
    assert.ok(!screen.includes('somebody') && !screen.includes('ghp_'), screen)
    assert.ok(!terminal.raw.join('').includes('\x1b[2J'))
  })
})

describe('what a failure names', () => {
  it('takes the commands between backticks and the first part of the sentence', () => {
    assert.deepEqual(
      commandsIn([
        '`git` was not found',
        'run `gh auth login`, then `gh auth login` or `prowlet x`',
      ]),
      ['gh auth login', 'prowlet x'],
    )
    assert.equal(
      shortReason('prowlet: GitHub: not signed in; run `gh auth login`'),
      'not signed in',
    )
    assert.equal(shortReason(''), '')
  })
})
