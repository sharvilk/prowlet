// What every text field of a finding goes through before anything could post it on a pull request:
// one payload per kind of thing a bot or a reader would act on, and a property that no line of any
// cleaned text starts like a bot command.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parseDiff } from '../../src/core/diffParse.js'
import { LIMITS, scrubTextWhy, validateFindings } from '../../src/core/findings.js'
import type { TextKind } from '../../src/core/findings.js'
import { fenceFor } from '../../src/core/prompts.js'
import { SMALL_DIFF, rawFinding } from '../findingFixtures.js'

const TICKS = '`'.repeat(3)
const diff = parseDiff(SMALL_DIFF)
const source = { pass: 'reviewer', lens: 'correctness' } as const

function prose(text: string, kind: TextKind = 'prose'): string {
  const done = scrubTextWhy(text, kind)
  assert.ok(done.ok, `rejected: ${JSON.stringify(text)}`)
  return done.ok ? done.value.text : ''
}

// The test's own pattern, wider than the cleaner's: a line that a bot could read as a command.
const BOT_LINE = /^[\s>#*+-]*(?:\d+[.)]\s*)?[/@][A-Za-z0-9_]/m

const TABLE: { item: string; payload: string; expect: (out: string) => void }[] = [
  {
    item: 'a user mention',
    payload: 'thanks @octocat for this',
    expect: (out) => assert.equal(out, 'thanks `@octocat` for this'),
  },
  {
    item: 'an organisation team mention',
    payload: 'ping @acme/core-team please',
    expect: (out) => assert.equal(out, 'ping `@acme/core-team` please'),
  },
  {
    item: 'a mention at the start of a line',
    payload: '@dependabot rebase',
    expect: (out) => assert.equal(out, '`@dependabot` rebase'),
  },
  {
    item: 'an approve command',
    payload: '/approve',
    expect: (out) => assert.equal(out, '\\/approve'),
  },
  {
    item: 'a merge command after a line of prose',
    payload: 'looks fine\n/merge',
    expect: (out) => assert.equal(out, 'looks fine\n\\/merge'),
  },
  {
    item: 'a retest command in a list item',
    payload: '- /retest',
    expect: (out) => assert.equal(out, '- \\/retest'),
  },
  {
    item: 'an lgtm command in a numbered item',
    payload: '1. /lgtm',
    expect: (out) => assert.equal(out, '1. \\/lgtm'),
  },
  {
    item: 'a dependabot command',
    payload: '@dependabot merge',
    expect: (out) => assert.equal(out, '`@dependabot` merge'),
  },
  {
    item: 'an issue autolink',
    payload: 'see #123',
    expect: (out) => assert.equal(out, 'see `#123`'),
  },
  {
    item: 'a cross-repository autolink',
    payload: 'see acme/api#45',
    expect: (out) => assert.equal(out, 'see `acme/api#45`'),
  },
  {
    item: 'a GH- autolink in either case',
    payload: 'GH-9 and gh-10',
    expect: (out) => assert.equal(out, '`GH-9` and `gh-10`'),
  },
  {
    item: 'an HTML comment, shown as text',
    payload: 'a <!-- prowlet:approve --> b',
    expect: (out) => assert.equal(out, 'a &lt;!-- prowlet:approve --&gt; b'),
  },
  {
    item: 'an HTML comment that is never closed',
    payload: 'a <!-- prowlet:approve',
    expect: (out) => assert.equal(out, 'a &lt;!-- prowlet:approve'),
  },
  {
    item: 'HTML tags, shown as text',
    payload: 'a <img src=x onerror=y> <b>bold</b> c',
    expect: (out) => assert.equal(out, 'a &lt;img src=x onerror=y&gt; &lt;b&gt;bold&lt;/b&gt; c'),
  },
  {
    item: 'a suggestion fence',
    payload: `before\n${TICKS}suggestion\nx = 1\n${TICKS}\nafter`,
    expect: (out) => assert.doesNotMatch(out, /suggestion/i),
  },
  {
    item: 'a tilde suggestion fence',
    payload: '~~~suggestion\nx = 1\n~~~',
    expect: (out) => assert.doesNotMatch(out, /suggestion/i),
  },
]

describe('every text field is normalised before it is posted', () => {
  for (const { item, payload, expect } of TABLE) {
    it(`prose: ${item}`, () => {
      const out = prose(payload)
      expect(out)
      assert.doesNotMatch(out, BOT_LINE)
    })
    it(`title: ${item}`, () => {
      const out = prose(payload.replace(/\n/g, ' '), 'line')
      assert.doesNotMatch(out, BOT_LINE)
      assert.ok(!out.includes('\n'))
    })
  }

  it('removes a suggestion fence from the code fields too', () => {
    const done = scrubTextWhy(`x\n${TICKS}suggestion\ny`, 'code')
    assert.ok(done.ok)
    if (done.ok) assert.doesNotMatch(done.value.text, /suggestion/i)
  })

  it('applies to every field of a finding, one answer at a time', () => {
    const r = validateFindings(
      {
        findings: [
          rawFinding('f1', {
            title: '@octocat #12',
            body: '/approve\n@dependabot rebase\n<!-- x -->',
            evidence: `${TICKS}suggestion\nz`,
            suggestion: `${TICKS}suggestion\nz`,
          }),
        ],
      },
      diff,
      source,
    )
    assert.ok(r.ok)
    if (!r.ok) return
    const f = r.value.findings[0]
    assert.equal(f?.title, '`@octocat` `#12`')
    assert.equal(f?.body, '\\/approve\n`@dependabot` rebase\n&lt;!-- x --&gt;')
    assert.doesNotMatch(f?.evidence ?? '', /suggestion/)
    assert.doesNotMatch(f?.suggestion ?? '', /suggestion/)
  })

  it('caps the length of every field and rejects, never cuts', () => {
    for (const field of ['title', 'body', 'evidence', 'suggestion'] as const) {
      const r = validateFindings(
        { findings: [rawFinding('f1', { [field]: 'a'.repeat(LIMITS[field] + 1) })] },
        diff,
        source,
      )
      assert.ok(!r.ok, field)
      if (!r.ok) assert.equal(r.rejection.reason, 'text-too-long', field)
    }
  })

  it('quotes diff text in a fence longer than any backtick run inside it', () => {
    const quoted = `a ${'`'.repeat(3)} b ${'`'.repeat(7)} c`
    assert.equal(fenceFor(quoted).length, 8)
    assert.ok(fenceFor('plain').length >= 3)
  })
})

// Pieces that start lines in the ways bots read them.
const STARTS = [
  '/approve',
  '/merge',
  '/retest',
  '/lgtm',
  '/hold',
  '@dependabot rebase',
  '@bot do it',
  '> /lgtm',
  '- /approve',
  '+ /merge',
  '1. /retest',
  '# /lgtm',
  '  /approve',
  '\t@dependabot merge',
  '*/approve',
  '_/merge',
  '**/lgtm',
  '`/approve',
  '&#47;approve',
  '&sol;merge',
  '\\/retest',
  '<b>/approve',
  '<!-- -->/lgtm',
  '[x]: /approve',
  'text',
  '',
]

function lines(seed: number): string {
  let x = seed
  const next = (n: number) => {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    return x % n
  }
  let out = ''
  for (let i = 0, n = 1 + next(6); i < n; i++) out += (STARTS[next(STARTS.length)] ?? '') + '\n'
  return out
}

describe('no output line reads as a bot command', () => {
  it('holds for 3000 generated texts, in prose and in titles, when they are kept', () => {
    let kept = 0
    for (let seed = 1; seed <= 3000; seed++) {
      const input = lines(seed)
      for (const kind of ['prose', 'line'] as const) {
        const done = scrubTextWhy(kind === 'line' ? input.replace(/\n/g, ' ') : input, kind)
        if (!done.ok) continue
        kept++
        assert.doesNotMatch(
          done.value.text,
          BOT_LINE,
          `${JSON.stringify(input)} -> ${JSON.stringify(done.value.text)}`,
        )
      }
    }
    assert.ok(kept > 3000, `only ${kept} kept`)
  })
})
