// The Ask tab's flows, run after the others: they add questions to the seeded store and change nothing else.

import assert from 'node:assert/strict'

import { COMMENT_URL, QUICK_ANSWER, storedTurn } from './asks.js'
import type { Page } from './page.js'
import { headOf } from './seed.js'
import type { Server } from './server.js'

type Step = (name: string, body: () => Promise<void>) => Promise<void>
type Register = (
  name: string,
  run: (ctx: { page: Page; server: Server }, step: Step) => Promise<void>,
  expectNetworkErrors?: boolean,
) => void

const INPUT = '#ask-input'
/**
 * Only the transcript scrolls: the screen around it has nothing below what is in view, hidden words for a screen reader
 * included.
 */
const STILL = "((m) => m.scrollHeight <= m.clientHeight)(document.querySelector('main'))"
/**
 * The Ask tab, which is one screenful: the title, the tabs, the input and Send in view, and only the transcript
 * scrolling, with room left to read in it.
 */
export const ASK_PROBLEMS = `(() => {
  const out = []
  for (const s of ['#title', '#tab-ask', '#ask-input', '[data-ask="send"]']) {
    const r = document.querySelector(s).getBoundingClientRect()
    if (r.top < 0 || r.bottom > document.getElementById('screen').getBoundingClientRect().bottom + 1 || r.right > innerWidth) out.push('out of view: ' + s)
  }
  const screen = document.getElementById('screen')
  if (screen.scrollHeight > screen.clientHeight) out.push('the screen around the transcript scrolls by ' + (screen.scrollHeight - screen.clientHeight))
  const log = document.querySelector('.ask-log')
  if (log.clientHeight < 100) out.push('the transcript has ' + log.clientHeight + ' px')
  return out
})()`

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

const logText = (page: Page): Promise<string> => page.text('.ask-log')
const value = (page: Page): Promise<string> =>
  page.eval<string>(`document.querySelector('${INPUT}').value`)
const focused = (page: Page): Promise<string> =>
  page.eval<string>('document.activeElement?.id ?? ""')

/** A page signed in again: the flow that runs before these ends the session on purpose. */
async function signIn(page: Page, server: Server): Promise<void> {
  await page.goto('about:blank')
  await page.goto(`${server.url}/#c=${await server.mintCode()}`)
  await page.waitFor("document.getElementById('statusbar')?.innerText.length > 5", 'the page')
}

/** Opens a pull request and its Ask tab. */
async function openAsk(page: Page, number: number): Promise<void> {
  await page.eval(`location.hash = '#/pull/acme/api/${number}'`)
  await page.waitFor(
    `document.querySelector('.crumb')?.innerText.includes('#${number}')`,
    'the pull request',
  )
  await page.click('#tab-ask')
  await page.waitFor(
    `document.querySelector('.ask') !== null && !document.querySelector('.ask').innerText.includes('Reading the conversation')`,
    'the conversation',
  )
}

/**
 * Puts faults between the page and the service until the next load: `fault` names what the next requests of the Ask tab
 * meet, and `asks` counts its reads.
 */
const FAULTS = `(() => {
  const real = window.fetch.bind(window)
  window.fault = {}
  window.asks = 0
  window.fetch = async (path, init) => {
    const url = String(path)
    if (!url.startsWith('/api/ask/')) return real(path, init)
    const posted = init?.method === 'POST'
    const cancel = posted && url.endsWith('/cancel')
    if (!posted) {
      window.asks++
      if (window.fault.read === 'fail') throw new TypeError('no answer')
      return real(path, init)
    }
    const how = cancel ? window.fault.cancel : window.fault.send
    if (how === 'lost') { await real(path, init); throw new TypeError('the reply was lost') }
    if (how === 'unsent') throw new TypeError('never left')
    if (how === 'slow') await new Promise((done) => setTimeout(done, 1500))
    if (how === 'ended') return new Response('{}', { status: 404 })
    if (how === 'hang') return new Promise((_, fail) => init.signal?.addEventListener('abort', () => fail(init.signal.reason)))
    return real(path, init)
  }
})()`
const fault = (page: Page, what: Record<string, string>): Promise<unknown> =>
  page.eval(`window.fault = ${JSON.stringify(what)}`)

