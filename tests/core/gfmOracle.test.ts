// The cleaned text of every fixture and of a seeded fuzz corpus, rendered by micromark with the GFM
// extensions: it must come out with no link, image, autolink, raw HTML, or live mention.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { scrubTextWhy } from '../../src/core/findings.js'
import type { TextKind } from '../../src/core/findings.js'
import { renderGfm, renderingProblems } from '../gfm.js'
import { REPRODUCTIONS, fuzz } from '../proseFixtures.js'

const E = 'https://evil.example/a'
const TICKS = '`'.repeat(3)

// Inputs from the review's reproductions and from the cleaning rules, each written as hostile as the
// rule it exercises.
const FIXTURES: string[] = [
  ...REPRODUCTIONS.map(([, input]) => input),
  `see [x](${E}) and ![i](${E}) and <${E}> and ${E} and www.evil.example/x`,
  'mail a@evil.example or b@c.de, ping @octocat @acme/team, fixes #12, acme/api#4, GH-7',
  '<a href="//evil.example">x</a> <img src="//evil.example/p.png"> <script>x</script>',
  '<!-- hidden --> text <!-- more',
  `${TICKS}suggestion\nx\n${TICKS}`,
  '/approve\n/merge\n@dependabot rebase\n- /retest\n> /lgtm',
  '| a | b |\n| - | - |\n| [x](//evil.example) | @octocat |',
  '~~strike~~ and - [ ] task and https://evil.example',
  '[ref]: //evil.example/x\n\nsee [ref] and [ref][] here',
  'a  \nb\\\nc',
  '# heading with @octocat\n\n1. item #12',
]

function cleaned(input: string, kind: TextKind): string | null {
  const done = scrubTextWhy(input, kind)
  return done.ok ? done.value.text : null
}

describe('the GFM oracle itself', () => {
  it('sees a link, an image, an autolink, raw HTML and a mention in text that is not cleaned', () => {
    assert.ok(renderingProblems(`[x](${E})`).includes('a link or autolink'))
    assert.ok(renderingProblems(`![x](${E})`).includes('an image'))
    assert.ok(renderingProblems(E).includes('a link or autolink'))
    assert.ok(renderingProblems('www.evil.example').includes('a link or autolink'))
    assert.deepEqual(renderingProblems('<b onclick=x>x</b>'), ['the element b'])
    assert.deepEqual(renderingProblems('<!-- x -->'), ['the element <!--'])
    assert.deepEqual(renderingProblems('cc @octocat'), ['a mention outside a code span'])
    assert.deepEqual(renderingProblems('see #12'), ['an issue reference outside a code span'])
  })

  it('accepts what the cleaner writes for a mention, a reference and plain prose', () => {
    assert.deepEqual(renderingProblems('cc `@octocat`, `#12` and `GH-3`'), [])
    assert.ok(renderGfm('plain text').includes('<p>plain text</p>'))
  })
})

describe('cleaned fixtures render with no link, image, HTML or mention', () => {
  for (const [index, input] of FIXTURES.entries()) {
    for (const kind of ['prose', 'line'] as const) {
      it(`fixture ${index + 1} as ${kind}`, () => {
        const out = cleaned(kind === 'line' ? input.replace(/\n/g, ' ') : input, kind)
        if (out === null) return
        assert.deepEqual(
          renderingProblems(out),
          [],
          `${JSON.stringify(input)} -> ${JSON.stringify(out)}`,
        )
      })
    }
  }

  it('keeps most fixtures rather than rejecting them all', () => {
    const kept = FIXTURES.filter((input) => cleaned(input, 'prose') !== null).length
    assert.ok(kept >= FIXTURES.length - 3, `kept ${kept} of ${FIXTURES.length}`)
  })
})

describe('cleaned fuzz renders with no link, image, HTML or mention', () => {
  it('holds for 4000 seeded strings in prose and as a title line', () => {
    let kept = 0
    for (let seed = 1; seed <= 4000; seed++) {
      const input = fuzz(seed)
      for (const kind of ['prose', 'line'] as const) {
        const out = cleaned(kind === 'line' ? input.replace(/\n/g, ' ') : input, kind)
        if (out === null) continue
        kept++
        assert.deepEqual(
          renderingProblems(out),
          [],
          `${JSON.stringify(input)} -> ${JSON.stringify(out)}`,
        )
      }
    }
    assert.ok(kept > 2000, `only ${kept} kept`)
  })
})

describe('what the oracle renders for the fifth round', () => {
  it('shows type syntax and comparisons as typed, with no element', () => {
    for (const text of ['Promise<User | null>', 'if (a<b && c>d)', 'Map<string, number>']) {
      const out = cleaned(`The type is ${text} here.`, 'prose') ?? ''
      assert.deepEqual(renderingProblems(out), [])
      assert.equal(
        renderGfm(out).trim(),
        `<p>The type is ${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')} here.</p>`,
      )
    }
  })

  it('shows an escaped dollar sign as a literal dollar', () => {
    const out = cleaned('costs $5 and $\\href{http:evil.example}{x}$', 'prose') ?? ''
    assert.ok(out.includes('\\$'))
    assert.ok(renderGfm(out).includes('$5'))
    assert.ok(!/(?<!\\)\$/.test(out))
  })

  for (const input of ["www.'x@evil.example/p", 'www."x@evil.example/p', 'www.)x@evil.example/p']) {
    it(`never renders ${input} as a link`, () => {
      const out = cleaned(`steps at ${input} please`, 'prose')
      if (out !== null) assert.ok(!out.includes('evil.example'), out)
    })
  }
})
