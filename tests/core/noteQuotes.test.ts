// Taking a note out of a finding that repeats it.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { scrubText } from '../../src/core/findings.js'
import { createNoteGuard, NOTE_REMOVED } from '../../src/core/noteQuotes.js'
import type { Finding } from '../../src/core/findings.js'
import { finding } from '../findingFixtures.js'

const FACT = 'SQL migrations are applied by hand.'

const without = (
  findings: readonly Finding[],
  facts: readonly string[],
  pull: readonly string[] = [],
) => createNoteGuard(facts, pull)(findings)
/** A finding's explanation once the notes are taken out of it. */
const left = (body: string, facts: readonly string[], pull: readonly string[] = []): string =>
  without([finding('f1', { body })], facts, pull).findings[0]!.body

describe('a quote of a note', () => {
  it('removes a note with an underscore or backticks from text already cleaned', () => {
    const note = 'the acme_billing job runs `sync` every night'
    const body = scrubText(`This breaks: ${note}.`, 'prose')?.text ?? ''
    const out = without([finding('f1', { body })], [note])
    assert.equal(out.changed, 1)
    assert.equal(out.findings[0]?.body, `This breaks: ${NOTE_REMOVED}.`)
  })

  it('replaces a note in any text field, whatever its case or spacing', () => {
    const f = finding('f1', {
      title: 'sql  MIGRATIONS are applied\nby hand.',
      body: `Because ${FACT} Also fine.`,
      evidence: FACT,
      suggestion: null,
    })
    const { findings, changed } = without([f], [FACT])
    assert.equal(changed, 1)
    assert.equal(findings[0]?.title, `${NOTE_REMOVED}.`)
    assert.equal(findings[0]?.body, `Because ${NOTE_REMOVED}. Also fine.`)
    assert.equal(findings[0]?.evidence, `${NOTE_REMOVED}.`)
    assert.equal(findings[0]?.suggestion, null)
  })

  it('leaves a note of fewer than five words alone, and strips one of five', () => {
    const f = finding('f1', { title: 'Please use pnpm here', body: 'run pnpm install now ok' })
    assert.equal(without([f], ['use pnpm']).changed, 0)
    assert.equal(without([f], ['use pnpm']).findings[0], f)
    const g = without([f], ['run pnpm install now ok'])
    assert.equal(g.changed, 1)
    assert.equal(g.findings[0]?.body, NOTE_REMOVED)
    assert.equal(without([f], ['run pnpm install now']).changed, 0, 'four words')
  })

  it('leaves findings that do not hold a note the same objects', () => {
    const f = finding('f1', { title: 'plain', body: 'a b' })
    const out = without([f], [FACT, '  '])
    assert.equal(out.changed, 0)
    assert.equal(out.findings[0], f)
    assert.equal(without([], [FACT]).changed, 0)
  })

  it('removes a note with signs, a link, a home path or an emoji from text already cleaned', () => {
    for (const note of [
      'Zephyr & Quill share one ledger key',
      'keep retries < five for Zephyr always',
      'orders -> ledger -> bank for Zephyr nightly',
      'See https://wiki.example.test/zephyr for how refunds work',
      'logs live in /Users/zed/ledger on Zephyr box',
      'Zephyr pays late \u26a0\ufe0f never chase them',
      'Zephyr is on a legacy plan \u2014 never touch billing',
    ]) {
      const body = scrubText(`This breaks: ${note}. Then`, 'prose')?.text ?? ''
      assert.equal(left(body, [note]), `This breaks: ${NOTE_REMOVED}. Then`, note)
      assert.equal(
        left(body, [note], [note]),
        body.includes('REDACTED') || body.includes('link-')
          ? `This breaks: ${NOTE_REMOVED}. Then`
          : body,
        `public: ${note}`,
      )
    }
    const closed = 'It is on a legacy plan\u2014never touch billing.'
    assert.equal(
      left(closed, ['on a legacy plan \u2013 never touch billing']),
      `It is ${NOTE_REMOVED}.`,
    )
  })

  it('takes a note id out of every text field of a finding, even with only a short note to hide', () => {
    const f = finding('f1', {
      title: 'Covered by M-3F9A1C20?',
      body: 'See m-3f9a1c20 and m-00000000.',
      evidence: 'm-3f9a1c20',
      suggestion: 'Drop it (m-3f9a1c20).',
    })
    const { findings, changed } = without([f], ['use pnpm'])
    assert.equal(changed, 0, 'an id is not a quoted note')
    assert.equal(findings[0]?.title, `Covered by ${NOTE_REMOVED}?`)
    assert.equal(findings[0]?.body, `See ${NOTE_REMOVED} and ${NOTE_REMOVED}.`)
    assert.equal(findings[0]?.evidence, NOTE_REMOVED)
    assert.equal(findings[0]?.suggestion, `Drop it (${NOTE_REMOVED}).`)
  })

  it('takes out a whole note id only, never the end of a longer word', () => {
    const f = finding('f1', {
      title: 'item-deadbeef and m-3f9a1c20x and algorithm-0a1b2c3d4e',
      body: 'Covered by (m-3F9A1C20) and `m-3f9a1c20`.',
    })
    const { findings } = without([f], ['use pnpm'])
    assert.equal(findings[0]?.title, 'item-deadbeef and m-3f9a1c20x and algorithm-0a1b2c3d4e')
    assert.equal(findings[0]?.body, `Covered by (${NOTE_REMOVED}) and \`${NOTE_REMOVED}\`.`)
  })

  it('leaves a review with no notes untouched, id-shaped text included', () => {
    const f = finding('f1', { title: 'm-3f9a1c20 is a branch name' })
    assert.equal(without([f], []).findings[0], f)
  })
})

