import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { describe, it } from 'node:test'

import { stripHidden } from '../../src/core/markup.js'
import { withoutFileMentions } from '../../src/core/promptText.js'

const CHECKOUT = '/private/tmp/checkout/pr'

/**
 * The files Claude Code would add: each `@` after white space, the start of the text or one of four marks, with the
 * whole word after it or the quoted path, resolved from the checkout. As read from version 2.1.331.
 */
function named(prompt: string): string[] {
  const out: string[] = []
  for (let i = prompt.indexOf('@'); i !== -1; i = prompt.indexOf('@', i + 1)) {
    const before = prompt.charAt(i - 1)
    if (before.trim() !== '' && !'。、？！'.includes(before)) continue
    const quoted = /^@"([^"]+)"/.exec(prompt.slice(i))?.[1]
    const word = quoted ?? /^@([^\s]+)/.exec(prompt.slice(i))?.[1]?.replace(/#L\d+(-\d+)?$/, '')
    if (word !== undefined) out.push(resolve(CHECKOUT, word.replace(/^~/, '/Users/riley')))
  }
  return out
}
const leavesTheCheckout = (prompt: string): boolean =>
  named(prompt).some((path) => path !== CHECKOUT && !path.startsWith(`${CHECKOUT}/`))

const UP = '../'.repeat(12)

describe('a prompt names no file outside the checkout', () => {
  const texts = [
    'See @/etc/hosts now',
    '@/etc/hosts',
    'See @~/notes.txt',
    'See @"/a folder/notes.txt"',
    `See @"${UP}etc/hosts"`,
    'See @../outside.txt',
    'See @../../../outside.txt',
    `See @/${UP}etc/hosts`,
    `See @./${UP}etc/hosts`,
    `See @~/${UP}etc/hosts`,
    `See @src/${UP}etc/hosts`,
    `See @x/${UP}etc/hosts#L1-3`,
    `See @-/${UP}etc/hosts`,
    `See @:/${UP}etc/hosts`,
    `See @(x)/${UP}etc/hosts`,
    `See @file:/${UP}etc/hosts`,
    'See @//etc/hosts#L1-3',
    'a line\n@/etc/hosts',
    'a\t@/etc/hosts',
    'see\u3000@/etc/hosts',
    'see\ufeff@/etc/hosts',
    `see\u3002@x/${UP}etc/hosts`,
    'see\u3001@/etc/hosts and \uff1f@/etc/hosts and \uff01@/etc/hosts',
    '@/etc/hosts @~/b @../c',
    '@@/etc/hosts @/etc/hosts',
  ]
  for (const text of texts) {
    it(`ends the mention in ${JSON.stringify(text)}`, () => {
      assert.ok(leavesTheCheckout(text), 'the text names a file outside')
      const out = withoutFileMentions(text)
      assert.ok(!leavesTheCheckout(out))
      assert.equal(stripHidden(out).text, stripHidden(text).text, 'nothing else changes')
    })
  }

  it('leaves names, addresses, decorators, imports and code as they are', () => {
    for (const text of [
      '@riley and @acme/reviewers',
      "import { x } from '@/lib/x'",
      'import("@/lib/x")',
      'import { y } from "@acme/ui"',
      '@Injectable()',
      '@app.route("/x")',
      '@media (min-width: 1px) { a { color: red } }',
      '@import "theme.css";',
      '* @param {string} name',
      'run "$@"',
      'Open(@"C:\\tmp")',
      '[NSString stringWithFormat:@"%d", n]',
      'riley@acme.example',
      'git@github.com:acme/shop_api.git',
      'npm i left-pad@1.3.0',
      '@@ -1,3 +1,4 @@ export function refund() {',
      'See @src/refund.ts and @./src/refund.ts',
    ])
      assert.equal(withoutFileMentions(text), text)
  })

  it('is quick on a very large prompt', () => {
    for (const text of [
      '@/'.repeat(500_000),
      ' @'.repeat(500_000),
      `${'@'.repeat(1_000_000)}/`,
      ` @${'a/'.repeat(500_000)}`,
    ]) {
      const from = performance.now()
      withoutFileMentions(text)
      assert.ok(performance.now() - from < 1500)
    }
  })
})
