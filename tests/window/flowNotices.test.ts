// The flows' wait for a notice must not take the notice a step before left on the screen for the one it is waiting for.
// Run here against a small stand-in for the page, so no browser is needed.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { WATCH_NOTICE, freshNotice, noticeWaiter } from './flows/notices.js'

const OLD =
  'The finding is dismissed and your reason is kept as note m-1 for acme/api. Every later review of it is told the note.'
const NEW =
  'The finding is dismissed and your reason is kept as note m-2 for acme/api. A note can never set a security finding aside.'

type Notice = { hidden: boolean; innerText: string }
type Page = { window: { __notice?: { doc: number; seq: number } }; notice: Notice }

const holds = (page: Page, expression: string): boolean =>
  new Function('window', 'document', `return ${expression}`)(page.window, {
    getElementById: () => page.notice,
  }) as boolean

describe('waiting for a fresh notice', () => {
  const part = 'your reason is kept as note'

  it('is not satisfied by the notice the step before left on the screen', () => {
    const page: Page = {
      window: { __notice: { doc: 7, seq: 3 } },
      notice: { hidden: false, innerText: OLD },
    }
    assert.equal(holds(page, freshNotice(part, { doc: 7, seq: 3 })), false)
  })

  it('is satisfied once the notice has changed, and the new text is what shows', () => {
    const page: Page = {
      window: { __notice: { doc: 7, seq: 3 } },
      notice: { hidden: false, innerText: OLD },
    }
    const wait = freshNotice(part, { doc: 7, seq: 3 })
    page.window.__notice = { doc: 7, seq: 5 }
    page.notice.innerText = NEW
    assert.equal(holds(page, wait), true)
    assert.ok(page.notice.innerText.endsWith('A note can never set a security finding aside.'))
  })

  it('needs the text as well as the change', () => {
    const page: Page = {
      window: { __notice: { doc: 7, seq: 4 } },
      notice: { hidden: true, innerText: '' },
    }
    assert.equal(holds(page, freshNotice(part, { doc: 7, seq: 3 })), false)
    page.notice = { hidden: false, innerText: 'Paused.' }
    assert.equal(holds(page, freshNotice(part, { doc: 7, seq: 3 })), false)
  })

  it('is never satisfied when the counter is not installed, whatever was seen', () => {
    const page: Page = { window: {}, notice: { hidden: false, innerText: OLD } }
    assert.equal(holds(page, freshNotice(part, { doc: 7, seq: 3 })), false)
    assert.equal(holds(page, freshNotice(part, null)), false)
  })

  it('takes a matching notice in a new document, and when nothing was seen yet', () => {
    const page: Page = {
      window: { __notice: { doc: 8, seq: 0 } },
      notice: { hidden: false, innerText: OLD },
    }
    assert.equal(holds(page, freshNotice(part, { doc: 7, seq: 3 })), true)
    assert.equal(holds(page, freshNotice(part, null)), true)
  })

  it('takes what each wait read, so a second wait for the same phrase needs a change of its own', async () => {
    const page: Page = {
      window: { __notice: { doc: 7, seq: 1 } },
      notice: { hidden: false, innerText: OLD },
    }
    // waitFor stands in for the real poll: true now, or it times out
    const standIn = {
      waitFor: async (expression: string, what: string): Promise<void> => {
        if (!holds(page, expression)) throw new Error(`timed out waiting for ${what}`)
      },
      eval: async <T>(expression: string): Promise<T> =>
        new Function('window', 'document', `return ${expression}`)(page.window, {
          getElementById: () => page.notice,
        }) as T,
    }
    const wait = noticeWaiter<typeof standIn>()
    assert.equal(await wait(standIn, part), OLD)
    await assert.rejects(wait(standIn, part), /timed out waiting for the notice/)
    page.window.__notice = { doc: 7, seq: 2 }
    page.notice.innerText = NEW
    assert.equal(await wait(standIn, part), NEW)
    await assert.rejects(wait(standIn, part), /timed out/)
    // another page has its own record, so its first wait takes the notice it finds (a new document is the freshNotice test's)
    const other = { ...standIn }
    assert.equal(await wait(other, part), NEW)
  })

  it('counts every change the notice goes through, under a token for the document', () => {
    const observed: { callback: () => void }[] = []
    class FakeObserver {
      constructor(callback: () => void) {
        observed.push({ callback })
      }
      observe(): void {}
    }
    const win: Page['window'] = {}
    new Function('window', 'document', 'MutationObserver', WATCH_NOTICE)(
      win,
      { readyState: 'complete', getElementById: () => ({}) },
      FakeObserver,
    )
    assert.equal(win.__notice?.seq, 0)
    observed[0]?.callback()
    observed[0]?.callback()
    assert.equal(win.__notice?.seq, 2)
  })
})
