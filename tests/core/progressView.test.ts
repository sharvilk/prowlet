// How the list of steps is drawn, for each state and size.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  EYES,
  doneLines,
  eyesAt,
  finishedLine,
  helpLines,
  listLines,
  paint,
  waitingLine,
} from '../../src/core/progressView.js'
import type { Step } from '../../src/core/progressView.js'
import { widthOf } from '../../src/core/tui-render.js'

const plain = paint(false)

const step = (over: Partial<Step>): Step => ({
  id: 'a',
  name: 'GitHub sign-in',
  state: 'waiting',
  result: '',
  why: '',
  maxMs: null,
  startedAt: 0,
  ...over,
})

const STEPS: Step[] = [
  step({ state: 'done', result: 'signed in as @sam' }),
  step({ id: 'b', name: 'First look', state: 'running', why: 'Reading.', maxMs: 90_000 }),
  step({ id: 'c', name: 'Owl' }),
  step({ id: 'd', name: 'Claude', state: 'failed', result: 'not signed in' }),
]

const draw = (now: number, columns = 80, steps = STEPS): string[] =>
  listLines('Setting up', steps, now, columns, plain)

describe('the list of steps', () => {
  it('shows every step from the start, with a mark for each state and the names in one column', () => {
    assert.deepEqual(draw(0), [
      '  Setting up · 4 steps',
      '',
      '    ✔   GitHub sign-in   signed in as @sam',
      '  (● ●) First look       ',
      '    ○   Owl',
      '    ✖   Claude           not signed in',
    ])
  })

  it('counts seconds from the second one, says why after two and the longest after four', () => {
    assert.equal(draw(1_999).length, 6)
    assert.ok((draw(1_999)[3] as string).trimEnd().endsWith('First look'))
    const two = draw(2_000)
    assert.ok((two[3] as string).endsWith('2 s'))
    assert.equal(two[4], '        Reading.')
    assert.ok((draw(4_000)[3] as string).endsWith('4 s, can take up to 90 s'))
    const long = draw(4_000, 80, [step({ state: 'running', maxMs: 210_000 })])
    assert.ok((long[2] as string).endsWith('can take up to 3.5 min'))
  })

  it('says no longest time for a step that is short at worst or has no limit', () => {
    for (const maxMs of [null, 20_000]) {
      const lines = draw(10_000, 80, [step({ state: 'running', maxMs })])
      assert.ok((lines[2] as string).endsWith('10 s'))
    }
  })

  it('moves the eyes about twice a second, through every look and back', () => {
    const seen = Array.from({ length: 12 }, (_, i) => eyesAt(i * 460))
    for (const eyes of EYES) assert.ok(seen.includes(eyes))
    assert.equal(eyesAt(0), '(● ●)')
    assert.ok(EYES.every((eyes) => widthOf(eyes) === 5))
  })

  it('keeps every line narrower than the terminal, with long names and wide characters', () => {
    const wide = [
      step({ name: '漢字'.repeat(40), state: 'done', result: 'x'.repeat(200) }),
      step({ name: 'n', state: 'failed', result: '🦉'.repeat(80) }),
      step({ name: 'w', state: 'running', why: 'y'.repeat(200), maxMs: 90_000 }),
      step({ name: 'z'.repeat(90) }),
    ]
    for (const columns of [60, 80]) {
      for (const line of draw(9_000, columns, wide)) assert.ok(widthOf(line) < columns, line)
    }
  })

  it('has no control sequence without colour, and only green, red, dim and bold with it', () => {
    assert.ok(!draw(5_000).join('').includes('\x1b'))
    const coloured = listLines('t', STEPS, 5_000, 80, paint(true)).join('')
    const codes = coloured
      .split('\x1b[')
      .slice(1)
      .map((part) => part.slice(0, part.indexOf('m')))
    assert.deepEqual([...new Set(codes)].sort(), ['0', '1', '2', '31', '32'])
  })
})

describe('the other lines', () => {
  it('prints a finished step on a line of its own', () => {
    assert.equal(finishedLine(STEPS[0] as Step, 50, plain), '  ✔ GitHub sign-in: signed in as @sam')
    assert.equal(finishedLine(STEPS[3] as Step, 50, plain), '  ✖ Claude: not signed in')
  })

  it('closes with the time and what can be done next', () => {
    assert.deepEqual(doneLines('All set', 18, [['See it', 'prowlet tui']], plain), [
      '',
      '  (^ ^) All set · 18 s',
      '',
      '        See it   prowlet tui',
    ])
  })

  it('says what went wrong without cutting it, then the commands, then the rest', () => {
    const long = `sign in ${'very '.repeat(20)}carefully`
    const lines = helpLines([long], ['claude auth login'], 'Nothing was written.', 60, plain)
    assert.ok((lines[1] as string).startsWith('  (● ●)? sign in'))
    assert.ok(lines.join(' ').replace(/\s+/g, ' ').includes(long))
    assert.ok(lines.includes('          claude auth login'))
    assert.equal(lines.at(-1), '        Nothing was written.')
    assert.ok(lines.every((line) => widthOf(line) < 60))
  })

  it('is one line while only something is waited for', () => {
    assert.equal(
      waitingLine('reading the diff ... 3 s', 0, 80, plain),
      '  (● ●) reading the diff ... 3 s',
    )
  })
})
