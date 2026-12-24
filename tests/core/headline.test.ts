import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { REQUEST_NOTICES } from '../../src/core/changeRequests.js'
import { resolveConfig, describeSettings } from '../../src/core/config.js'
import { eventOf, reminderNotification } from '../../src/core/notifications.js'
import type { StoredNotification } from '../../src/core/notifications.js'
import {
  heldHeadline,
  inlineHeadline,
  notificationText,
  HEADLINE_STYLES,
} from '../../src/core/notifyEvent.js'
import type { NotifyEvent, NotifyKind } from '../../src/core/notifyEvent.js'
import { itemOf } from '../../src/core/views.js'
import { webhookPayload } from '../../src/core/webhookPayload.js'

const REASON = 'The pull request comes from a fork, so it needs your own review.'
const DRAFT_HELD = 'Draft ready, your own review needed'
const HELD = 'Needs you'
const ACCOUNT = '[github]\naccount = "octo-owner"\n'

const event: NotifyEvent = {
  kind: 'needs_you',
  repo: 'acme/api',
  number: 7,
  title: 'Fix it',
  summary: REASON,
  counts: { major: 1 },
  draft: true,
}

const row = (over: Partial<StoredNotification> = {}): StoredNotification => ({
  id: 1,
  kind: 'needs_you',
  jobId: 1,
  repo: 'acme/api',
  number: 7,
  headSha: 'a'.repeat(40),
  title: 'Fix it',
  summary: REASON,
  counts: { major: 1 },
  reviewId: '99',
  condition: null,
  episode: null,
  dry: false,
  createdAt: 0,
  notifiedAt: 0,
  attempts: 0,
  retryAt: null,
  lastTouchedAt: null,
  reminded: false,
  reminderOf: null,
  touchRetryAt: null,
  ...over,
})

