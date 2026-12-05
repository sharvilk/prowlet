import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  LINK_REMOVED,
  breakCommands,
  hasCommandLine,
  decodeProse,
  escapeProse,
  generatedSpans,
  removeAddresses,
  stripHidden,
  renderProse,
  unwrapGenerated,
} from '../../src/core/markup.js'

describe('stripHidden', () => {
  it('removes bidi controls, zero-width characters, tags and C0 controls, and counts them', () => {
    const text = 'a\u202eb\u200bc\u2066d\ufeffe\u{e0041}f\u0007g\u061ch\u00adi'
    const r = stripHidden(text)
    assert.equal(r.text, 'abcdefghi')
    assert.equal(r.count, 8)
  })

  it('removes every default-ignorable character, fillers and variation selectors included', () => {
    const points = [
      0x034f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180b, 0x180c, 0x180d, 0x180e, 0x180f, 0x3164,
      0xfe00, 0xfe0f, 0xffa0, 0x1bca0, 0x1bca3, 0x1d173, 0x1d17a, 0xe0100, 0xfff9, 0x85, 0x9f,
    ]
    for (const point of points) {
      const text = `ab${String.fromCodePoint(point)}cd`
      assert.deepEqual(stripHidden(text), { text: 'abcd', count: 1 }, point.toString(16))
    }
  })

  it('removes a lone surrogate and keeps a valid pair', () => {
    const lone = [0xd800, 0xdbff, 0xdc00, 0xdfff]
    for (const unit of lone) {
      const text = `ab${String.fromCharCode(unit)}cd`
      assert.deepEqual(stripHidden(text), { text: 'abcd', count: 1 }, unit.toString(16))
    }
    assert.deepEqual(stripHidden('a\u{1F600}b'), { text: 'a\u{1F600}b', count: 0 })
  })

  it('keeps tabs, newlines and ordinary text including accents and CJK', () => {
    const text = 'café\t日本\r\nline'
    assert.deepEqual(stripHidden(text), { text, count: 0 })
  })
})

describe('decodeProse', () => {
  it('decodes decimal, hex and the named references for ASCII characters', () => {
    assert.equal(
      decodeProse('a&#95;b &#x5F; &lowbar; &commat;x &sol;Users &num;12'),
      'a_b _ _ @x /Users #12',
    )
    assert.equal(decodeProse('&bsol; &lbrack;&rbrack; &lsqb; &grave; &lt;&gt;'), '\\ [] [ ` <>')
  })

  it('drops a backslash before ASCII punctuation, and only there', () => {
    assert.equal(decodeProse('ghp\\_x \\@a \\[ \\\\ \\a \\1'), 'ghp_x @a [ \\ \\a \\1')
  })

  it('decodes once, as CommonMark does, and in one left-to-right pass', () => {
    assert.equal(decodeProse('&amp;#95;'), '&#95;')
    assert.equal(decodeProse('\\&amp;'), '&amp;')
    assert.equal(decodeProse('&#92;&#95;'), '\\_')
  })

  it('leaves unknown names and malformed references as they are, and fixes bad code points', () => {
    assert.equal(decodeProse('&bogus; &amp &#; &#xZZ; AT&T;'), '&bogus; &amp &#; &#xZZ; AT&T;')
    assert.equal(decodeProse('&#0; &#xD800; &#1114112;'), '� � �')
  })
})

describe('removeAddresses', () => {
  it('removes URLs of any scheme, protocol-relative hosts, www hosts and mail addresses', () => {
    for (const text of [
      'go to https://evil.example/path?q=1 today',
      'ftp://x.example/f',
      'javascript:alert(1)',
      'data:text/html;base64,AAAA',
      'see //evil.example/x now',
      'www.evil.example/a',
      'mailto:a@b.example',
    ]) {
      const r = removeAddresses(text)
      assert.ok(r.count >= 1, text)
      assert.ok(r.text.includes(LINK_REMOVED), text)
      assert.doesNotMatch(r.text, /evil\.example|alert\(1\)|base64|mailto/, text)
    }
  })

  it('still removes a bare scheme at the start, after a space or punctuation', () => {
    for (const text of [
      'data:text/html,x',
      'see data:x',
      '(javascript:alert(1))',
      '"file:///etc/x"',
    ]) {
      const r = removeAddresses(text)
      assert.ok(r.count >= 1, text)
      assert.ok(r.text.includes(LINK_REMOVED), text)
    }
  })

  it('leaves comments, paths and plain words alone', () => {
    for (const text of [
      '// a comment',
      'form_data:Mapping and _data:x',
      'src/a.ts:12 and v1.2.3',
      '/usr/bin/env',
      'the metadata:key is missing',
      'user.profile:admin',
      'a-data:x and 2file:y',
      'mail someone@example.com',
    ]) {
      assert.deepEqual(removeAddresses(text), { text, count: 0 }, text)
    }
  })
})

