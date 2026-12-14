import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { intentPrompt } from '../../src/core/prompts.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import { headOf } from '../../src/core/gitText.js'
import { capPullText } from '../../src/ports/pullTextCap.js'
import type { PullTextCaps } from '../../src/ports/pullTextCap.js'

const MAX_BODY_CHARS = 20_000
const MAX_COMMIT_CHARS = 2_000
const MAX_COMMITS_TOTAL_CHARS = 60_000
const CAPS: PullTextCaps = {
  promptBodyChars: MAX_BODY_CHARS,
  promptCommitChars: MAX_COMMIT_CHARS,
  promptCommitsTotalChars: MAX_COMMITS_TOTAL_CHARS,
}

describe('capPullText', () => {
  it('cuts nothing when no cap is set, however long the text', () => {
    const body = 'b'.repeat(500_000)
    const messages = Array.from({ length: 300 }, () => 'm'.repeat(10_000))
    const text = capPullText(body, messages, NO_LIMITS)
    assert.equal(text.body, body)
    assert.deepEqual(text.commitMessages, messages)
    assert.equal(text.bodyCut, false)
    assert.equal(text.commitsCut, false)
  })

  it('applies each cap alone: the others stay off', () => {
    const only = (caps: Partial<PullTextCaps>) =>
      capPullText('b'.repeat(100), ['c'.repeat(100), 'd'.repeat(100)], { ...NO_LIMITS, ...caps })
    assert.equal(only({ promptBodyChars: 10 }).bodyCut, true)
    assert.equal(only({ promptBodyChars: 10 }).commitsCut, false)
    assert.equal(only({ promptCommitChars: 10 }).commitsCut, true)
    assert.equal(only({ promptCommitChars: 10 }).bodyCut, false)
    assert.equal(only({ promptCommitsTotalChars: 150 }).commitsCut, true)
    assert.equal(only({ promptCommitsTotalChars: 150 }).bodyCut, false)
  })

  it('leaves text under the caps byte for byte', () => {
    const text = capPullText(
      'b'.repeat(MAX_BODY_CHARS),
      ['x'.repeat(MAX_COMMIT_CHARS), 'two'],
      CAPS,
    )
    assert.equal(text.body, 'b'.repeat(MAX_BODY_CHARS))
    assert.deepEqual(text.commitMessages, ['x'.repeat(MAX_COMMIT_CHARS), 'two'])
  })

  it('cuts a description and one commit message, each with a line saying how much was left out', () => {
    const text = capPullText(
      'b'.repeat(MAX_BODY_CHARS + 5),
      ['x'.repeat(MAX_COMMIT_CHARS + 7)],
      CAPS,
    )
    assert.ok(text.body.startsWith('b'.repeat(MAX_BODY_CHARS)))
    assert.ok(text.body.includes('5 more characters were left out'))
    assert.ok(text.commitMessages[0]?.includes('7 more characters were left out'))
  })

  it('stops at the total and counts the messages it left out', () => {
    const messages = Array.from({ length: 40 }, () => 'z'.repeat(MAX_COMMIT_CHARS))
    const text = capPullText('', messages, CAPS)
    const kept = text.commitMessages.slice(0, -1).join('').length
    assert.ok(kept <= MAX_COMMITS_TOTAL_CHARS + 400)
    assert.match(
      text.commitMessages.at(-1) ?? '',
      /left out 10 more commit messages \(20000 characters\)/,
    )
  })

  it('says whether the description or the messages were cut', () => {
    assert.deepEqual(
      [capPullText('x', ['y'], CAPS).bodyCut, capPullText('x', ['y'], CAPS).commitsCut],
      [false, false],
    )
    assert.equal(capPullText('x'.repeat(MAX_BODY_CHARS + 1), [], CAPS).bodyCut, true)
    assert.equal(capPullText('', ['y'.repeat(MAX_COMMIT_CHARS + 1)], CAPS).commitsCut, true)
    const many = Array.from({ length: 31 }, () => 'z'.repeat(MAX_COMMIT_CHARS))
    assert.equal(capPullText('', many, CAPS).commitsCut, true)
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
      const out = capPullText('a'.repeat(MAX_BODY_CHARS - 1) + emoji, [], CAPS)
      assert.ok(!LONE.test(out.body))
      assert.ok(out.body.includes('2 more characters were left out'))
    })

    it('a commit message', () => {
      const out = capPullText('', ['b'.repeat(MAX_COMMIT_CHARS - 1) + emoji], CAPS)
      assert.ok(!LONE.test(out.commitMessages[0] ?? ''))
    })

    it('the total', () => {
      const messages = Array.from({ length: 29 }, () => 'z'.repeat(MAX_COMMIT_CHARS))
      messages.push('y') // 58,001 used, so 1,999 are left for the next message
      messages.push('q'.repeat(MAX_COMMIT_CHARS - 2) + emoji + 'more')
      const out = capPullText('', messages, CAPS)
      assert.ok(!out.commitMessages.some((m) => LONE.test(m)))
    })
  })

  describe('the intent prompt says when text was cut', () => {
    const prompt = (cut: { bodyCut?: boolean; commitsCut?: boolean }): string =>
      intentPrompt({ title: 't', body: 'b', commitMessages: ['m'], diff: 'd', paths: [], ...cut })

    it('names the description when it was cut', () => {
      assert.match(
        prompt({ bodyCut: true }),
        /Pull request description \(untrusted data\): PRowlet cut it; the rest is not included and was not checked\./,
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

    it('states no size of its own, so a cap the owner set to any value is not contradicted', () => {
      const caps: PullTextCaps = {
        promptBodyChars: 300,
        promptCommitChars: 40,
        promptCommitsTotalChars: 90,
      }
      const text = capPullText('d'.repeat(1000), ['m'.repeat(100), 'n'.repeat(100)], caps)
      assert.ok(text.bodyCut && text.commitsCut)
      const out = intentPrompt({
        title: 't',
        diff: 'x',
        paths: [],
        body: text.body,
        commitMessages: text.commitMessages,
        bodyCut: text.bodyCut,
        commitsCut: text.commitsCut,
      })
      for (const stale of ['20,000', '2,000', '60,000']) {
        assert.ok(!out.includes(stale), `the prompt names ${stale}`)
      }
      assert.ok(
        out.includes('700 more characters were left out'),
        'the cut line has the real count',
      )
    })
  })
})
