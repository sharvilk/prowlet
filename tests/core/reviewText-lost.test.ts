// A check whose findings could not be read never reads as one that found nothing, in any footer style, and the loss is
// said where the folded part is not there to say it.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { CleanedFinding } from '../../src/core/publisher.js'
import type { TextSource } from '../../src/core/reviewTextInput.js'
import { finding } from '../findingFixtures.js'
import { writtenReview } from '../helpers/reviewBody.js'

const traced = (severity: 'minor' | 'nit', id: string): CleanedFinding =>
  ({
    ...finding(id, { severity }),
    source: { pass: 'reviewer', lens: 'trace' },
  }) as CleanedFinding

const written = (facts: Partial<TextSource>): string =>
  writtenReview({ lensesRan: ['correctness', 'trace'], ...facts })

const said = (body: string, words: RegExp): number => body.match(words)?.length ?? 0

describe('a check whose findings could not be read', () => {
  const first = { unreadAnswers: [{ reading: 'first' as const, count: 1 }] }

  for (const footerStyle of ['full', 'names'] as const) {
    it(`does not read as nothing found (${footerStyle})`, () => {
      const body = written({ ...first, footerStyle })
      assert.match(body, /broken flows \(1 could not be read\)/)
      assert.doesNotMatch(body, /broken flows[^,\n]*nothing/)
      assert.match(body, /bugs \(nothing found\)/)
    })
  }

  it('says the count beside what was kept', () => {
    const findings = { blocking: [], questions: [], dropped: [], nits: [] as CleanedFinding[] }
    findings.nits.push(traced('nit', 'n1'), traced('nit', 'n2'))
    const body = written({ ...first, findings })
    assert.match(body, /broken flows \(2 nits, 1 could not be read\)/)
  })

  it('counts both readings, and says an answer that could not be used', () => {
    const both = {
      unreadAnswers: [
        { reading: 'first' as const, count: 2 },
        { reading: 'second' as const, count: 1 },
      ],
    }
    assert.match(written(both), /broken flows \(3 could not be read\)/)
    const unusable = written({ unreadAnswers: [{ reading: 'second' }] })
    assert.match(unusable, /broken flows \(1 answer could not be read\)/)
  })

  it('says the loss once where there is no folded part', () => {
    const names = written({ ...first, footerStyle: 'names' })
    assert.equal(said(names, /could not be read/g), 1)
    const one = written({ ...first, footerStyle: 'one_line' })
    assert.equal(said(one, /could not be read/g), 1)
    assert.match(one, /^1 of the first reading's findings could not be read\.$/m)
  })

  it('says a loss of the extra reading, which is no check, once in every style', () => {
    for (const footerStyle of ['full', 'names', 'one_line'] as const) {
      const body = written({ footerStyle, unreadAnswers: [{ reading: 'extra', count: 2 }] })
      assert.equal(said(body, /2 of the extra reading's findings could not be read\./g), 1)
    }
  })

  it('says once that two readings had no usable answer', () => {
    const body = written({ unreadAnswers: [{ reading: 'first' }, { reading: 'second' }] })
    assert.equal(said(body, /so this review rests on the other passes\./g), 1)
    assert.match(body, /^The first and second readings' answers could not be used/m)
  })
})
