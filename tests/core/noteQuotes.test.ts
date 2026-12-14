// Taking a note out of a finding that repeats it.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { NOTE_REMOVED, withoutQuotedNotes } from '../../src/core/noteQuotes.js'
import { finding } from '../findingFixtures.js'

const FACT = 'SQL migrations are applied by hand.'

describe('withoutQuotedNotes', () => {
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
})