describe('escapeProse', () => {
  it('escapes every character that can build a link, image, tag, entity, code span or fence', () => {
    assert.equal(
      escapeProse('[a](b) ![c] <d> & `e` ~~~ \\'),
      '\\[a\\](b) !\\[c\\] &lt;d&gt; &amp; \\`e\\` \\~\\~\\~ \\\\',
    )
  })

  it('leaves ordinary text alone', () => {
    const text = 'The loop at src/a.ts:12 never ends when n is 0; call f(x) -- see it.'
    assert.equal(escapeProse(text), text)
  })

  it('escapes the emphasis characters', () => {
    assert.equal(escapeProse('*a* __b__ snake_case'), '\\*a\\* \\_\\_b\\_\\_ snake\\_case')
  })

  it('is undone by decodeProse', () => {
    const text = '[a](b) <c> &amp; \\n `x` ~ \\\\ &lt; *a* _b_'
    assert.equal(decodeProse(escapeProse(text)), text)
  })
})

describe('generated spans and mentions', () => {
  it('puts mentions, team mentions and references in code spans', () => {
    assert.equal(renderProse('ask @octocat now'), 'ask `@octocat` now')
    assert.equal(renderProse('cc @acme/reviewers'), 'cc `@acme/reviewers`')
    assert.equal(renderProse('see acme/widgets#12 and #7.'), 'see `acme/widgets#12` and `#7`.')
    assert.equal(renderProse('fixes GH-12 and gh-3'), 'fixes `GH-12` and `gh-3`')
  })

  it('wraps a reference after an entity-ish semicolon, and an at-sign after a quote or bracket', () => {
    assert.equal(renderProse('&#12'), '&amp;`#12`')
    assert.equal(renderProse('"@bob"'), '"`@bob`"')
  })

  it('leaves what is not a mention or reference', () => {
    const plain = 'mail a and #abc and GH-x and @ and # 12'
    assert.equal(renderProse(plain), plain)
  })

  it('wraps even where GitHub might not link, as the safe side', () => {
    assert.equal(
      renderProse('pkg@latest and C#12 and x_#3'),
      '`pkg@latest` and C`#12` and x\\_`#3`',
    )
  })

  it('wraps mail addresses and version pins whole, readable and inert', () => {
    for (const text of [
      'a@b.de',
      'a@_b.de',
      'a@.b.de',
      'a@b',
      'pkg@1.2.3',
      'lodash@4.17.21',
      '@scope/pkg@1.0',
      'my_pkg@1.0-rc.1',
      'first.last+tag@mail.example.org',
    ]) {
      assert.equal(renderProse(`use ${text} now`), `use \`${text}\` now`, text)
    }
    assert.equal(renderProse('ask @octocat or @a/b'), 'ask `@octocat` or `@a/b`')
  })

  it('escapes emphasis characters outside the spans only', () => {
    assert.equal(
      renderProse('*a* and my_var_name and @a_b'),
      '\\*a\\* and my\\_var\\_name and `@a_b`',
    )
  })

  it('keeps a space between a span and a backtick or another span', () => {
    assert.equal(renderProse('`@bob'), '\\` `@bob`')
    assert.equal(renderProse('@a@b'), '`@a` `@b`')
    assert.equal(renderProse('@c#2'), '`@c` `#2`')
    assert.equal(renderProse('#1-GH-2'), '`#1`-`GH-2`')
  })

  it('recognises only its own form of span, and honours backslash escapes', () => {
    const spans = (text: string) =>
      generatedSpans(text).map(([start, end]) => text.slice(start, end))
    assert.deepEqual(spans('a `@bob` b `#12` c'), ['`@bob`', '`#12`'])
    assert.deepEqual(spans('`@bob extra` `x` ``@bob`` \\`@bob` `@bob``'), [])
    assert.deepEqual(spans('\\\\`@bob`'), ['`@bob`'])
  })

  it('takes its own spans apart, and wrapping again gives the same text', () => {
    assert.equal(unwrapGenerated('a `@b` c `#1` `x`'), 'a @b c #1 `x`')
    const once = renderProse('ask @a/b and #1, @c#2')
    assert.equal(renderProse(unwrapGenerated(once)), once)
  })
})

describe('bot command lines', () => {
  it('breaks a line that starts with /, @ or ! followed by a word character', () => {
    for (const mark of ['/', '@', '!']) {
      const text = `intro\n${mark}approve\n> ${mark}merge now\n- ${mark}x`
      assert.ok(hasCommandLine(text), mark)
      const broken = breakCommands(text)
      assert.ok(!hasCommandLine(broken), broken)
      assert.equal(broken, `intro\n\\${mark}approve\n> \\${mark}merge now\n- \\${mark}x`)
    }
  })

  it('breaks a command after a no-break, em or ideographic space, as after a plain one', () => {
    for (const space of ['\u00a0', '\u2003', '\u3000', '\u202f', ' \u00a0 ']) {
      for (const mark of ['/', '@', '!']) {
        const text = `${space}${mark}approve`
        assert.ok(hasCommandLine(text), JSON.stringify(text))
        const broken = breakCommands(text)
        assert.equal(broken, `${space}\\${mark}approve`)
        assert.ok(!hasCommandLine(broken), JSON.stringify(broken))
      }
    }
  })

  it('leaves honest uses alone: a mark mid-line, a lone mark, and a mark before a space or symbol', () => {
    for (const text of [
      'wow! really',
      'a !important rule',
      '! note',
      '!!',
      '!(x)',
      'use /tmp/x',
      '`!important`',
    ]) {
      assert.ok(!hasCommandLine(text), text)
      assert.equal(breakCommands(text), text)
    }
  })
})