describe('the headline of a pull request left for the owner', () => {
  it('says a draft is ready only where one exists', () => {
    const item = { kind: 'needs_you' as const, summary: REASON, pull: true }
    assert.equal(heldHeadline('reason_first', { ...item, draft: true }), DRAFT_HELD)
    assert.equal(heldHeadline('reason_first', { ...item, draft: false }), HELD)
    assert.equal(heldHeadline('needs_you', { ...item, draft: true }), null)
    assert.equal(heldHeadline('reason_only', { ...item, draft: true }), REASON.replace(/\.$/, ''))
    // with no reason there is nothing to lead with
    assert.equal(heldHeadline('reason_only', { ...item, summary: null, draft: false }), HELD)
  })

  it('keeps the kind’s own words for every other kind and for a notice about PRowlet', () => {
    const kinds: NotifyKind[] = [
      'draft_ready',
      'no_findings',
      'posted',
      'approved',
      'failed',
      'reminder',
    ]
    for (const style of HEADLINE_STYLES) {
      for (const kind of kinds) {
        assert.equal(heldHeadline(style, { kind, summary: REASON, pull: true, draft: true }), null)
      }
      assert.equal(
        heldHeadline(style, { kind: 'needs_you', summary: REASON, pull: false, draft: false }),
        null,
      )
      const notice = { ...event, repo: 'prowlet', number: -1, draft: undefined }
      assert.equal(notificationText(notice, style).title, 'PRowlet: Needs you')
    }
  })

  it('a desktop notification says the reason, then the title, then the counts', () => {
    assert.deepEqual(notificationText(event), {
      title: `PRowlet: ${DRAFT_HELD}`,
      subtitle: 'acme/api#7',
      body: `${REASON} · \u201cFix it\u201d · 1 major`,
    })
    assert.equal(notificationText({ ...event, draft: undefined }).title, `PRowlet: ${HELD}`)
  })

  it('the reason and the counts survive whole when the title is long: the title gives way', () => {
    const summary = `Not approved because: ${'a long clause; '.repeat(8)}done.`
    const text = notificationText({ ...event, summary, title: 'x'.repeat(150) })
    assert.ok(text.body.startsWith(`${summary} · \u201cx`), text.body)
    assert.ok(text.body.endsWith('\u201d · 1 major'), text.body)
    assert.ok(text.body.length <= 200)
    // no room for a title worth reading: it is left out
    const longer = 'r'.repeat(180)
    assert.equal(
      notificationText({ ...event, summary: longer, title: 'x'.repeat(150) }).body,
      `${longer} · 1 major`,
    )
  })

  it('without a draft it asks for no review, since the reason may say there is nothing to review', () => {
    for (const summary of [
      'You reviewed the pull request yourself after PRowlet held its approval back, so PRowlet did not approve it.',
      REQUEST_NOTICES.adopted,
    ]) {
      const text = notificationText({ ...event, summary, counts: undefined, draft: undefined })
      assert.equal(text.title, 'PRowlet: Needs you')
      assert.ok(text.body.startsWith(summary.slice(0, 190)), text.body)
    }
  })

  it('a reason with no room beside it for the counts is said without them, cut once', () => {
    const { body } = notificationText({ ...event, summary: 'word '.repeat(60) })
    assert.ok(body.length <= 200 && /[^\u2026]\u2026$/.test(body), body)
    const fits = 'r'.repeat(190)
    assert.equal(notificationText({ ...event, summary: fits }).body, `${fits} · 1 major`)
    assert.equal(notificationText({ ...event, summary: `${fits}r`, title: '' }).body, `${fits}r`)
  })

  it('reason_only: the reason is the headline, and is said again only when the headline cut it', () => {
    const short = 'The author is new here.'
    assert.deepEqual(notificationText({ ...event, summary: short }, 'reason_only'), {
      title: 'PRowlet: The author is new here',
      subtitle: 'acme/api#7',
      body: '\u201cFix it\u201d · 1 major',
    })
    const cut = notificationText(event, 'reason_only')
    assert.equal(cut.title.length, 60)
    assert.ok(cut.body.startsWith(`${REASON} · `), cut.body)
  })

  it('needs_you is today’s text, byte for byte', () => {
    assert.deepEqual(notificationText(event, 'needs_you'), {
      title: 'PRowlet: Needs you',
      subtitle: 'acme/api#7',
      body: `\u201cFix it\u201d · 1 major · ${REASON}`,
    })
    assert.equal(
      webhookPayload(event, 'needs_you').text,
      `PRowlet: Needs you: acme/api#7 · 1 major · ${REASON}\n\u201cFix it\u201d`,
    )
    assert.equal(
      reminderNotification(row(), 5, 'needs_you').summary,
      'Needs you, untouched for 4 hours',
    )
    assert.equal('headline' in itemOf(row(), 5, [], null, undefined, 'needs_you'), false)
  })

  it('the webhook changes its words and none of its machine fields', () => {
    assert.equal(
      webhookPayload(event).text,
      `PRowlet: ${DRAFT_HELD}: acme/api#7 · ${REASON}\n\u201cFix it\u201d · 1 major`,
    )
    assert.equal(
      webhookPayload({ ...event, summary: 'The author is new here.' }, 'reason_only').text,
      'PRowlet: The author is new here: acme/api#7\n\u201cFix it\u201d · 1 major',
    )
    for (const style of HEADLINE_STYLES) {
      assert.deepEqual(webhookPayload(event, style).event, webhookPayload(event, 'needs_you').event)
    }
  })

  it('a stored row carries its draft to the notifier', () => {
    assert.equal(eventOf(row()).draft, true)
    assert.equal('draft' in eventOf(row({ reviewId: null })), false)
    assert.equal('draft' in eventOf(row({ kind: 'draft_ready' })), false)
  })

  it('the reminder names the item by its headline, and always says the four hours', () => {
    const summary = (over: Partial<StoredNotification>, style?: 'reason_only'): string | null =>
      reminderNotification(row(over), 5, style).summary
    assert.equal(summary({}), `${DRAFT_HELD}, untouched for 4 hours`)
    assert.equal(summary({ reviewId: null }), `${HELD}, untouched for 4 hours`)
    assert.equal(summary({ kind: 'draft_ready' }), 'Draft ready, untouched for 4 hours')
    const long = summary({ summary: 'r'.repeat(300) }, 'reason_only') as string
    assert.ok(long.endsWith('\u2026, untouched for 4 hours'), long)
    assert.equal(long.length, 140)
  })

  it('an inbox item carries its headline, and a list shows it in the middle of a line', () => {
    const item = itemOf(row(), 5)
    assert.equal(item.headline, DRAFT_HELD)
    assert.equal(itemOf(row({ reviewId: null }), 5).headline, HELD)
    assert.equal('headline' in itemOf(row({ kind: 'draft_ready' }), 5), false)
    assert.deepEqual(inlineHeadline(item), {
      words: 'draft ready, your own review needed',
      isReason: false,
    })
    const only = itemOf(row(), 5, [], null, undefined, 'reason_only')
    assert.deepEqual(inlineHeadline(only), { words: REASON.replace(/\.$/, ''), isReason: true })
    assert.deepEqual(inlineHeadline(itemOf(row(), 5, [], null, undefined, 'needs_you')), {
      words: 'needs you',
      isReason: false,
    })
  })

  it('[notify] headline is read, refused when unknown, and shown only when changed', () => {
    const load = (text: string): ReturnType<typeof resolveConfig> =>
      resolveConfig(`${ACCOUNT}${text}`, 'UTC')
    for (const style of HEADLINE_STYLES) {
      const read = load(`[notify]\nheadline = "${style}"\n`)
      assert.ok(read.ok)
      assert.equal(read.config.notify.headline, style)
      assert.deepEqual(
        describeSettings(read.config).filter((line) => line.startsWith('notify.')),
        style === 'reason_first' ? [] : [`notify.headline = "${style}"`],
      )
    }
    for (const bad of ['"loud"', 'true']) {
      const read = load(`[notify]\nheadline = ${bad}\n`)
      assert.ok(!read.ok)
      assert.equal(read.issues[0]?.key, 'notify.headline')
      assert.equal(read.issues[0]?.message, 'must be "reason_first", "needs_you" or "reason_only"')
    }
  })
})
