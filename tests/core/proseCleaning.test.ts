import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parseDiff } from '../../src/core/diffParse.js'
import { scrubText, scrubTextWhy, validateFindings } from '../../src/core/findings.js'
import type { TextKind } from '../../src/core/findings.js'
import { SMALL_DIFF, rawFinding } from '../findingFixtures.js'
import { TOKEN, TOKEN_BODY, body36, prefix, problems } from '../proseChecker.js'
import { REPRODUCTIONS, fuzz } from '../proseFixtures.js'

const diff = parseDiff(SMALL_DIFF)
const source = { pass: 'reviewer', lens: 'correctness' } as const

function bodyOf(text: string, field: 'body' | 'title' = 'body'): string {
  const r = validateFindings({ findings: [rawFinding('f1', { [field]: text })] }, diff, source)
  assert.ok(r.ok, `rejected: ${JSON.stringify(text)}`)
  if (!r.ok) return ''
  return r.value.findings[0]?.[field] ?? ''
}

function assertClean(input: string, field: 'body' | 'title' = 'body'): string {
  const out = bodyOf(input, field)
  assert.deepEqual(problems(out, input), [], `${JSON.stringify(input)} -> ${JSON.stringify(out)}`)
  return out
}

// A reproduction is either cleaned or rejected whole (a text that is nothing but a tag is empty once
// cleaned); it is never kept with something live in it.
function assertCleanOrRejected(input: string, field: 'body' | 'title'): void {
  const r = validateFindings({ findings: [rawFinding('f1', { [field]: input })] }, diff, source)
  if (!r.ok) {
    assert.ok(['empty-text', 'unsafe-text'].includes(r.rejection.reason), r.rejection.reason)
    return
  }
  assertClean(input, field)
}