describe('a part of a note', () => {
  const NOTE = 'the night job exports the ledger to the bank before six'

  it('is a quote from six words in a row on, across punctuation, Markdown and a line break', () => {
    for (const [body, expected] of [
      ['It fails: the night job exports the ledger.', 'It fails: [removed].'],
      ['So the **night job** exports\nthe `ledger`, twice.', 'So [removed]`, twice.'],
      ['Later the ledger (to the bank) before six fails.', 'Later [removed] fails.'],
      [
        'The night job exports the ledger; the night job exports the ledger.',
        '[removed]; [removed].',
      ],
    ] as const) {
      assert.equal(left(body, [NOTE]), expected)
    }
    const accented = left('The café is closed every monday', [
      'the cafe\u0301 is closed every monday',
    ])
    assert.equal(accented, NOTE_REMOVED)
  })

  it('is left with five words, or in other words', () => {
    for (const body of [
      'The night job exports the rows.',
      'The ledger goes to the bank at night, before six.',
    ]) {
      assert.equal(left(body, [NOTE]), body)
    }
  })

  it('is never a path, a command or a long name: each is one word', () => {
    for (const [note, body] of [
      [
        'Use roundMoney from packages/api/src/shared/money.ts',
        'packages/api/src/shared/money.ts rounds',
      ],
      ['Set MAX_ROWS_PER_PAGE_FOR_EXPORT', 'MAX_ROWS_PER_PAGE_FOR_EXPORT is not read'],
      ['Run npm run test:unit -- --watch=false', 'run test:unit -- --watch=false in CI'],
      ['Compare with crypto.timingSafeEqual', 'Use crypto.timingSafeEqual'],
    ] as const) {
      assert.equal(left(body, [note]), body)
    }
  })

  it('is left when it may be said: the same words together in the pull request', () => {
    const body = 'Here the night job exports the ledger twice.'
    assert.equal(left(body, [NOTE], ['+ // the night job exports the ledger']), body)
    assert.notEqual(left(body, [NOTE], ['night job', 'the ledger exports the']), body)
  })

  it('stays in the title of a finding made before, by which it is known again', () => {
    const f = finding('f1', { title: `Slow: ${NOTE}`, body: `As ${NOTE}.` })
    const [out] = createNoteGuard([NOTE], [], (one) => one.title === f.title)([f]).findings
    assert.deepEqual([out?.title, out?.body], [f.title, `As ${NOTE_REMOVED}.`])
  })

  it('takes a suggestion or a diagram whole, so nobody applies code with a hole in it', () => {
    const f = finding('f1', { suggestion: `// ${NOTE}\nsend()`, diagram: `a -> ${NOTE}` })
    const [out] = without([f], [NOTE]).findings
    assert.deepEqual([out?.suggestion, out?.diagram], [null, null])
  })

  it('is looked for in every note, long and short, also where two overlap', () => {
    const facts = [
      NOTE,
      'the release train leaves every second Tuesday at noon',
      'never page Riley at night',
      'never page Riley at night before the call',
    ]
    for (const [body, expected] of [
      ['Never page Riley at night: the night job exports the ledger.', '[removed]: [removed].'],
      ['The release train leaves every second Tuesday.', '[removed].'],
      ['So never page Riley at night before it is over.', 'So [removed] it is over.'],
    ] as const) {
      assert.equal(left(body, facts), expected)
    }
  })
})
