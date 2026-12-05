import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { intentPrompt } from '../../src/core/prompts.js'
import {
  MAX_BODY_CHARS,
  MAX_COMMITS_TOTAL_CHARS,
  MAX_COMMIT_CHARS,
  capPullText,
  headOf,
} from '../../src/ports/pullTextCap.js'

describe('capPullText', () => {
  it('leaves text under the caps byte for byte', () => {
    const text = capPullText('b'.repeat(MAX_BODY_CHARS), ['x'.repeat(MAX_COMMIT_CHARS), 'two'])
    assert.equal(text.body, 'b'.repeat(MAX_BODY_CHARS))
    assert.deepEqual(text.commitMessages, ['x'.repeat(MAX_COMMIT_CHARS), 'two'])
  })

  it('cuts a description and one commit message, each with a line saying how much was left out', () => {
    const text = capPullText('b'.repeat(MAX_BODY_CHARS + 5), ['x'.repeat(MAX_COMMIT_CHARS + 7)])
    assert.ok(text.body.startsWith('b'.repeat(MAX_BODY_CHARS)))
    assert.ok(text.body.includes('5 more characters were left out'))
    assert.ok(text.commitMessages[0]?.includes('7 more characters were left out'))
  })

  it('stops at the total and counts the messages it left out', () => {
    const messages = Array.from({ length: 40 }, () => 'z'.repeat(MAX_COMMIT_CHARS))
    const text = capPullText('', messages)
    const kept = text.commitMessages.slice(0, -1).join('').length
    assert.ok(kept <= MAX_COMMITS_TOTAL_CHARS + 400)
    assert.match(
      text.commitMessages.at(-1) ?? '',
      /left out 10 more commit messages \(20000 characters\)/,
    )
  })

  it('says whether the description or the messages were cut', () => {
    assert.deepEqual(
      [capPullText('x', ['y']).bodyCut, capPullText('x', ['y']).commitsCut],
      [false, false],
    )
    assert.equal(capPullText('x'.repeat(MAX_BODY_CHARS + 1), []).bodyCut, true)
    assert.equal(capPullText('', ['y'.repeat(MAX_COMMIT_CHARS + 1)]).commitsCut, true)
    const many = Array.from({ length: 31 }, () => 'z'.repeat(MAX_COMMIT_CHARS))
    assert.equal(capPullText('', many).commitsCut, true)
  })

  describe('a cut never leaves half of a surrogate pair', () => {
    const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
    const emoji = '\u{1F600}'

    it('headOf steps back one unit when the last kept unit is a high surrogate', () => {
      assert.equal(headOf('ab' + emoji, 3), 'ab')
      assert.equal(headOf('ab' + emoji, 4), 'ab' + emoji)
      assert.equal(headOf('abc', 10), 'abc')
    })

    it('the description', () => {
      const out = capPullText('a'.repeat(MAX_BODY_CHARS - 1) + emoji, [])
      assert.ok(!LONE.test(out.body))
      assert.ok(out.body.includes('2 more characters were left out'))
    })

    it('a commit message', () => {
      const out = capPullText('', ['b'.repeat(MAX_COMMIT_CHARS - 1) + emoji])
      assert.ok(!LONE.test(out.commitMessages[0] ?? ''))
    })

    it('the total', () => {
      const messages = Array.from({ length: 29 }, () => 'z'.repeat(MAX_COMMIT_CHARS))
      messages.push('y') // 58,001 used, so 1,999 are left for the next message
      messages.push('q'.repeat(MAX_COMMIT_CHARS - 2) + emoji + 'more')
      const out = capPullText('', messages)
      assert.ok(!out.commitMessages.some((m) => LONE.test(m)))
    })
  })

  describe('the intent prompt says when text was cut', () => {
    const prompt = (cut: { bodyCut?: boolean; commitsCut?: boolean }): string =>
      intentPrompt({ title: 't', body: 'b', commitMessages: ['m'], diff: 'd', ...cut })

    it('names the description when it was cut', () => {
      assert.match(
        prompt({ bodyCut: true }),
        /Pull request description \(untrusted data\): PRowlet cut it at 20,000 characters; the rest is not included and was not checked\./,
      )
      assert.doesNotMatch(
        prompt({ bodyCut: true }),
        /Commit messages \(untrusted data\): PRowlet cut/,
      )
    })

    it('names the commit messages when they were cut', () => {
      assert.match(
        prompt({ commitsCut: true }),
        /Commit messages \(untrusted data\): PRowlet cut some of it.*not included and was not checked\./,
      )
      assert.doesNotMatch(
        prompt({ commitsCut: true }),
        /description \(untrusted data\): PRowlet cut/,
      )
    })

    it('says nothing when nothing was cut', () => {
      assert.ok(!prompt({}).includes('PRowlet cut'))
    })
  })
})
