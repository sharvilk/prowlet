// Taking a note out of a finding that repeats it.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { scrubText } from '../../src/core/findings.js'
import { NOTE_REMOVED, withoutQuotedNotes } from '../../src/core/noteQuotes.js'
import { finding } from '../findingFixtures.js'

const FACT = 'SQL migrations are applied by hand.'

describe('withoutQuotedNotes', () => {
  it('removes a note with an underscore or backticks from text already cleaned', () => {
    const note = 'the acme_billing job runs `sync` every night'
    const body = scrubText(`This breaks: ${note}.`, 'prose')?.text ?? ''
    const out = withoutQuotedNotes([finding('f1', { body })], [note])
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
    const { findings, changed } = withoutQuotedNotes([f], [FACT])
    assert.equal(changed, 1)
    assert.equal(findings[0]?.title, NOTE_REMOVED)
    assert.equal(findings[0]?.body, `Because ${NOTE_REMOVED} Also fine.`)
    assert.equal(findings[0]?.evidence, NOTE_REMOVED)
    assert.equal(findings[0]?.suggestion, null)
  })

  it('leaves a note of fewer than five words alone, and strips one of five', () => {
    const f = finding('f1', { title: 'Please use pnpm here', body: 'run pnpm install now ok' })
    assert.equal(withoutQuotedNotes([f], ['use pnpm']).changed, 0)
    assert.equal(withoutQuotedNotes([f], ['use pnpm']).findings[0], f)
    const g = withoutQuotedNotes([f], ['run pnpm install now ok'])
    assert.equal(g.changed, 1)
    assert.equal(g.findings[0]?.body, NOTE_REMOVED)
    assert.equal(withoutQuotedNotes([f], ['run pnpm install now']).changed, 0, 'four words')
  })

  it('leaves findings that do not hold a note the same objects, and treats regular expression characters as text', () => {
    const f = finding('f1', { title: 'plain', body: 'a b' })
    const out = withoutQuotedNotes([f], ['a.b (x)', '  '])
    assert.equal(out.changed, 0)
    assert.equal(out.findings[0], f)
    const g = finding('f2', { title: 'axb (x)' })
    assert.equal(withoutQuotedNotes([g], ['a.b (x)']).changed, 0)
    assert.equal(withoutQuotedNotes([], [FACT]).changed, 0)
  })

  it('takes a note id out of every text field of a finding, even with only a short note to hide', () => {
    const f = finding('f1', {
      title: 'Covered by M-3F9A1C20?',
      body: 'See m-3f9a1c20 and m-00000000.',
      evidence: 'm-3f9a1c20',
      suggestion: 'Drop it (m-3f9a1c20).',
    })
    const { findings, changed } = withoutQuotedNotes([f], ['use pnpm'])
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
    const { findings } = withoutQuotedNotes([f], ['use pnpm'])
    assert.equal(findings[0]?.title, 'item-deadbeef and m-3f9a1c20x and algorithm-0a1b2c3d4e')
    assert.equal(findings[0]?.body, `Covered by (${NOTE_REMOVED}) and \`${NOTE_REMOVED}\`.`)
  })

  it('leaves a review with no notes untouched, id-shaped text included', () => {
    const f = finding('f1', { title: 'm-3f9a1c20 is a branch name' })
    assert.equal(withoutQuotedNotes([f], []).findings[0], f)
  })
})
