import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { answerTail, cleanTail } from '../../src/core/limitSignals.js'
import { notificationText } from '../../src/core/notifyEvent.js'
import type { NotifyEvent } from '../../src/core/notifyEvent.js'
import { createRetentionSweeper } from '../../src/core/retentionSweeper.js'
import { webhookPayload } from '../../src/core/webhookPayload.js'
import { fixedClock } from '../fakes.js'

// shapes of another computer, so nothing needs to be handed in
const LEAK =
  'at /Users/morgan/work/x.ts in /var/folders/j_/abc123/T/y on Morgans-MacBook-Pro -Users-morgan-work'
const clean = (text: string): void => assert.doesNotMatch(text, /morgan|abc123|MacBook/i, text)

const event: NotifyEvent = {
  kind: 'failed',
  repo: 'acme/shop_api',
  number: 1,
  title: LEAK,
  url: 'https://github.com/acme/shop_api/pull/1',
  summary: LEAK,
}

describe('nothing of a computer leaves by the other exits', () => {
  it('webhook and notification', () => {
    clean(JSON.stringify(webhookPayload(event)))
    clean(JSON.stringify(notificationText(event)))
  })

  it('the kept tail of a failure', () => {
    clean(cleanTail(LEAK, 4000))
    clean(JSON.stringify(answerTail(LEAK)))
  })

  it('a colour code in the kept output of a failure is no cover for a name', () => {
    const esc = String.fromCharCode(27)
    clean(cleanTail(`${esc}[31mMorgans-MacBook-Pro${esc}[0m`, 4000))
  })

  it('the line of a retention sweep that failed', () => {
    const said: string[] = []
    createRetentionSweeper({
      store: {
        sweepRetention: () => {
          throw new Error(`cannot open ${LEAK}`)
        },
      },
      clock: fixedClock(0),
      keepReviewDays: () => 30,
      say: (line) => said.push(line),
      watch: { latest: () => ({ skewMs: 0, readAt: 0 }), record: () => undefined },
    }).run()
    assert.equal(said.length, 1)
    clean(said.join(''))
  })
})
