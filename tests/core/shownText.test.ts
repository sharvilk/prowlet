// Names a finding sets in backticks are posted as code; nothing else in its words becomes Markdown.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { scrubText } from '../../src/core/findings.js'
import { lineComment, titleInComment } from '../../src/core/reviewText.js'
import { posted, withCode, withoutCode } from '../../src/core/shownText.js'
import { renderGfm } from '../gfm.js'
import { lcg } from '../memoryRig.js'

const clean = (text: string): string => {
  const done = scrubText(text, 'line')
  assert.ok(done, text)
  return done.text
}
const said = (text: string): string => posted(clean(text))

describe('a name in backticks in a finding’s words', () => {
  it('is posted as code, as it is written', () => {
    assert.equal(said('`amount_cents` can be negative'), '`amount_cents` can be negative')
    assert.equal(said('it calls `pay(refund.id)` twice'), 'it calls `pay(refund.id)` twice')
    assert.equal(said('returns `Promise<User | null>`'), 'returns `Promise<User | null>`')
    assert.equal(said('`a` and `b_c`'), '`a` and `b_c`')
  })

  it('stays plain where a span would not be safe or would not end where it should', () => {
    for (const text of [
      'one ` alone',
      '`` two together ``',
      '` spaces at the ends `',
      'a formula $`x`$ in code',
      'a price `x`$ after it',
      `\`${'x'.repeat(121)}\``,
      'no `<!-- comment -->` here',
    ]) {
      const cleaned = clean(text)
      assert.equal(withCode(cleaned), cleaned, text)
    }
  })

  it('never opens a link, a mention, a reference or HTML, and says the same words', () => {
    const rng = lcg(77)
    const bits = [
      '`',
      '`',
      '`',
      '\\',
      '$',
      '*',
      '_',
      '[x](https://evil.example)',
      '@riley',
      'acme/shop#12',
      '#7',
      '<b>',
      '<img src=x>',
      '&#96;',
      '&lt;',
      'a@b.co',
      'pay_all()',
      ' ',
      ' ',
      'word',
      'https://evil.example',
      '|',
      '~~',
    ]
    let spans = 0
    for (let run = 0; run < 4000; run++) {
      const text = Array.from(
        { length: 1 + Math.floor(rng.next() * 9) },
        () => bits[Math.floor(rng.next() * bits.length)]!,
      ).join('')
      const cleaned = scrubText(text, 'line')?.text
      if (cleaned === undefined || cleaned === '') continue
      const out = posted(cleaned)
      spans += out === cleaned ? 0 : 1
      const html = renderGfm(out)
      assert.doesNotMatch(
        html,
        /<(?!\/?(?:p|code)>)/,
        `${JSON.stringify(text)} -> ${out} -> ${html}`,
      )
      const words = (one: string): string =>
        one
          .replace(/<\/?(?:p|code)>/g, '')
          .replace(/`/g, '')
          .replace(/\s+/g, ' ')
          .trim()
      assert.equal(words(html), words(renderGfm(cleaned)), JSON.stringify(text))
      assert.equal(withoutCode(withCode(cleaned)), cleaned, JSON.stringify(text))
    }
    assert.ok(spans > 150, String(spans))
  })

  it('is read back out of a comment as the finding holds it', () => {
    for (const text of ['`amount_cents` can be negative', '`a` calls `b(c)`', 'nothing in code']) {
      const title = clean(text)
      const input = {
        ownerLogin: 'riley',
        repo: 'acme/shop',
        head: 'a'.repeat(40),
        read: { nothingToOpen: [] },
      }
      const comment = lineComment(
        { title, path: 'a.ts', line: 1, endLine: null, text: null, fix: null, onLine: true },
        'wait',
        input as never,
        ['a.ts'],
      )
      assert.equal(titleInComment(comment), title)
    }
  })
})
