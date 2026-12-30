// A name from the code, in an earlier finding's title or citation, reads in the posted review as it is written there: the title is
// stored escaped for Markdown, and a code span shows an escape's backslash.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scrubText } from '../../src/core/findings.js'
import type { Since } from '../../src/core/publisher.js'
import { writtenReview } from '../helpers/reviewBody.js'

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

/** What each title is shown as, one per line that names it: among what is fixed, and among what came back. */
const titles = (title: string): string[] => {
  const given = since(title)
  const raised = (given.dismissed ?? []).map((entry) => ({ ...entry, raised: 'severity' as const }))
  return writtenReview({ since: { ...given, dismissed: raised } })
    .split('\n')
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2).replace(/(, `src[^`]*`|, rated [a-z]+ now)$/, ''))
}

test('a name with an underscore, a star or brackets carries no backslash into a code span', () => {
  for (const name of ['amount_cents can be negative', 'a[0] * 2 overflows', 'x | y is ignored']) {
    assert.deepEqual(titles(name), [`\`${name}\``, `\`${name}\``])
  }
})

test('a name in backticks is shown without a backslash and cannot close the span', () => {
  assert.deepEqual(titles('`amount_cents` can be negative'), [
    "`'amount_cents' can be negative`",
    "`'amount_cents' can be negative`",
  ])
})

test('a mention, a reference and HTML in a title stay inside the code span', () => {
  for (const line of titles('ask @someone about #12 <b>now</b> <!-- x')) {
    assert.match(line, /^`[^`]*`$/)
    // a space parts the name from the word after it: an order to a bot looks just like this
    assert.ok(line.includes('ask @ someone about #12'), line)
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
  assert.ok(writtenReview({ since: given }).includes('\n- `gone`, `src/my_refund.ts:42`\n'))
})

test('calls only what the review found still there still there, not a question it could not settle', () => {
  const open = (statuses: ('still' | 'unsure')[], moreOpen = 0): string =>
    writtenReview({
      since: {
        ...since('gone'),
        fixed: [],
        open: statuses.map((status, i) => ({ title: `finding ${i}`, status })),
        moreOpen,
      },
    })
  assert.match(open(['still', 'unsure']), /One from last time is still there\./)
  assert.doesNotMatch(open(['unsure']), /still there/)
  assert.doesNotMatch(open(['still'], 3), /still there/)
})