const status = (page: Page): Promise<string> => page.text('.ask-status')
const waitStatus = (page: Page, words: string, ms = 8000): Promise<void> =>
  page.waitFor(
    `document.querySelector('.ask-status')?.innerText.includes(${JSON.stringify(words)})`,
    words,
    ms,
  )
const waitNoCancel = (page: Page): Promise<void> =>
  page.waitFor('document.querySelector(\'[data-key="ask-cancel"]\') === null', 'no Cancel', 12_000)
const clear = async (page: Page): Promise<void> => {
  await page.eval(`document.querySelector('${INPUT}').select()`)
  await page.press('Backspace')
}

/** Draws the whole screen again, as the minute or a change of the service's state does, and proves it happened. */
async function redraw(page: Page, server: Server, stopped: boolean): Promise<void> {
  await page.eval("document.getElementById('title').setAttribute('data-stale', '')")
  server.stopService(stopped)
  await page.waitFor(
    "document.querySelector('#title:not([data-stale])') !== null",
    'the screen to be drawn again',
    15_000,
  )
}

async function send(page: Page, question: string): Promise<void> {
  await page.click(INPUT)
  await page.type(question)
  await page.press('Enter')
}

const waitLog = (page: Page, words: string, ms = 12_000): Promise<void> =>
  page.waitFor(
    `document.querySelector('.ask-log')?.innerText.includes(${JSON.stringify(words)})`,
    words,
    ms,
  )

