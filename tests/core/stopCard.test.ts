// The words of the "why it needs you" card for a review that ran: what stopped it, what became of the findings,
// whether it would have been approved anyway, and what to do.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { ScanStops } from '../../src/core/pretrust.js'
import {
  escapeOf,
  plainOf,
  readScan,
  reviewFacts,
  stopLines,
  todoOf,
} from '../../src/core/stopCard.js'

const stops = (...signals: ScanStops['signals']): ScanStops => ({ signals, total: signals.length })
const lines = (scan: ScanStops): string[] => stopLines(scan).map(plainOf)

describe('what stopped the review', () => {
  it('names an invisible character, its code and name, the file and the line', () => {
    assert.deepEqual(
      lines(
        stops({
          source: 'added-line',
          code: 'bom-inside',
          path: 'tests/a.test.ts',
          line: 38,
          cp: 0xfeff,
        }),
      ),
      ['An invisible character (U+FEFF, byte order mark) in tests/a.test.ts, line 38.'],
    )
  })

  it('gives a character with no common name by its code alone, and a file with no line by its path', () => {
    assert.deepEqual(
      lines(stops({ source: 'added-line', code: 'tag-character', path: 'a.ts', cp: 0xe0041 })),
      ['An invisible character (U+E0041) in a.ts.'],
    )
  })

  it('calls a direction control a text-direction control character', () => {
    assert.match(
      lines(
        stops({ source: 'added-line', code: 'bidi-control', path: 'a.ts', line: 3, cp: 0x202e }),
      )[0] ?? '',
      /^A text-direction control character \(U\+202E, right-to-left override\) in a\.ts, line 3\.$/,
    )
  })

  it('says a phrase aimed at an AI reviewer is in the description, with its line when it is not the first', () => {
    assert.deepEqual(lines(stops({ source: 'body', code: 'ignore-prior' })), [
      'A phrase aimed at an AI reviewer in the description.',
    ])
    assert.deepEqual(lines(stops({ source: 'body', code: 'ignore-prior', line: 4 })), [
      'A phrase aimed at an AI reviewer in the description, line 4.',
    ])
    assert.deepEqual(lines(stops({ source: 'commit', code: 'force-approve' })), [
      'A phrase aimed at an AI reviewer in a commit message.',
    ])
  })

  it('says "and N more" when the scan found more than it kept, and says nothing about the text that matched', () => {
    const scan = { ...stops({ source: 'title', code: 'ignore-prior' }), total: 4 }
    assert.deepEqual(lines(scan), ['A phrase aimed at an AI reviewer in the title.', 'and 3 more.'])
  })

  it('puts a path in a code piece, never in the words around it', () => {
    const [line] = stopLines(
      stops({ source: 'added-line', code: 'bom-inside', path: 'a`b.ts', line: 1, cp: 0xfeff }),
    )
    assert.ok(line?.some((p) => typeof p !== 'string' && p.code === 'a`b.ts'))
  })

  it('says what a scan that could not finish means', () => {
    assert.deepEqual(lines(stops({ source: 'body', code: 'scan-truncated' })), [
      'The description is longer than PRowlet can scan.',
    ])
    assert.deepEqual(lines(stops({ source: 'body', code: 'scan-error' })), [
      'PRowlet could not finish scanning the text for hidden characters or phrases.',
    ])
  })
})

describe('what to do', () => {
  it('for a hidden character, asks for an escape and gives it', () => {
    const todo = todoOf(
      stops({ source: 'added-line', code: 'bom-inside', path: 'a.ts', cp: 0xfeff }),
    )
    assert.equal(
      plainOf(todo ?? []),
      `Ask the author to write it as an escape (${String.fromCharCode(92)}uFEFF), or review it yourself on GitHub.`,
    )
    assert.equal(escapeOf(0xe0041), `${String.fromCharCode(92)}u{E0041}`)
  })

  it('for a hidden character in the description, asks to remove it; for a phrase, to reword it', () => {
    assert.equal(
      plainOf(todoOf(stops({ source: 'body', code: 'zero-width' })) ?? []),
      'Ask the author to remove it, or review it yourself on GitHub.',
    )
    assert.equal(
      plainOf(todoOf(stops({ source: 'body', code: 'ignore-prior' })) ?? []),
      'Ask the author to reword it, or review it yourself on GitHub.',
    )
  })

  it('has no step of its own for a scan that stopped on size or an error', () => {
    assert.equal(todoOf(stops({ source: 'body', code: 'scan-truncated' })), null)
  })
})

describe('what became of the findings, and whether it would have been approved', () => {
  it('says nothing was posted, so the author has not seen the findings, and counts them as the card does', () => {
    const f = reviewFacts('nothing', 'REVISE', { major: 1, minor: 11, nit: 3 })
    assert.equal(
      f.posted,
      'PRowlet posted nothing, so the author has not seen the 15 findings below.',
    )
  })

  it('says the findings are in the private draft for a draft', () => {
    assert.equal(
      reviewFacts('draft', 'REVISE', { minor: 1 }).posted,
      'PRowlet left the review in your private draft, so the author has not seen the 1 finding below.',
    )
  })

  it('says the review found nothing when it found nothing, and says nothing of the author after a Comment', () => {
    assert.match(reviewFacts('nothing', 'PASS', {}).posted ?? '', /found nothing to flag/)
    assert.equal(reviewFacts('comment', 'REVISE', { major: 1 }).posted, null)
  })

  it('says it would not have been approved anyway only when the stored gate says no, with the problems counted', () => {
    assert.equal(
      reviewFacts('nothing', 'REVISE', { major: 1, minor: 11, nit: 2, question: 1 }).gate,
      'The review also found things to fix, so it would not have been approved anyway: 1 major, 11 minors.',
    )
    assert.equal(reviewFacts('nothing', 'PASS', { nit: 2 }).gate, null)
    assert.equal(reviewFacts('nothing', 'STOP', { major: 1 }).gate, null)
    assert.equal(reviewFacts('nothing', 'REVISE', { question: 2 }).gate, null)
  })

  it('never says the review would have been approved', () => {
    for (const gate of ['PASS', 'REVISE', 'STOP']) {
      for (const kind of ['nothing', 'draft', 'comment']) {
        const f = reviewFacts(kind, gate, { minor: 2 })
        assert.ok(
          !/would have been approved(?! anyway)|would be approved|was clean/i.test(
            `${f.posted} ${f.gate}`,
          ),
        )
        assert.ok(!/would not have been approved/.test(f.posted ?? ''))
      }
    }
  })
})

describe('reading the stored places again', () => {
  it('drops an unknown source or code, a bad number and a non-object, and keeps the total', () => {
    const read = readScan({
      total: 9,
      signals: [
        { source: 'added-line', code: 'bom-inside', path: 'a.ts', line: 2, cp: 0xfeff },
        { source: 'nowhere', code: 'bom-inside' },
        { source: 'body', code: 'made-up' },
        { source: 'body', code: 'ignore-prior', line: -4, cp: 99999999 },
        7,
      ],
    })
    assert.equal(read?.total, 9)
    assert.deepEqual(read?.signals, [
      { source: 'added-line', code: 'bom-inside', path: 'a.ts', line: 2, cp: 0xfeff },
      { source: 'body', code: 'ignore-prior' },
    ])
  })

  it('has nothing for a record without places, or with a damaged one', () => {
    assert.equal(readScan(undefined), null)
    assert.equal(readScan({ total: 'x', signals: [] }), null)
    assert.equal(readScan({ total: 1, signals: 'x' }), null)
    assert.equal(readScan({ total: 1, signals: [] }), null)
  })
})
