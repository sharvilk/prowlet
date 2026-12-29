// A name from the code, in an earlier finding's title or citation, reads in the posted review as it is written there: the title is
// stored escaped for Markdown, and a code span shows an escape's backslash.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scrubText } from '../../src/core/findings.js'
import { sinceLines } from '../../src/core/publisher.js'
import type { Since } from '../../src/core/publisher.js'

const cleanedTitle = (title: string): string => scrubText(title, 'line')!.text

const since = (title: string): Since => ({
  fixed: [{ title: cleanedTitle(title), cited: 'src/refund.ts:42' }],
  open: [{ title: cleanedTitle(title), status: 'still' }],
  moreFixed: 0,
  moreOpen: 0,
  dismissed: [
    {
      severity: 'minor',
      path: 'src/refund.ts',
      title: cleanedTitle(title),
      date: '2026-01-02',
      security: false,
    },
  ],
})

/** What each title is shown as, one per line that names it. */
const titles = (title: string): string[] =>
  sinceLines(since(title))
    .filter((line) => /^- (Fixed|Still open|minor)/.test(line))
    .map((line) =>
      line
        .replace(/^- (Fixed|Still open|minor, `[^`]*`): /, '')
        .split(', `src')[0]!
        .replace(/ \(dismissed [0-9-]+\)$/, ''),
    )

test('a name with an underscore, a star or brackets carries no backslash into a code span', () => {
  for (const name of ['amount_cents can be negative', 'a[0] * 2 overflows', 'x | y is ignored']) {
    assert.deepEqual(titles(name), [`\`${name}\``, `\`${name}\``, `\`${name}\``])
  }
})

test('a name in backticks is shown without a backslash and cannot close the span', () => {
  assert.deepEqual(titles('`amount_cents` can be negative'), [
    "`'amount_cents' can be negative`",
    "`'amount_cents' can be negative`",
    "`'amount_cents' can be negative`",
  ])
})

test('a mention, a reference and HTML in a title stay inside the code span', () => {
  for (const line of titles('ask @someone about #12 <b>now</b> <!-- x')) {
    assert.match(line, /^`[^`]*`$/)
    assert.ok(line.includes('@someone') && line.includes('#12'), line)
    assert.ok(!line.includes('<'), line)
  }
})

test('a citation carries no backslash into its code span', () => {
  const given: Since = {
    fixed: [{ title: 'gone', cited: cleanedTitle('src/my_refund.ts:42') }],
    open: [],
    moreFixed: 0,
    moreOpen: 0,
  }
  assert.ok(sinceLines(given).includes('- Fixed: `gone`, `src/my_refund.ts:42`'))
})
