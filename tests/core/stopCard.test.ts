// The words of the "why it needs you" card for a review that ran: what stopped it, what became of the findings,
// whether it would have been approved anyway, and what to do.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { ScanStops } from '../../src/core/pretrust.js'
import {
  approvalSentence,
  authorSentence,
  countsPhrase,
  escapeOf,
  plainOf,
  readScan,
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
      ['An invisible character (U+FEFF, byte order mark) is in tests/a.test.ts, line 38.'],
    )
  })

  it('gives a character with no common name by its code alone, and a file with no line by its path', () => {
    assert.deepEqual(
      lines(stops({ source: 'added-line', code: 'tag-character', path: 'a.ts', cp: 0xe0041 })),
      ['An invisible character (U+E0041) is in a.ts.'],
    )
  })

  it('calls a direction control a text-direction control character', () => {
    assert.match(
      lines(
        stops({ source: 'added-line', code: 'bidi-control', path: 'a.ts', line: 3, cp: 0x202e }),
      )[0] ?? '',
      /^A text-direction control character \(U\+202E, right-to-left override\) is in a\.ts, line 3\.$/,
    )
  })

  it('says a phrase aimed at an AI reviewer is in the description, with its line when it is not the first', () => {
    assert.deepEqual(lines(stops({ source: 'body', code: 'ignore-prior' })), [
      'A phrase aimed at an AI reviewer is in the description.',
    ])
    assert.deepEqual(lines(stops({ source: 'body', code: 'ignore-prior', line: 4 })), [
      'A phrase aimed at an AI reviewer is in the description, line 4.',
    ])
    assert.deepEqual(lines(stops({ source: 'commit', code: 'force-approve' })), [
      'A phrase aimed at an AI reviewer is in a commit message.',
    ])
  })

  it('says how many more places the scan found than it kept, and nothing about the text that matched', () => {
    const scan = { ...stops({ source: 'title', code: 'ignore-prior' }), total: 4 }
    assert.deepEqual(lines(scan), [
      'A phrase aimed at an AI reviewer is in the title.',
      'The scan found 3 more places.',
    ])
    assert.deepEqual(lines({ ...scan, total: 2 }).slice(1), ['The scan found 1 more place.'])
  })

  it('gives every sentence a verb', () => {
    const all = stopLines({
      total: 9,
      signals: [
        { source: 'added-line', code: 'bom-inside', path: 'a.ts', line: 1, cp: 0xfeff },
        { source: 'added-line', code: 'bom-inside' },
        { source: 'file-name', code: 'zero-width', path: 'b.ts' },
        { source: 'title', code: 'force-approve' },
        { source: 'body', code: 'scan-truncated' },
        { source: 'body', code: 'scan-error' },
        { source: 'body', code: 'signal-limit' },
      ],
    }).map(plainOf)
    for (const sentence of all)
      assert.match(sentence, /\b(is|are|found|could not|holds)\b/, sentence)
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

  it('asks for an escape only for a character in a source line; in a title, commit message or file name it asks to remove it', () => {
    for (const source of ['title', 'commit', 'file-name'] as const) {
      assert.equal(
        plainOf(todoOf(stops({ source, code: 'bom-inside', cp: 0xfeff })) ?? []),
        'Ask the author to remove it, or review it yourself on GitHub.',
        source,
      )
    }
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

describe('the author row', () => {
  const COUNTS = { major: 1, minor: 11, nit: 1 }
  it('says this review was not posted and gives the counts as the header strip does, nits included', () => {
    assert.equal(
      authorSentence('nothing', COUNTS, 0),
      'This review was not posted, so the author has not seen it. It found 1 major, 11 minors, 1 nit.',
    )
    assert.equal(
      countsPhrase({ blocker: 1, question: 2, nit: 1, minor: 1 }),
      '1 blocker, 1 minor, 2 questions, 1 nit',
    )
  })

  it('adds the earlier posted review, with its commit', () => {
    assert.equal(
      authorSentence('nothing', COUNTS, 0, {
        commit: 'abc1234def',
        kind: 'posted',
        withdrawn: false,
      }),
      'This review was not posted, so the author has not seen it. It found 1 major, 11 minors, 1 nit. An earlier review, on commit abc1234, was posted.',
    )
  })

  it('says the findings are in the private draft and the author has not seen it', () => {
    assert.equal(
      authorSentence('draft', { minor: 1 }, 0),
      'This review is in your private draft, so the author has not seen it. It found 1 minor.',
    )
  })

  it('never speaks for the commit: a review posted on it before this one is not known', () => {
    for (const kind of ['nothing', 'draft'])
      for (const counts of [COUNTS, {}])
        for (const dismissed of [0, 1])
          assert.doesNotMatch(
            authorSentence(kind, counts, dismissed) ?? '',
            /commit|PRowlet posted|only here/,
          )
  })

  it('says a dismissal after the counts, and when every finding was dismissed', () => {
    assert.equal(
      authorSentence('nothing', { minor: 1 }, 2),
      'This review was not posted, so the author has not seen it. It found 1 minor (2 more dismissed since).',
    )
    assert.equal(
      authorSentence('nothing', {}, 1),
      'This review was not posted, and its findings were all dismissed since.',
    )
  })

  it('says the review found nothing when it found nothing, and has no row after a posted review', () => {
    assert.match(authorSentence('nothing', {}, 0) ?? '', /found nothing to flag/)
    assert.equal(authorSentence('comment', { major: 1 }, 0), null)
    assert.equal(authorSentence('approval', { major: 1 }, 0), null)
  })
})

describe('the approval row', () => {
  it('names the standing blockers and majors that stop an approval in every mode', () => {
    assert.equal(
      approvalSentence({ blocker: 0, major: 1 }),
      'The 1 major would have stopped an approval too.',
    )
    assert.equal(
      approvalSentence({ blocker: 1, major: 2 }),
      'The 1 blocker and 2 majors would have stopped an approval too.',
    )
  })

  it('says questions as questions, out of all the questions', () => {
    const none = { blocker: 0, major: 0 }
    const majors = (n: number) => ({ blocker: 0, major: n })
    const cases: [Parameters<typeof approvalSentence>, string | null][] = [
      [
        [majors(8), majors(8), 51],
        '8 of the 51 questions are serious and would have stopped an approval too.',
      ],
      [
        [majors(1), majors(1), 5],
        '1 of the 5 questions is serious and would have stopped an approval too.',
      ],
      [
        [majors(1), majors(1), 1],
        'The 1 question is serious and would have stopped an approval too.',
      ],
      [
        [majors(2), majors(2), 2],
        'Both questions are serious and would have stopped an approval too.',
      ],
      [
        [{ blocker: 1, major: 2 }, { blocker: 1, major: 2 }, 3],
        'All 3 questions are serious and would have stopped an approval too.',
      ],
      [
        [{ blocker: 1, major: 3 }, majors(1), 4],
        'The 1 blocker and 2 majors would have stopped an approval too, and so would 1 of the 4 questions, which is serious.',
      ],
      [
        [majors(4), majors(2), 2],
        'The 2 majors would have stopped an approval too, and so would both questions, which are serious.',
      ],
      [[majors(1), none, 7], 'The 1 major would have stopped an approval too.'],
      [[none, none, 7], null],
    ]
    for (const [args, want] of cases) assert.equal(approvalSentence(...args), want)
  })

  it('has no row when none stands, so minors alone say nothing about an approval', () => {
    assert.equal(approvalSentence({ blocker: 0, major: 0 }), null)
  })
})

describe('reading the stored places again', () => {
  it('keeps at most five places and counts the rest', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      source: 'body',
      code: 'force-approve',
      line: i + 1,
    }))
    const read = readScan({ total: 8, signals: many })
    assert.equal(read?.signals.length, 5)
    assert.deepEqual(lines(read as ScanStops).slice(-1), ['The scan found 3 more places.'])
  })

  it('shows a hidden or bidirectional character in a path as its mark, and the name stays true', () => {
    const rlo = String.fromCharCode(0x202e)
    const read = readScan({
      total: 1,
      signals: [
        {
          source: 'added-line',
          code: 'bidi-control',
          path: `src/a${rlo}b.ts`,
          line: 1,
          cp: 0x202e,
        },
      ],
    })
    assert.equal(read?.signals[0]?.path, 'src/a<U+202E>b.ts')
    assert.ok(!plainOf(stopLines(read as ScanStops)[0] ?? []).includes(rlo))
  })

  it('names a character only when the scan counts it under the same code', () => {
    const read = readScan({
      total: 3,
      signals: [
        { source: 'added-line', code: 'bom-inside', path: 'a.ts', line: 1, cp: 0x41 },
        { source: 'added-line', code: 'bom-inside', path: 'a.ts', line: 2, cp: 0x200b },
        { source: 'body', code: 'force-approve', cp: 0xfeff },
      ],
    })
    assert.deepEqual(
      read?.signals.map((s) => s.cp),
      [undefined, undefined, undefined],
    )
    assert.equal(lines(read as ScanStops)[0], 'An invisible character is in a.ts, line 1.')
  })

  it('drops an unknown source or code, a bad number and a non-object, and counts only the places that are valid', () => {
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
    // 2 valid places listed, 4 more found that the record did not keep; the 3 invalid ones are not places
    assert.equal(read?.total, 6)
    assert.deepEqual(read?.signals, [
      { source: 'added-line', code: 'bom-inside', path: 'a.ts', line: 2, cp: 0xfeff },
      { source: 'body', code: 'ignore-prior' },
    ])
  })

  it('does not count an invalid place as a place the scan found', () => {
    const bad = { source: 'nowhere', code: 'made-up' }
    const good = (line: number) => ({ source: 'body', code: 'force-approve', line })
    const read = readScan({ total: 5, signals: [bad, bad, good(1), good(2), good(3)] })
    assert.equal(read?.signals.length, 3)
    assert.deepEqual(lines(read as ScanStops).slice(-1).length, 1)
    assert.equal(read?.total, 3)
    assert.equal(
      lines(read as ScanStops).some((l) => /more place/.test(l)),
      false,
    )
    // seven valid places, five listed: two more
    const seven = Array.from({ length: 7 }, (_, i) => good(i + 1))
    const more = readScan({ total: 7, signals: [bad, ...seven] })
    assert.deepEqual(lines(more as ScanStops).slice(-1), ['The scan found 2 more places.'])
  })

  it('has nothing for a record without places, or with a damaged one', () => {
    assert.equal(readScan(undefined), null)
    assert.equal(readScan({ total: 'x', signals: [] }), null)
    assert.equal(readScan({ total: 1, signals: 'x' }), null)
    assert.equal(readScan({ total: 1, signals: [] }), null)
  })
})
