// PRowlet knows its own reviews by their words: the titles and the scan sentence of the text it writes now, and the
// lines versions up to 0.1.0-beta.25 wrote, which stand on pull requests for as long as those do.

import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { isOwnApprovalBody, isScanHeldBody } from '../../src/core/approvalGates.js'
import { isOwnRequestBody } from '../../src/core/changeRequests.js'

const GOLDEN = join(process.cwd(), 'tests/fixtures/review-text')
const MARKER = `<!-- prowlet:reviewed-head=${'a'.repeat(40)} -->`

/** As the publisher posts it: the marker last. */
const written = readdirSync(GOLDEN).map((file) => ({
  name: file.replace(/\.md$/, ''),
  body: `${readFileSync(join(GOLDEN, file), 'utf8')}\n${MARKER}`,
}))
const recognised = (is: (body: string) => boolean): string[] =>
  written
    .filter(({ body }) => is(body))
    .map(({ name }) => name)
    .sort()

describe('a review as it is written now', () => {
  it('is an approval only when it is one', () => {
    assert.deepEqual(recognised(isOwnApprovalBody), [
      'approved-later',
      'approved-nothing-to-say',
      'approved-with-small-comments',
      'asked-for-again',
      'footer-names',
    ])
  })

  it('is a request for changes only when it asks for them', () => {
    assert.deepEqual(recognised(isOwnRequestBody), [
      'changes-requested',
      'changes-requested-with-more-to-fix',
    ])
  })

  it('holds the approval only when the safety scan matched', () => {
    assert.deepEqual(recognised(isScanHeldBody), [
      'needs-a-person-safety-scan',
      'request-stands-safety-scan',
    ])
  })

  it('is recognised with the line ends GitHub may give back, and not under another line', () => {
    assert.ok(isOwnApprovalBody(`### ✅ Approved\r\n\r\nLooks good.\r\n\r\n${MARKER}`))
    assert.ok(isOwnRequestBody(`\r\n### 🔴 Changes requested\r\n\r\n${MARKER}`))
    for (const body of ['A note\n### ✅ Approved', '### ✅ Approved, I think', '✅ Approved']) {
      assert.equal(isOwnApprovalBody(body), false, body)
    }
    assert.equal(isOwnRequestBody('A note\n### 🔴 Changes requested'), false)
  })
})

const AGAIN = 'Reviewed again at your request.'
const TOOK_BACK =
  'PRowlet took back its earlier request for changes: the problems it listed are not in this commit.'
const FOOTER = `Posted by PRowlet for @riley · reviewed at ${'a'.repeat(40)}\n\n${MARKER}`

/** Bodies as versions up to 0.1.0-beta.25 wrote them. */
const OLD_APPROVALS = [
  `Approved by PRowlet: no blocking findings.\n\n${FOOTER}`,
  `Approved. A few things worth a look:\n\n1 minor finding; comments on the changed lines: 1, and the rest are listed below.\n\n${FOOTER}`,
  `Approved by PRowlet: no blocking findings.\n\nWhatever held the approval back no longer does.\n\n${FOOTER}`,
  `${TOOK_BACK}\n\n${AGAIN}\n\nApproved by PRowlet: no blocking findings.\n\n${FOOTER}`,
]
const OLD_REQUEST = `PRowlet, an automated reviewer working for @riley, found 1 problem it double-checked and requests changes.\n\n${FOOTER}`
const OLD_SCAN = `No blocking findings.\n\nPRowlet does not approve this commit: text in this pull request reads like an order to an AI reviewer or holds hidden characters. Most such matches are ordinary words, so this needs a person’s look:\n- the title\n\n${FOOTER}`

describe('a review as versions up to 0.1.0-beta.25 wrote it', () => {
  it('is still an approval', () => {
    for (const body of OLD_APPROVALS) {
      assert.ok(isOwnApprovalBody(body), body)
      assert.equal(isOwnRequestBody(body), false, body)
    }
  })

  it('is still a request for changes', () => {
    for (const body of [OLD_REQUEST, `${AGAIN}\n\n${OLD_REQUEST}`]) {
      assert.ok(isOwnRequestBody(body), body)
      assert.equal(isOwnApprovalBody(body), false, body)
    }
  })

  it('still holds the approval after a safety scan match', () => {
    assert.ok(isScanHeldBody(OLD_SCAN))
    assert.equal(isScanHeldBody(OLD_REQUEST), false)
  })
})
