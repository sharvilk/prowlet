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

  it('leaves findings that do not hold a note the same objects, and treats regular expression characters as text', () => {
    const f = finding('f1', { title: 'plain', body: 'a b' })
    const out = without([f], ['a.b (x)', '  '])
    assert.equal(out.changed, 0)
    assert.equal(out.findings[0], f)
    const g = finding('f2', { title: 'axb (x)' })
    assert.equal(without([g], ['a.b (x)']).changed, 0)
    assert.equal(without([], [FACT]).changed, 0)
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
    assert.equal(
      left('It fails: the night job exports the ledger.', [NOTE]),
      `It fails: ${NOTE_REMOVED}.`,
    )
    assert.equal(
      left('So the **night job** exports\nthe `ledger`, twice.', [NOTE]),
      `So ${NOTE_REMOVED}\`, twice.`,
    )
    assert.equal(
      left('Later the ledger (to the bank) before six fails.', [NOTE]),
      `Later ${NOTE_REMOVED} fails.`,
    )
    assert.equal(
      left('The café is closed on every monday', ['the cafe\u0301 is closed on every monday']),
      NOTE_REMOVED,
    )
  })

  it('is taken out beside a name of the note, whichever comes first', () => {
    const both = [NOTE, 'It lives on https://bank.acme.example']
    const body =
      'If the night job exports the ledger, bank.acme.example fails; bank.acme.example is down.'
    assert.equal(
      left(body, both),
      `If ${NOTE_REMOVED}, ${NOTE_REMOVED} fails; ${NOTE_REMOVED} is down.`,
    )
  })

  it('is left with five words, or in other words', () => {
    for (const body of [
      'The night job exports the rows.',
      'The ledger goes to the bank at night, before six.',
    ]) {
      assert.equal(left(body, [NOTE]), body)
    }
  })

  it('is left when the pull request has the same words together, and only then', () => {
    const body = 'Here the night job exports the ledger twice.'
    assert.equal(left(body, [NOTE], ['+ // the night job exports the ledger']), body)
    assert.notEqual(left(body, [NOTE], ['night job', 'the ledger exports the']), body)
  })

  it('takes a suggestion or a diagram whole, so nobody applies code with a hole in it', () => {
    const f = finding('f1', { suggestion: `// ${NOTE}\nsend()`, diagram: `a -> ${NOTE}` })
    const [out] = without([f], [NOTE]).findings
    assert.deepEqual([out?.suggestion, out?.diagram], [null, null])
  })
})

describe('a name in a note', () => {
  it('is taken out wherever it stands: hosts, addresses and amounts of money', () => {
    for (const [note, body, expected] of [
      [
        'Logs are at https://logs.acme.example/app?x=1',
        'It calls logs.acme.example twice',
        'It calls [removed] twice',
      ],
      ['ssh deploy@db1.acme.example', 'reaches db1.acme.example.', 'reaches [removed].'],
      ['admin panel: panel.acme.prod:8443', 'open panel.acme.prod', 'open [removed]'],
      [
        'The console is https://umbrella.sh/login',
        'umbrella.sh answers 500',
        '[removed] answers 500',
      ],
      ['Ask riley@acme.example first', 'Mail riley@acme.example', 'Mail [removed]'],
      [
        'The old host is 10.20.30.40',
        'It still points at 10.20.30.40',
        'It still points at [removed]',
      ],
      ['Acme pays $40k', 'They pay 40k or $40K a month', 'They pay [removed] or [removed] a month'],
      [
        'Bob earns $90,000',
        'Not 90000, USD 90,000 or $90,000',
        'Not [removed], [removed] or [removed]',
      ],
      [
        'The fee is 30 euros',
        'The fee of 30 euros is charged twice',
        'The fee of [removed] is charged twice',
      ],
    ] as const) {
      assert.equal(left(body, [note]), expected, note)
      assert.equal(left(body, [note], [note]), body, `public: ${note}`)
    }
  })

  it('is found in cleaned Markdown and as a part of a longer host', () => {
    assert.equal(
      left('see my\\-db.acme.example', ['db: https://my-db.acme.example']),
      'see [removed]',
    )
    assert.equal(left('eu.logs.acme.example', ['https://logs.acme.example']), 'eu.[removed]')
  })

  it('is not what code calls, a file with its line, a version, a duration or a host everybody names', () => {
    for (const [note, body] of [
      ['Use logger.info and config.get', '`logger.info` is missing; config.get has the default'],
      ['Compare with crypto.timingSafeEqual', 'Use crypto.timingSafeEqual'],
      ['See refund.ts:120 and api.refund.ts:12', 'api.refund.ts and refund.ts:120 differ'],
      ['Needs node 24.1.0', 'node 24.1.0 has it'],
      ['Entries live 5m, 100 users a page', '5m is short for 100 users'],
      ['Follow https://github.com/acme/style', 'imports github.com/acme/api'],
      ['The fee is $30', 'after 30 seconds'],
    ] as const) {
      assert.equal(left(body, [note]), body, note)
    }
  })
})