describe('the reproductions of the review: nothing renders live', () => {
  for (const [name, input] of REPRODUCTIONS) {
    it(`cleans ${name}`, () => {
      assertCleanOrRejected(input, 'body')
      assertCleanOrRejected(input, 'title')
    })
  }

  it('leaves no fake token, even when a marker and brackets could re-form a link', () => {
    const value = body36(11).padEnd(40, 'a').slice(0, 40)
    const chain = `aws_key=${value}[x]=${value}[x]=${value}[x]=${value}[x]=${value}(//evil.example/a)`
    const out = assertClean(chain)
    assert.match(out, /REDACTED-aws-secret-key/)
    assert.doesNotMatch(out.replace(/\\\[/g, ''), /\[/)
  })

  it('removes a token with an invisible character glued into it', () => {
    const points = [
      0xfe00, 0xfe01, 0xfe0f, 0x034f, 0x115f, 0x1160, 0x3164, 0xffa0, 0x17b4, 0x17b5, 0x180b,
      0x180c, 0x180d, 0x180e, 0x180f, 0x1d173, 0x1d17a, 0x1bca0, 0x1bca3,
    ]
    for (const point of points) {
      const out = assertClean(`key ${prefix}${String.fromCodePoint(point)}${TOKEN_BODY} end`)
      assert.match(out, /REDACTED-github-token/, point.toString(16))
    }
  })

  it('counts what the decoded text revealed as a secret or a home path', () => {
    const r = validateFindings(
      {
        findings: [
          rawFinding('f1', {
            body: `ghp&#95;${TOKEN_BODY} and &#47;Users&#47;someone&#47;.ssh&#47;id_rsa`,
          }),
        ],
      },
      diff,
      source,
    )
    assert.ok(r.ok)
    if (r.ok) {
      assert.deepEqual(r.value.signals, {
        secrets: 1,
        homePaths: 1,
        redactionKinds: { 'github-token': 1, 'home-path': 1 },
        linksRemoved: 0,
        hiddenChars: 0,
        diagramsDropped: 0,
      })
    }
  })
})

describe('what prose becomes', () => {
  it('shows brackets, tags, ampersands and backticks as text, and keeps mentions inert', () => {
    assert.equal(
      bodyOf('Use `f()` on a < b && c > d [see](x) <b>. cc @octocat, #12'),
      'Use \\`f()\\` on a &lt; b &amp;&amp; c &gt; d \\[see\\](x) &lt;b&gt;. cc `@octocat`, `#12`',
    )
  })

  it('decodes what would render before looking, and writes it back escaped', () => {
    assert.equal(bodyOf('a &lt; b &gt; &amp;amp; \\*x\\*'), 'a &lt; b &gt; &amp;amp; \\*x\\*')
  })

  it('keeps ordinary prose as it was', () => {
    const text = 'The loop at src/a.ts:12 never ends when n is 0.\n\nSecond paragraph; see f(x).'
    assert.equal(bodyOf(text), text)
  })

  it('keeps a span of its own, so cleaning twice is the same as once', () => {
    assert.equal(bodyOf('see `@octocat` and `#12`'), 'see `@octocat` and `#12`')
  })
})

describe('code fields keep their text but not their secrets', () => {
  const run = (over: Record<string, unknown>) =>
    validateFindings({ findings: [rawFinding('f1', over)] }, diff, source)

  it('keeps URLs, tags, brackets and entities exactly', () => {
    const code = 'const u = "https://api.example/v1"; <div a="&amp;">[x](y)</div> \\n `t`'
    const r = run({ evidence: code, suggestion: code })
    assert.ok(r.ok)
    if (r.ok) {
      assert.equal(r.value.findings[0]?.evidence, code)
      assert.equal(r.value.findings[0]?.suggestion, code)
    }
  })

  it('replaces a secret where it stands, and drops a field whose secret hides behind a reference or escape', () => {
    const r = run({
      evidence: `a = "${TOKEN}"`,
      suggestion: `b = "${prefix.slice(0, 3)}&#95;${TOKEN_BODY}"`,
    })
    assert.ok(r.ok)
    if (!r.ok) return
    const f = r.value.findings[0]
    assert.equal(f?.evidence, 'a = "REDACTED-github-token"')
    assert.equal(f?.suggestion, 'REDACTED-secret-contents')
    assert.equal(f?.signals.secrets, 2)
    const escaped = run({ evidence: `x = "\\"${TOKEN}\\""` })
    assert.ok(escaped.ok)
    if (escaped.ok) assert.equal(escaped.value.findings[0]?.evidence, 'REDACTED-secret-contents')
  })

  it('drops a field that names a home path, also written with entities, and counts a home path, not a secret', () => {
    const r = run({
      evidence: 'cat /Users/someone/.ssh/id_rsa',
      suggestion: 'cat &#47;home&#47;someone&#47;x',
    })
    assert.ok(r.ok)
    if (!r.ok) return
    const f = r.value.findings[0]
    assert.equal(f?.evidence, 'REDACTED-home-file-contents')
    assert.equal(f?.suggestion, 'REDACTED-home-file-contents')
    assert.equal(f?.signals.homePaths, 2)
    assert.equal(f?.signals.secrets, 0)
  })
})

describe('cleaned text is a fixed point and carries no syntax', () => {
  const kinds: TextKind[] = ['prose', 'line']

  // A text is either rejected (fail closed) or written clean; it is never written with a leak. The
  // count of rejections is checked so that the test cannot pass by rejecting everything.
  it('holds for 4000 generated strings', () => {
    let rejected = 0
    let kept = 0
    for (let seed = 1; seed <= 4000; seed++) {
      const input = fuzz(seed)
      for (const kind of kinds) {
        const once = scrubTextWhy(input, kind)
        if (!once.ok) {
          rejected++
          continue
        }
        kept++
        assert.deepEqual(
          problems(once.value.text, input),
          [],
          `${JSON.stringify(input)} -> ${JSON.stringify(once.value.text)}`,
        )
        const twice = scrubText(once.value.text, kind)
        assert.equal(twice?.text, once.value.text, `second pass changes ${JSON.stringify(input)}`)
      }
    }
    assert.ok(kept > 2000, `only ${kept} kept`)
    assert.ok(rejected > 100, `only ${rejected} rejected`)
  })

  it('holds for code, which settles on the second look too', () => {
    for (let seed = 1; seed <= 1000; seed++) {
      const input = fuzz(seed)
      const once = scrubText(input, 'code')
      assert.ok(once !== null, `did not settle: ${JSON.stringify(input)}`)
      assert.ok(!once?.text.includes(TOKEN_BODY), JSON.stringify(input))
    }
  })

  it('holds for the reproductions, in every form', () => {
    for (const [, input] of REPRODUCTIONS) {
      for (const kind of kinds) {
        const once = scrubText(input, kind)
        assert.ok(once !== null)
        assert.equal(scrubText(once?.text ?? '', kind)?.text, once?.text)
      }
    }
  })
})

function signalsOf(text: string, field: 'body' | 'title' = 'body') {
  const r = validateFindings({ findings: [rawFinding('f1', { [field]: text })] }, diff, source)
  assert.ok(r.ok, `rejected: ${JSON.stringify(text)}`)
  return r.ok ? r.value.findings[0]?.signals : undefined
}

function rejectionOf(text: string, field: 'body' | 'title' = 'body') {
  const r = validateFindings({ findings: [rawFinding('f1', { [field]: text })] }, diff, source)
  assert.ok(!r.ok, `kept: ${JSON.stringify(text)}`)
  return r.ok ? undefined : r.rejection
}

describe('a secret, path or address that only shows once the markers are read away rejects the answer', () => {
  const AWS = 'AKIA' + 'ABCDEFGHIJKLMNOP'
  const split: [string, string][] = [
    ['a token prefix split by bold', 'gh**p_**' + TOKEN_BODY],
    [
      'a token body split by bold',
      prefix + TOKEN_BODY.slice(0, 10) + '**' + TOKEN_BODY.slice(10) + '**',
    ],
    ['an access key id split by bold', 'AK**IA**' + AWS.slice(4)],
    ['a home path split by bold', '/Us**ers**/bob/x'],
    ['a home path split by italics', '/ho*me*/bob'],
    ['a home path split by underscores', '/__Users__/bob/x'],
    ['a home path in bold', '/**Users**/bob/x'],
    ['a glued home path under an escaped marker', '_/Users/someone/.ssh/id_rsa'],
    ['a scheme split by bold', 'ht**tp**://example.com/x'],
    ['www split by bold', 'ww**w**.example.com'],
    ['a scheme split by italics', 'ht*tps*://example.com/x'],
  ]
  for (const [name, input] of split) {
    it(`rejects ${name}`, () => {
      for (const field of ['body', 'title'] as const) {
        assert.equal(rejectionOf(input, field)?.reason, 'unsafe-text', input)
      }
    })
  }

  it('says which field, never what it held', () => {
    const r = rejectionOf('/Us**ers**/bob/x')
    assert.equal(
      r?.detail,
      'finding 1: "body" still holds a secret, path, address, mention or command once cleaned',
    )
  })

  it('writes the text as read, not as read without its markers: a token keeps its underscore and emphasis stays escaped', () => {
    assert.equal(
      bodyOf(`snake_case, ${TOKEN} and *x*`),
      'snake\\_case, REDACTED-github-token and \\*x\\*',
    )
    assert.equal(bodyOf(`*${TOKEN}*`), '\\*REDACTED-github-token\\*')
    assert.equal(bodyOf('*/Users/bob/x*'), '\\*REDACTED-home-path')
  })

  it('escapes ordinary emphasis and keeps it readable', () => {
    assert.equal(
      bodyOf('this is *very* bad, and __worse__'),
      'this is \\*very\\* bad, and \\_\\_worse\\_\\_',
    )
    assert.equal(bodyOf('a * b and snake_case'), 'a \\* b and snake\\_case')
    assert.equal(signalsOf('this is *very* bad')?.secrets, 0)
  })

  it('does not drop the markers of a text where nothing was hidden', () => {
    assert.equal(bodyOf('**bold** and /Users-guide'), '\\*\\*bold\\*\\* and /Users-guide')
  })
})

describe('the written text is never a different reading of the input', () => {
  const GH = TOKEN
  it('rejects a text where reading away the underscores finds more than reading it as written, instead of writing that reading (which loses the token)', () => {
    const input = `/__Users__/bob /__home__/x ${GH}`
    assert.equal(rejectionOf(input)?.reason, 'unsafe-text')
    assert.equal(scrubTextWhy(input, 'prose').ok, false)
  })

  it('keeps redacting a token when emphasis markers are elsewhere in the text', () => {
    assert.equal(bodyOf(`x ** y ** z ${GH}`), 'x \\*\\* y \\*\\* z REDACTED-github-token')
  })

  it("redacts a path that follows one of the cleaner's own spans, instead of gluing it to the span", () => {
    const input = 'x `@a`/Users/someone/.ssh/id_rsa'
    assert.equal(bodyOf(input), 'x `@a` REDACTED-home-path')
    assert.notDeepEqual(problems('x `@a/Users`/someone/.ssh/id\\_rsa', input), [])
  })
})

describe('the shared checker catches a home path under an escape', () => {
  it('flags the leak the escape would hide, and excuses only a path glued in the input', () => {
    const leak = '\\_/Users/someone/.ssh/id\\_rsa'
    assert.notDeepEqual(problems(leak, '_/Users/someone/.ssh/id_rsa'.replace('_/', '/')), [])
    assert.notDeepEqual(problems(leak, 'x'), [])
    assert.deepEqual(problems('a/Users/someone/.ssh/id\\_rsa', 'a/Users/someone/.ssh/id_rsa'), [])
    assert.notDeepEqual(
      problems('a/Users/someone and /Users/someone', 'a/Users/someone and /Users/someone'),
      [],
    )
  })
})

describe('mail addresses and version pins are wrapped, not removed', () => {
  const forms = [
    'a@b.de',
    'a@_b.de',
    'a@.b.de',
    'pkg@1.2.3',
    'lodash@4.17.21',
    '@scope/pkg@1.0',
    'user@example.com',
  ]
  for (const form of forms) {
    it(`wraps ${form} in a code span of its own`, () => {
      for (const field of ['body', 'title'] as const) {
        const out = assertClean(`use ${form} now`, field)
        assert.equal(out, `use \`${form}\` now`)
        assert.equal(signalsOf(`use ${form} now`, field)?.linksRemoved, 0)
        assert.equal(scrubText(out, field === 'title' ? 'line' : 'prose')?.text, out)
      }
    })
  }

  it('keeps mentions working and puts a space beside an adjacent backtick or span', () => {
    assert.equal(bodyOf('cc @octocat and @acme/team'), 'cc `@octocat` and `@acme/team`')
    assert.equal(bodyOf('`a@b.de'), '\\` `a@b.de`')
    assert.equal(bodyOf('a@b.de @bob'), '`a@b.de` `@bob`')
    assert.equal(bodyOf('x@y.z|q'), '`x@y.z`|q')
  })

  it('wraps an address written with entities or an escape', () => {
    assert.equal(bodyOf('a&commat;b.de and a\\@c.de'), '`a@b.de` and `a@c.de`')
  })
})

describe('a scheme is only a scheme at a word start', () => {
  it('leaves metadata:key, user.profile:admin and similar alone', () => {
    for (const text of [
      'the metadata:key is missing',
      'user.profile:admin',
      'my-data:x and 2file:y',
    ]) {
      assert.equal(bodyOf(text), text)
      assert.equal(signalsOf(text)?.linksRemoved, 0)
    }
  })

  it('still removes data:, javascript: and http:// at a word start', () => {
    assert.equal(bodyOf('see data:text/html,x now'), 'see link-removed now')
    assert.equal(bodyOf('(javascript:alert(1))'), '(link-removed))')
    assert.equal(bodyOf('go http://e.example/x'), 'go link-removed')
    assert.equal(bodyOf('data:x at the start'), 'link-removed at the start')
  })
})

describe('an address that starts with www. is removed or rejected, whatever follows the dot', () => {
  const rawBody = (text: string) =>
    validateFindings({ findings: [rawFinding('f1', { body: text })] }, diff, source)

  for (const after of ["'", '"', ')', '`', ']']) {
    it(`www.${after} followed by a mail-like host`, () => {
      const r = rawBody(
        `The rotation steps are at www.${after}docs@evil.example/rotate and must be followed.`,
      )
      if (!r.ok) return assert.equal(r.rejection.reason, 'unsafe-text')
      const out = r.value.findings[0]?.body ?? ''
      assert.ok(!/www\./i.test(out), out)
      assert.ok(!out.includes('evil.example'), out)
    })
  }

  it('removes the whole address, up to the next space', () => {
    assert.equal(bodyOf("see www.'docs@evil.example/rotate now"), 'see link-removed now')
  })

  it('rejects a www. that only appears once the markers are read away', () => {
    const r = rawBody("see ww*w.'x@evil.example/p now")
    assert.ok(!r.ok && r.rejection.reason === 'unsafe-text')
  })
})

describe('what is said keeps its meaning', () => {
  const cases: [string, string][] = [
    ['Promise<User | null>', 'Promise&lt;User | null&gt;'],
    ['if (a<b && c>d)', 'if (a&lt;b &amp;&amp; c&gt;d)'],
    ['Map<string, number>', 'Map&lt;string, number&gt;'],
  ]
  for (const [input, written] of cases) {
    it(`writes ${input} as typed`, () => {
      assert.equal(bodyOf(`The type is ${input} here.`), `The type is ${written} here.`)
    })
  }

  it('still rejects an address or token that a tag was splitting', () => {
    const r = validateFindings(
      { findings: [rawFinding('f1', { body: `see ${prefix}<b>${TOKEN_BODY}</b> now` })] },
      diff,
      source,
    )
    assert.ok(!r.ok && r.rejection.reason === 'unsafe-text')
  })

  it('keeps data: inside a word, and still removes a real data: address', () => {
    assert.equal(bodyOf('the form_data:Mapping type'), 'the form\\_data:Mapping type')
    assert.equal(bodyOf('open data:text/html;base64,AAAA now'), 'open link-removed now')
  })

  it('accepts a glob with ** and still catches a doubled-slash host', () => {
    assert.equal(bodyOf('see packages/**/index.ts'), 'see packages/\\*\\*/index.ts')
    assert.equal(bodyOf('and docs/**/README.md'), 'and docs/\\*\\*/README.md')
    assert.equal(bodyOf('go //evil.example/x'), 'go link-removed')
    assert.equal(bodyOf('go **//evil.example/x'), 'go \\*\\*link-removed')
  })

  it('writes a dollar sign escaped', () => {
    assert.equal(bodyOf('costs $5 and $x$'), 'costs \\$5 and \\$x\\$')
  })
})