export function askFlows(flow: Register): void {
  flow('ask: answer and sources', async ({ page, server }, step) => {
    await signIn(page, server)
    await page.viewport(1280)
    await step(
      'an empty tab offers three starters that fill the input and send nothing',
      async () => {
        await openAsk(page, 101)
        assert.equal(await page.count('.ask-starters button'), 3)
        await page.click(INPUT)
        await page.type('my own words')
        await page.clickText('.ask-starters button', 'riskiest')
        assert.equal(await value(page), 'my own words\nWhat is the riskiest change?')
        await clear(page)
        await page.clickText('.ask-starters button', 'riskiest')
        assert.equal(await value(page), 'What is the riskiest change?')
        assert.equal(await focused(page), 'ask-input')
        assert.equal(await page.count('.ask-turn'), 0)
      },
    )
    await step('a typed question stays over a tab switch, another screen and Back', async () => {
      await page.click('#tab-detail')
      await page.click('#tab-ask')
      assert.equal(await value(page), 'What is the riskiest change?')
      await page.eval("location.hash = '#/usage'")
      await sleep(400)
      await page.eval('history.back()')
      await page.waitFor("document.querySelector('#tab-ask') !== null", 'the pull request again')
      await page.click('#tab-ask')
      assert.equal(await value(page), 'What is the riskiest change?')
    })
    await step('Enter that only ends an input method composition sends nothing', async () => {
      await page.eval(
        `document.querySelector('${INPUT}').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))`,
      )
      await sleep(600)
      assert.equal(await page.count('.ask-turn'), 0)
      assert.equal(await value(page), 'What is the riskiest change?')
    })
    await step('Shift+Enter makes a line; Enter sends once and focus stays', async () => {
      await page.click(INPUT)
      await page.press('Enter', { shift: true })
      assert.ok((await value(page)).includes('\n'))
      await page.press('Enter')
      await page.press('Enter')
      assert.equal(await focused(page), 'ask-input')
      await waitLog(page, 'Start with src/queue/retry.ts')
      assert.equal(await page.count('.ask-turn'), 1)
      assert.equal(await value(page), '')
      assert.equal(await focused(page), 'ask-input')
    })
    await step('the answer has its sources, cost and time', async () => {
      const log = await logText(page)
      assert.ok(log.includes(QUICK_ANSWER.split('\n')[0] as string))
      assert.match(log, /\$0\.10 · \d+ s/)
      assert.ok(log.includes('Finding F1 in src/queue/retry.ts'), log)
      const links = await page.eval<string[]>(
        "[...document.querySelectorAll('.ask-log a')].map((a) => a.href)",
      )
      assert.deepEqual(links, [
        `https://github.com/acme/api/blob/${headOf(101)}/src/queue/retry.ts#L41`,
        COMMENT_URL,
      ])
      assert.match(await page.text('.ask-status'), /last answer cost \$0\.10/)
      assert.match(await page.text('#live'), /PRowlet answered:/)
      assert.equal(await page.eval(STILL), true, 'the screen around the transcript scrolls')
    })
    await step('a finding source goes to its card on the Detail tab', async () => {
      await page.clickText('.ask-sources button', 'Finding F1')
      await page.waitFor(
        "document.activeElement?.classList.contains('finding')",
        'the finding card to take focus',
      )
      assert.ok((await page.text(':focus')).includes('The retry loop never stops'))
      await page.click('#tab-ask')
    })
    await step('while a question is pending the next one can be typed, not sent', async () => {
      await send(page, 'Tell me slowly why this needs me')
      await waitLog(page, 'Claude is reading')
      assert.equal(await page.count('[data-key="ask-cancel"]'), 1)
      await page.click(INPUT)
      await page.type('next one')
      await page.press('Enter')
      assert.equal(await value(page), 'next one')
      await waitNoCancel(page)
      assert.equal(await page.count('.ask-turn'), 2)
      assert.equal(await value(page), 'next one')
      assert.equal(await focused(page), 'ask-input')
      await clear(page)
    })
    await step(
      'a second tab of the same browser shows the question and cannot add one',
      async () => {
        await send(page, 'Two tabs, wait forever')
        await waitLog(page, 'Claude is reading')
        const other = await page.newTab()
        try {
          await other.goto(`${server.url}/#/pull/acme/api/101`)
          await openAsk(other, 101)
          await waitLog(other, 'Two tabs, wait forever')
          await other.click(INPUT)
          await other.type('from the other tab')
          assert.equal(
            await other.eval(
              `document.querySelector('[data-ask="send"]').getAttribute('aria-disabled')`,
            ),
            'true',
          )
          await openAsk(other, 102)
          await send(other, 'About another one')
          await waitStatus(other, 'already being answered')
          await other.click(INPUT)
          await other.type('!')
          assert.doesNotMatch(await status(other), /already being answered/)
        } finally {
          await other.close()
        }
        await page.click('[data-key="ask-cancel"]')
        await waitNoCancel(page)
      },
    )
  })

  flow('ask: cancel, fail, reload', async ({ page, server }, step) => {
    await signIn(page, server)
    await page.viewport(1280)
    await step('a pending question is cancelled from the window', async () => {
      await openAsk(page, 102)
      await send(page, 'Now wait forever')
      await waitLog(page, 'Claude is reading')
      await page.click('[data-key="ask-cancel"]')
      await waitLog(page, 'Cancelled.')
      assert.equal(await focused(page), 'ask-input')
      const turns = server.store.listTurns('acme/api', 102, null, 12).turns
      assert.equal(turns[0]?.state, 'cancelled')
    })
    await step('a failed one says why, and Ask again puts the question back', async () => {
      await send(page, 'Please break this')
      await waitLog(page, 'Claude did not answer')
      await page.clickText('.ask-turn:last-child button', 'Ask again')
      assert.equal(await value(page), 'Please break this')
      assert.equal(await focused(page), 'ask-input')
      await page.eval(`document.querySelector('${INPUT}').select()`)
      await page.press('Backspace')
    })
    await step('a reload picks the pending question up again', async () => {
      await send(page, 'Again, wait forever')
      await waitLog(page, 'Claude is reading')
      await page.send('Page.reload')
      await sleep(500)
      await page.waitFor("document.querySelector('#tab-ask') !== null", 'the page again')
      await openAsk(page, 102)
      await waitLog(page, 'Claude is reading')
      assert.equal(await page.count('[data-key="ask-cancel"]'), 1)
      await page.click('[data-key="ask-cancel"]')
      await page.waitFor(
        'document.querySelector(\'[data-key="ask-cancel"]\') === null',
        'the question to end',
      )
    })
    await step('a pull request with no review has no input and offers one', async () => {
      // its review failed, so there is none; a backlog row would have been queued by the backlog flow
      await openAsk(page, 126)
      assert.equal(await page.count(INPUT), 0)
      assert.ok((await page.text('.ask')).includes('A review must exist before you can ask'))
      assert.equal(await page.count('.ask [data-action="review-again"]'), 1)
    })
    await step(
      'a pull request with newer commits says which one the answers are about',
      async () => {
        await openAsk(page, 116)
        assert.ok(
          (await page.text('.ask')).includes(`answers are about commit ${headOf(116).slice(0, 7)}`),
        )
      },
    )
  })

  // the refused question and the failed reads are logged by the browser, on purpose
  flow(
    'ask: refused and unreadable',
    async ({ page, server }, step) => {
      await signIn(page, server)
      await page.viewport(1280)
      await step('a second question from one window is refused and stays typed', async () => {
        await openAsk(page, 102)
        await send(page, 'Once more, wait forever')
        await waitLog(page, 'Claude is reading')
        await openAsk(page, 104)
        await send(page, 'And this one?')
        await page.waitFor(
          "document.querySelector('.ask-status').innerText.includes('already being answered')",
          'the refusal',
        )
        assert.equal(await value(page), 'And this one?')
        assert.equal(await page.count('.ask-turn'), 0)
      })
      await step(
        'at 420 by 600 the refusal fits: nothing sideways, the cost line whole',
        async () => {
          await page.viewport(420, 600)
          assert.deepEqual(await page.eval<string[]>(ASK_PROBLEMS), [])
          assert.equal(
            await page.eval(
              "(() => { const cost = document.querySelector('.ask-cost').getBoundingClientRect(); return cost.bottom <= document.getElementById('screen').getBoundingClientRect().bottom && cost.right <= innerWidth && [document.documentElement, document.getElementById('screen'), document.querySelector('.ask')].every((e) => e.scrollWidth <= e.clientWidth) })()",
            ),
            true,
          )
          await page.shot('ask-refusal-420')
          await page.viewport(1280)
        },
      )
      await step('after a failed read the tab recovers by itself', async () => {
        await openAsk(page, 102)
        await waitLog(page, 'Claude is reading')
        server.failWith(500)
        await page.waitFor('document.querySelector(\'[data-key="ask-retry"]\') !== null', 'Retry')
        server.failWith(null)
        await page.waitFor(
          'document.querySelector(\'[data-key="ask-retry"]\') === null',
          'no Retry',
          15_000,
        )
      })
      await step('a read that fails stops the poll with Retry, which picks it up', async () => {
        await openAsk(page, 102)
        await waitLog(page, 'Claude is reading')
        server.failWith(500)
        await page.waitFor('document.querySelector(\'[data-key="ask-retry"]\') !== null', 'Retry')
        assert.ok((await page.text('.ask-status')).includes('Could not read the conversation'))
        server.failWith(null)
        await page.click('[data-key="ask-retry"]')
        await page.waitFor(
          'document.querySelector(\'[data-key="ask-retry"]\') === null',
          'no Retry',
        )
        await page.click('[data-key="ask-cancel"]')
        await page.waitFor(
          'document.querySelector(\'[data-key="ask-cancel"]\') === null',
          'the end',
        )
      })
    },
    true,
  )

  flow(
    'ask: out of reach',
    async ({ page, server }, step) => {
      await signIn(page, server)
      await page.viewport(1280)
      await step('nothing is said to be under way while PRowlet cannot be reached', async () => {
        await openAsk(page, 102)
        await send(page, 'Out of reach, wait forever')
        await waitLog(page, 'Claude is reading')
        await page.click(INPUT)
        await page.type('typed while offline')
        await server.stopListening()
        await page.waitFor("!document.getElementById('banner').hidden", 'the banner', 20_000)
        await waitLog(page, 'when last read')
        assert.ok((await page.text('#banner')).includes('Could not reach PRowlet'))
        assert.doesNotMatch(await logText(page), /reading · /)
        assert.equal(await page.count('[data-key="ask-cancel"]'), 0)
        assert.equal(await value(page), 'typed while offline')
      })
      for (const width of [420, 700, 899, 900, 1280, 1920]) {
        await step(`${width} with the banner: the title, tabs and input stay in view`, async () => {
          await page.viewport(width, 600)
          assert.deepEqual(await page.eval<string[]>(ASK_PROBLEMS), [])
        })
      }
      await step(
        'the typed question survives another address and the service returning',
        async () => {
          await page.viewport(1280)
          await page.eval("location.hash = '#/usage'")
          await sleep(400)
          await server.startListening()
          await page.click('#refresh')
          await page.waitFor("document.getElementById('banner').hidden", 'the banner to clear')
          await openAsk(page, 102)
          assert.equal(await value(page), 'typed while offline')
          await waitLog(page, 'Claude is reading ·')
          await page.click('[data-key="ask-cancel"]')
          await page.waitFor(
            'document.querySelector(\'[data-key="ask-cancel"]\') === null',
            'the end',
          )
        },
      )
    },
    true,
  )

  flow('ask: hostile, earlier, widths', async ({ page, server }, step) => {
    await signIn(page, server)
    const now = Date.now()
    const hostile =
      '<img src=x onerror="window.pwned=1"><script>window.pwned=2</script> [go](javascript:window.pwned=3) https://evil.example/x'
    storedTurn(server.store, 105, {
      question: hostile,
      answer: hostile,
      sources: [
        { kind: 'finding', id: 'F1', title: hostile, file: hostile, numbered: true },
        { kind: 'comment', id: 'c-1', url: 'javascript:window.pwned=4' },
        { kind: 'review', url: 'https://evil.example/' },
      ],
      askedAt: now - 60_000,
    })
    for (let i = 0; i < 15; i++)
      storedTurn(server.store, 104, {
        question: `Question number ${i + 1}: what does the log line print?`,
        answer: `Answer number ${i + 1}. It prints the whole object, including fields nobody should read in a log.`,
        askedAt: now - (15 - i) * 8 * 3_600_000,
      })
    await page.viewport(1280)
    await step('a hostile answer is only text', async () => {
      await openAsk(page, 105)
      assert.ok((await logText(page)).includes('<img src=x'))
      assert.equal(await page.count('.ask img, .ask script, .ask a'), 0)
      assert.equal(await page.eval('window.pwned === undefined'), true)
    })
    await step('earlier questions load above and the reader stays in place', async () => {
      await openAsk(page, 104)
      assert.equal(await page.count('.ask-turn'), 12)
      const atBottom = `(() => { const l = document.querySelector('.ask-log'); return l.scrollHeight - l.scrollTop - l.clientHeight < 24 })()`
      assert.equal(await page.eval(atBottom), true)
      await page.eval("document.querySelector('.ask-log').scrollTop = 0")
      await page.click('[data-key="ask-earlier"]')
      await page.waitFor("document.querySelectorAll('.ask-turn').length === 15", 'fifteen')
      assert.equal(await page.count('[data-key="ask-earlier"]'), 0)
      assert.equal(await page.eval(STILL), true, 'the screen around the transcript scrolls')
      assert.equal(await page.eval(atBottom), false)
      assert.ok((await page.count('.ask-day')) >= 2)
    })
    for (const [width, height] of [
      [420, 600],
      [800, 600],
      [1280, 600],
      [1920, 900],
    ] as const) {
      await step(`at ${width} by ${height} the title, tabs and input are in view`, async () => {
        await page.viewport(width, height)
        await openAsk(page, 104)
        const seen = await page.eval<Record<string, boolean>>(
          `Object.fromEntries(['#title', '#tab-ask', '${INPUT}', '[data-ask="send"]'].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [s, r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth] }))`,
        )
        assert.deepEqual(Object.values(seen), [true, true, true, true], JSON.stringify(seen))
        assert.equal(
          await page.eval(
            "(() => { const l = document.querySelector('.ask-log'); return l.scrollHeight > l.clientHeight && l.clientHeight >= 100 && document.documentElement.scrollWidth <= innerWidth })()",
          ),
          true,
        )
      })
    }
  })

  // the faults are thrown inside the page; the daily limit's 429 is logged by the browser, on purpose
  flow(
    'ask: no answer, cancelling, limits',
    async ({ page, server }, step) => {
      await signIn(page, server)
      await page.viewport(1280)
      await openAsk(page, 102)
      await page.eval(FAULTS)
      await step(
        'a send whose reply is lost is found taken: the box clears, nothing refused',
        async () => {
          await fault(page, { send: 'lost' })
          await send(page, 'Was this taken?')
          await waitLog(page, 'Was this taken?')
          await page.waitFor(`document.querySelector('${INPUT}').value === ''`, 'an empty box')
          assert.doesNotMatch(await status(page), /did not answer|Try again/)
          await waitNoCancel(page)
        },
      )
      await step('one that never left is said not sent, once, and the text stays', async () => {
        await fault(page, { send: 'unsent' })
        await page.eval(
          `window.added = 0; new MutationObserver((all) => { for (const m of all) window.added += m.addedNodes.length }).observe(document.querySelector('.ask-problems'), { childList: true, subtree: true })`,
        )
        await send(page, 'Did this leave?')
        await waitStatus(page, 'was not sent')
        assert.equal(await value(page), 'Did this leave?')
        await sleep(1200)
        assert.equal(await page.eval('window.added'), 1, 'one new line in the live region')
        await page.type('!')
        assert.doesNotMatch(await status(page), /was not sent/)
        await clear(page)
      })
      await step(
        'with the read failing too it may have been taken, until a read settles it',
        async () => {
          await fault(page, { send: 'lost', read: 'fail' })
          await send(page, 'Perhaps taken?')
          await waitStatus(page, 'may have been taken')
          assert.equal(await value(page), 'Perhaps taken?')
          await fault(page, {})
          await page.click('#refresh')
          await page.waitFor(
            `document.querySelector('${INPUT}').value === ''`,
            'an empty box',
            15_000,
          )
          assert.doesNotMatch(await status(page), /may have been taken/)
          await waitNoCancel(page)
        },
      )
      await step('a send that hangs ends after the usual limit, with Send on again', async () => {
        await fault(page, { send: 'hang' })
        await send(page, 'Anyone there?')
        await waitStatus(page, 'was not sent', 14_000)
        assert.equal(
          await page.eval(
            `document.querySelector('[data-ask="send"]').getAttribute('aria-disabled')`,
          ),
          'false',
        )
        await clear(page)
      })
      await step(
        'Cancel says at once that it was taken; a hung one ends in a sentence',
        async () => {
          await fault(page, {})
          await send(page, 'Cancel me, wait forever')
          await waitLog(page, 'Claude is reading')
          await fault(page, { cancel: 'hang' })
          await page.click('[data-key="ask-cancel"]')
          assert.match(await page.text('[data-key="ask-cancel"]'), /^Cancelling\.\.\./)
          await waitStatus(page, 'could not cancel', 14_000)
          assert.match(await page.text('[data-key="ask-cancel"]'), /^Cancel(?!ling)/)
          await fault(page, { cancel: 'ended' })
          await page.click('[data-key="ask-cancel"]')
          await waitStatus(page, 'nothing to cancel')
          await fault(page, {})
          await page.click('[data-key="ask-cancel"]')
          await waitNoCancel(page)
        },
      )
      await step(
        'a cancel of an ended question says so, and the sentence goes by itself',
        async () => {
          await send(page, 'Once more, wait forever')
          await waitLog(page, 'Claude is reading')
          await fault(page, { cancel: 'ended' })
          await page.click('[data-key="ask-cancel"]')
          await waitStatus(page, 'nothing to cancel')
          await fault(page, {})
          server.store.requestTurnCancel('acme/api', 102, Date.now())
          await page.waitFor(
            "!document.querySelector('.ask-status').innerText.includes('nothing to cancel')",
            'the sentence to go',
            25_000,
          )
        },
      )
      await step('too long is said once, as it crosses the limit', async () => {
        await page.eval(
          `window.said = 0; new MutationObserver(() => window.said++).observe(document.getElementById('live'), { childList: true })`,
        )
        await page.click(INPUT)
        await page.type('a'.repeat(4001))
        await page.type('b')
        assert.match(await page.text('#live'), /1 characters over the limit/)
        assert.equal(await page.eval('window.said'), 1)
        await clear(page)
      })
      await step('the daily limit is said in the tab', async () => {
        server.askLimit(1)
        try {
          await send(page, 'One more today?')
          await waitStatus(page, 'daily question limit is reached')
          assert.equal(await value(page), 'One more today?')
          await clear(page)
        } finally {
          server.askLimit(null)
        }
      })
      await step('a usage limit says when it lifts, in the window form', async () => {
        storedTurn(server.store, 105, {
          question: 'Was the limit reached?',
          state: 'failed',
          failure: 'usage_limit',
          notes: [{ kind: 'limit_lifts', at: Date.now() + 1000 }],
          askedAt: Date.now() - 60_000,
        })
        await openAsk(page, 105)
        assert.match(await logText(page), /try again after .*\d{1,2}:\d{2} [AP]M\./)
      })
    },
    true,
  )

  flow('ask: redraws, scrolling, a hidden window', async ({ page, server }, step) => {
    await signIn(page, server)
    await page.viewport(1280, 600)
    for (let i = 0; i < 15; i++)
      storedTurn(server.store, 101, {
        question: `Older ${i + 1}: what does this line do?`,
        answer: `It writes entry ${i + 1} to the log, with every field of the object it was given.`,
        askedAt: Date.now() - (30 - i) * 60_000,
      })
    await step(
      'Show earlier by keyboard puts focus on the first question just loaded',
      async () => {
        await openAsk(page, 101)
        await page.eval('document.querySelector(\'[data-key="ask-earlier"]\').focus()')
        const before = await page.count('.ask-turn')
        await page.press('Enter')
        await page.waitFor(`document.querySelectorAll('.ask-turn').length > ${before}`, 'more')
        assert.equal(
          await page.eval(
            "(() => { const t = document.activeElement; const log = document.querySelector('.ask-log').getBoundingClientRect(); const r = t.getBoundingClientRect(); return t === document.querySelector('.ask-turn') && r.bottom > log.top && r.top < log.bottom })()",
          ),
          true,
        )
      },
    )
    await step(
      'a reader at the top stays there while an answer is awaited and arrives',
      async () => {
        await send(page, 'Slowly, while I read the top')
        await waitLog(page, 'Claude is reading')
        await page.eval("document.querySelector('.ask-log').scrollTop = 0")
        await waitNoCancel(page)
        assert.equal(await page.eval("document.querySelector('.ask-log').scrollTop"), 0)
      },
    )
    await step('a redraw keeps the input, its selection and a composition', async () => {
      await send(page, 'Redraw me, wait forever')
      await waitLog(page, 'Claude is reading')
      await page.click(INPUT)
      await page.type('half typed words')
      await page.eval(
        `window.box = document.querySelector('${INPUT}'); window.box.setSelectionRange(5, 10)`,
      )
      await redraw(page, server, true)
      assert.equal(
        await page.eval(
          `window.box === document.querySelector('${INPUT}') && document.activeElement === window.box && window.box.selectionStart === 5 && window.box.selectionEnd === 10`,
        ),
        true,
        'the same field, focused, with its selection',
      )
      await page.eval(
        `window.ends = 0; window.box.addEventListener('compositionend', () => window.ends++); window.box.setSelectionRange(16, 16)`,
      )
      await page.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 })
      await redraw(page, server, false)
      assert.equal(await page.eval('window.ends'), 0, 'the composition was committed')
      await page.type('ni')
      assert.equal(await value(page), 'half typed wordsni')
    })
    await step('a redraw keeps a selection in an answer and the finished questions', async () => {
      await page.eval(
        "window.answer = document.querySelector('.ask-a'); const range = document.createRange(); range.selectNodeContents(window.answer); getSelection().removeAllRanges(); getSelection().addRange(range)",
      )
      const chosen = await page.eval<string>('getSelection().toString()')
      assert.ok(chosen.length > 10)
      await redraw(page, server, true)
      await redraw(page, server, false)
      assert.equal(await page.eval('getSelection().toString()'), chosen)
      assert.equal(await page.eval("window.answer === document.querySelector('.ask-a')"), true)
    })
    await step('a read that changes nothing does not draw the screen again', async () => {
      await sleep(Math.max(0, (new Date().getSeconds() - 50) * 1000 * 1.5))
      await page.click('#tab-detail')
      await page.click('#tab-ask')
      await page.eval("document.getElementById('title').setAttribute('data-stale', '')")
      await page.click('#refresh')
      await sleep(800)
      assert.equal(await page.count('#title[data-stale]'), 1)
    })
    const hide = (tell: boolean): Promise<unknown> =>
      page.eval(
        `Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })${tell ? "; document.dispatchEvent(new Event('visibilitychange'))" : ''}`,
      )
    const show = (): Promise<unknown> =>
      page.eval(
        "delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange'))",
      )
    await step('a window told it is hidden reads no more at once', async () => {
      await page.eval(FAULTS)
      await page.waitFor('window.asks > 1', 'the poll')
      await hide(true)
      const reads = await page.eval<number>('window.asks')
      await sleep(1300)
      assert.equal(await page.eval('window.asks'), reads)
      await show()
      await page.waitFor(`window.asks > ${reads}`, 'the poll again')
    })
    await step('a window found hidden does not plan another read', async () => {
      await hide(false)
      await sleep(3000)
      const reads = await page.eval<number>('window.asks')
      await sleep(1500)
      assert.equal(await page.eval('window.asks'), reads)
      await show()
      await waitLog(page, 'Claude is reading')
      await page.click('[data-key="ask-cancel"]')
      await waitNoCancel(page)
    })
  })
}
