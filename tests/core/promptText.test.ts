import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { describe, it } from 'node:test'

import { stripHidden } from '../../src/core/markup.js'
import { withoutFileMentions } from '../../src/core/promptText.js'

const JOINER = String.fromCodePoint(0x2060)

describe('a prompt names no file', () => {
  const broken = [
    'See @/etc/hosts now',
    '@/etc/hosts',
    'See @~/notes.txt',
    'See @~riley/notes.txt',
    'See @"/a folder/notes.txt"',
    'See @../outside.txt',
    'See @./../outside.txt',
    'See @//etc/hosts#L1-3',
    'See (@/etc/hosts)',
    '+@/etc/hosts',
    'a line\n@/etc/hosts',
    'a\t@/etc/hosts',
    'see\u3000@/etc/hosts',
    'see\u3002@/etc/hosts',
    'See @\\\\host\\share',
    '@@/etc/hosts',
  ]
  for (const text of broken) {
    it(`ends the mention in ${JSON.stringify(text)}`, () => {
      const out = withoutFileMentions(text)
      assert.match(out, new RegExp(`@${JOINER}`))
      assert.doesNotMatch(out, /@["'~/\\.]/)
      assert.equal(stripHidden(out).text, text, 'nothing else changes')
    })
  }

  it('leaves names, addresses, decorators and imports as they are', () => {
    for (const text of [
      '@riley and @acme/reviewers',
      "import { x } from '@/lib/x'",
      'import("@/lib/x")',
      'import { y } from "@acme/ui"',
      '@Injectable()',
      '* @param {string} name',
      'riley@acme.example',
      'git@github.com:acme/shop_api.git',
      'npm i left-pad@1.3.0',
      'a@/b',
    ])
      assert.equal(withoutFileMentions(text), text)
  })

  it('is quick on a very large prompt', () => {
    for (const text of ['@/'.repeat(500_000), ' @'.repeat(500_000), `${'@'.repeat(1_000_000)}/`]) {
      const from = performance.now()
      withoutFileMentions(text)
      assert.ok(performance.now() - from < 1500)
    }
  })
})
