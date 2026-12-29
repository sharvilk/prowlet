// The window's flows, driven in headless Chrome against the real local API over a seeded store (see README.md here).
//
//   pnpm window:flows            runs every flow; exit code 0 only when every step passed
//
// Each step asserts what the owner would see; at the end of a flow the page's console must hold no error, warning or
// exception (a flow that breaks the connection on purpose says which browser-side network errors it expects).

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ASK_PROBLEMS, askFlows } from './askFlows.js'
import { storedTurn } from './asks.js'
import { SESSION_COOKIE } from '../../../src/core/localApi.js'
import { engineReason } from '../../../src/core/history.js'
import { tooBigNotification } from '../../../src/core/notifications.js'
import type { WatchStore } from '../../../src/core/watch-ports.js'

import { startChrome } from './chrome.js'
import { KEEP_RUNS, leftCopies, nodeCopyFolder, pruneRuns } from './leftovers.js'
import type { CopyFolder } from './leftovers.js'
import type { Chrome } from './chrome.js'
import { noticeWaiter } from './notices.js'
import { PROBLEMS } from './layout.js'
import { Page } from './page.js'
import { LONG_REPO, MIN, NUMBERS, OWN_PULLS, REQUEST_PULLS, headOf, seedRequests } from './seed.js'
import { startServer } from './server.js'
import type { Server } from './server.js'

const ONLY = process.env['PROWLET_FLOWS_ONLY'] ?? ''
// Each run writes into a fresh folder made under this one, so nothing already in it is touched.
const SHOTS_ROOT = process.env['PROWLET_FLOWS_SHOTS'] ?? join(tmpdir(), 'prowlet-window-flows')
const FAVICON = fileURLToPath(new URL('../../../../src/window/favicon.svg', import.meta.url))
/** The page's own poll interval (`PULSE_MS` in render.js). */
const PULSE_MS = 2000
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

type Ctx = { page: Page; server: Server }
type Flow = {
  name: string
  /** The browser reports a failed request as a console error; a flow that cuts the connection on purpose allows it. */
  expectNetworkErrors?: boolean
  /** Browser-side lines the flow causes on purpose (a refused action is a 422 reply, which the browser logs). */
  expectLines?: RegExp
  run(ctx: Ctx, step: (name: string, body: () => Promise<void>) => Promise<void>): Promise<void>
}

const flows: Flow[] = []
const flow = (
  name: string,
  run: Flow['run'],
  expectNetworkErrors = false,
  expectLines?: RegExp,
): void => {
  flows.push({
    name,
    run,
    expectNetworkErrors,
    ...(expectLines !== undefined ? { expectLines } : {}),
  })
}

/** The status bar's first word while reviewing runs: the service's own, or the owl's while something waits. */
const RUNNING = /Running|Needs you/
const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
const hash = (page: Page): Promise<string> => page.eval<string>('location.hash')
/** The wanted words are looked for ignoring case (headings are set in capitals by the stylesheet) and spacing. */
const squash = `(t) => t.toLowerCase().replace(/[\\s\\u200b]+/g, '')`
const visible = (page: Page, text: string, within = 'body'): Promise<boolean> =>
  page.eval<boolean>(
    `((squash) => squash(document.querySelector(${JSON.stringify(within)}).innerText).includes(squash(${JSON.stringify(text)})))(${squash})`,
  )
const has = async (page: Page, text: string): Promise<void> => {
  assert.ok(await visible(page, text), `the page does not say "${text}"`)
}
const hasNot = async (page: Page, text: string): Promise<void> => {
  assert.ok(!(await visible(page, text, '#screen')), `the screen says "${text}"`)
}
const go = async (page: Page, to: string, until: string): Promise<void> => {
  await page.eval(`location.hash = ${JSON.stringify(to)}`)
  await page.waitFor(until, `${to} to draw`)
  await sleep(150)
}
/** The screen's title, or on a pull request's page the request's own title under it, holds `text`. */
const title = (text: string): string =>
  `[...document.querySelectorAll('#title, .pr-title')].some((n) => n.innerText.includes(${JSON.stringify(text)}))`
/** A pull request's own page is drawn, whichever one: a list's first rows depend on what earlier flows left in it. */
const ON_A_PULL = "!!document.querySelector('#screen [role=tablist]')"
/** Nothing on the screen is wider than the window or runs out of its row. */
const fits = async (page: Page): Promise<void> => {
  const wide = await page.eval<string[]>(
    `[document.documentElement, ...document.querySelectorAll('#screen .lrow, #screen .lgroup-h, #screen .chips, #screen .lcard, #screen .panel')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.className + ' ' + e.scrollWidth + '>' + e.clientWidth).slice(0, 5)`,
  )
  assert.deepEqual(wide, [])
}
const confirmOpen = (page: Page): Promise<boolean> =>
  page.eval<boolean>("document.getElementById('confirm').open")
const confirmAndWait = async (page: Page): Promise<void> => {
  await page.waitFor("document.getElementById('confirm').open", 'the confirmation')
  await page.click('#confirm-yes')
  await page.waitFor("!document.getElementById('confirm').open", 'the confirmation to close')
}
// What each page has already taken from the notice, so the next wait is for a notice that changed after it, never the
// one a step before left on the screen (see notices.ts).
const waitNotice = noticeWaiter<Page>()

// ---------------------------------------------------------------------------------------------------------------------

flow('open', async ({ page }, step) => {
  await step('the frame is drawn', async () => {
    await page.waitFor(
      "document.getElementById('statusbar').innerText.length > 5",
      'the status bar',
    )
    await has(page, 'Needs you')
  })
  await step(
    "the owl is PRowlet's own and its state matches health (something waits and a review runs)",
    async () => {
      assert.equal(
        await page.eval('document.getElementById("owl").dataset.state'),
        'needs-reviewing',
      )
      const favicon = await readFile(FAVICON, 'utf8')
      // the favicon's head in the owl's own path: the two ear tips and the dip between them
      const head = await page.eval<string>(
        'document.querySelector("#owl .o-body").getAttribute("d")',
      )
      for (const point of ['M .8 2.2', 'L12 8.4', 'L23.2 2.2'])
        assert.ok(head.includes(point), point)
      for (const point of ['L 0.8 2.2', 'L 12 8.4', 'L 23.2 2.2'])
        assert.ok(favicon.includes(point), point)
      assert.equal(
        await page.eval(
          'fetch(document.querySelector("link[rel=icon]").href).then((r) => r.status)',
        ),
        200,
      )
      assert.equal(await page.count('#owl summary .e-read'), 1)
    },
  )
  await step('the status bar words', async () => {
    const bar = await page.text('#statusbar')
    for (const word of [
      // something waits, so the first word is the owl's
      'Needs you, reviewing',
      '1 reviewing',
      '1 queued',
      '4 backlog',
      '1 failed',
      'Usage limit clear',
      'today',
    ])
      assert.ok(bar.includes(word), `status bar lacks "${word}": ${bar}`)
    assert.match(bar, /\$\d+\.\d\d today/)
  })
  await step('the fonts load, with no fallback', async () => {
    const loaded = await page.eval<string[]>(
      `(async () => { await document.fonts.ready; return [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family + ' ' + f.weight) })()`,
    )
    assert.ok(
      loaded.some((f) => f.includes('Inter')),
      `Inter did not load: ${loaded.join(', ')}`,
    )
    assert.ok(
      loaded.some((f) => f.includes('JetBrains Mono')),
      `JetBrains Mono did not load: ${loaded.join(', ')}`,
    )
    assert.equal(await page.eval('document.fonts.check("16px Inter")'), true)
    assert.ok(
      (await page.eval<string>('getComputedStyle(document.body).fontFamily')).startsWith('Inter'),
    )
  })
  await step("the colour tokens are the window's palette", async () => {
    const want: Record<string, string> = {
      '--bg': '#070808',
      '--panel': '#121514',
      '--line': 'rgba(255, 255, 255, 0.06)',
      '--text': '#eef2f0',
      '--text-2': '#a3aca8',
      '--text-3': '#909b96',
      '--accent': '#5fe08c',
      '--amber': '#e9c46a',
      '--coral': '#ff8faf',
      '--blue': '#8db8f0',
      '--status-bg': '#0c2616',
    }
    const got = await page.eval<Record<string, string>>(
      `(() => { const s = getComputedStyle(document.documentElement); const out = {}; for (const k of ${JSON.stringify(Object.keys(want))}) out[k] = s.getPropertyValue(k).trim().toLowerCase(); return out })()`,
    )
    assert.deepEqual(got, want)
  })
  await step('the owl moves while reviewing, and not at all under reduced motion', async () => {
    const moving = await page.eval<string>(
      'getComputedStyle(document.querySelector("#owl .o-scan")).animationName',
    )
    assert.notEqual(moving, 'none', 'the reviewing owl does not move')
    await page.reducedMotion(true)
    await sleep(150)
    const still = await page.eval<string>(
      'getComputedStyle(document.querySelector("#owl .o-scan")).animationName',
    )
    assert.equal(still, 'none')
    // what stands before and after an element moves on its own, and only this list has it
    const moves = (): Promise<string[]> =>
      page.eval<string[]>(
        `document.getAnimations().map((a) => (a.animationName ?? 'transition of ' + a.transitionProperty) + ' on ' + a.effect.target.className + (a.effect.pseudoElement ?? ''))`,
      )
    // a transition that had begun before may end, for two seconds; a named animation may not run at all
    let all = await moves()
    for (let i = 0; i < 20 && all.length > 0; i++) {
      if (!all.every((one) => one.startsWith('transition of '))) break
      await sleep(100)
      all = await moves()
    }
    assert.deepEqual(all, [], `still moves under reduced motion: ${all.join(', ')}`)
    await page.reducedMotion(false)
  })
})

flow('home', async ({ page }, step) => {
  await go(page, '#/', title('Home'))
  await step('every figure is there', async () => {
    for (const label of [
      'Needs you',
      'Queue',
      'Reviewed, last hour',
      'Median wait',
      'Started today',
    ])
      await has(page, label)
    await has(page, 'Reviewing now')
    await has(page, 'Ended today')
    await has(page, 'acme/web#131')
  })
  await step('the chart has bars with a height and a line of another colour', async () => {
    const seen = await page.eval<{ bar: number; fill: string; line: string }>(
      `(() => { const bars = [...document.querySelectorAll('.hm-bar')]; return { bar: Math.max(...bars.map((b) => b.getBoundingClientRect().height)), fill: getComputedStyle(bars[0]).fill, line: getComputedStyle(document.querySelector('.hm-line')).stroke } })()`,
    )
    assert.ok(seen.bar > 4, `the tallest bar is ${seen.bar}px`)
    assert.notEqual(seen.fill, seen.line, 'Arrived and Reviewed are one colour')
  })
  await step('each arc of Ended today draws its own colour', async () => {
    const strokes = await page.eval<string[]>(
      `[...document.querySelectorAll('.hm-arc')].map((a) => getComputedStyle(a).stroke)`,
    )
    assert.ok(strokes.length >= 3, `only ${strokes.length} arcs`)
    assert.equal(new Set(strokes).size, strokes.length, `arcs share colours: ${strokes}`)
  })
  await step(
    'the counts agree: Started today covers the reviews run in the hour, and the Ended today rows add up',
    async () => {
      const figures = await page.eval<Record<string, number>>(
        `(() => { const out = {}; for (const k of document.querySelectorAll('.strip-cell')) out[k.querySelector('.strip-label').innerText] = Number(k.querySelector('.strip-value').innerText.replace(/,/g, '')); out.ended = Number(document.querySelector('.hm-total').textContent); out.endedRows = [...document.querySelectorAll('.hm-done-n')].reduce((a, e) => a + Number(e.innerText), 0); return out })()`,
      )
      assert.equal(figures['ended'], figures['endedRows'], 'the rows do not add up to Ended today')
      const started = figures['Started today'] ?? 0
      assert.ok(
        started >= (figures['Reviewed, last hour'] ?? 0),
        `Started today ${started} is below the reviews run in the last hour`,
      )
      assert.ok(started >= 1, 'nothing started today')
    },
  )
  await step('there is no alert while nothing is off', async () => {
    assert.equal(await page.count('#screen [role="alert"], #screen .hm-banner'), 0)
  })
  await step('the list tabs switch', async () => {
    await page.click('button[data-key="list-approved"]')
    assert.equal(
      await page.eval(
        'document.querySelector("button[data-key=list-approved]").getAttribute("aria-pressed") === "true"',
      ),
      true,
    )
    await has(page, 'acme/api#121')
    await page.click('button[data-key="list-failed"]')
    await has(page, 'acme/api#126')
    await page.click('button[data-key="list-needs"]')
    await has(page, 'Blockers')
    await page.click('button[data-key="list-today"]')
    await has(page, 'acme/api#101')
  })
  await step('a group opens and folds', async () => {
    await page.click('button[data-key="list-needs"]')
    await page.click('button[data-key="group-majors"]')
    await page.waitFor('document.body.textContent.includes("acme/web#103")', 'the group to open')
    await page.click('button[data-key="group-majors"]')
    await page.waitFor('!document.body.textContent.includes("acme/web#103")', 'the group to fold')
  })
  await step(
    'a 39-character author gives way before the owner of the repository does',
    async () => {
      await page.eval(`(() => {
      window.__fetch = window.fetch
      window.fetch = async (path, options) => {
        const reply = await window.__fetch(path, options)
        if (path !== '/api/inbox') return reply
        const body = (await reply.text()).replace(/"author":"[^"]*"/g, '"author":"${'a'.repeat(39)}"')
        return new Response(body, { status: reply.status })
      }
    })()`)
      await page.click('#refresh')
      await page.waitFor(`document.body.innerText.includes('${'a'.repeat(12)}')`, 'the long author')
      const owners = await page.eval<number[][]>(
        `[...document.querySelectorAll('.home .row-sub:has(.hm-who) .rhead')].map((r) => [r.clientWidth, r.scrollWidth])`,
      )
      assert.ok(owners.length > 0)
      for (const [shown, whole] of owners)
        assert.ok(shown! >= whole! - 1, `owner ${shown} of ${whole}`)
      await page.eval('window.fetch = window.__fetch')
      await page.click('#refresh')
    },
  )
  await step('an arrow after the words of a link stays on their line', async () => {
    const broken = (): Promise<string[]> =>
      page.eval<string[]>(
        `[...document.querySelectorAll('.hm-view-all, a.lquiet')].filter((a) => a.querySelector('.ic') && a.getClientRects().length && !/flex/.test(getComputedStyle(a).display) && getComputedStyle(a.querySelector('.ic')).display === 'block').map((a) => a.textContent)`,
      )
    assert.deepEqual(await broken(), [])
    await go(page, '#/needs-you', title('Needs you'))
    assert.ok((await page.count('#screen a.lquiet .ic')) > 0)
    assert.deepEqual(await broken(), [])
    await go(page, '#/', title('Home'))
  })
  await step('the row menu opens, survives a refresh, and closes on Escape', async () => {
    await page.click('summary[data-key="menu-1"]')
    assert.equal(await page.eval('document.querySelector("details.row-menu").open'), true)
    // a read the page makes by itself (the timer, or the window coming back to the front), not a click elsewhere
    await page.eval('document.dispatchEvent(new Event("visibilitychange"))')
    await sleep(600)
    assert.equal(
      await page.eval('document.querySelector("details.row-menu[open]") !== null'),
      true,
      'the menu closed on refresh',
    )
    await page.press('Escape')
    assert.equal(await page.eval('document.querySelector("details.row-menu[open]") === null'), true)
  })
  await step('"Open first" opens the pull request page in a tab', async () => {
    await page.click('a[data-key="first-blockers"]')
    await page.waitFor(title('Add retry to the uploader'), 'the pull request page')
    assert.equal(await hash(page), '#/pull/acme/api/101')
    assert.ok((await page.text('#tabbar')).replace(/\s/g, '').includes('acme/api#101'))
  })
})

flow('lists', async ({ page }, step) => {
  await go(page, '#/', title('Home'))
  const side = async (text: string, hashIs: string, heading: string): Promise<void> => {
    await page.clickText('#side-lists a', text)
    await page.waitFor(title(heading), `${text} to draw`)
    assert.equal(await hash(page), hashIs)
    assert.equal(
      await page.eval(
        'document.querySelector("#side-lists a[aria-current=page]")?.innerText.includes(' +
          JSON.stringify(text) +
          ')',
      ),
      true,
      `${text} is not the current page`,
    )
  }
  await step('the sidebar opens each list', async () => {
    await side('Needs you', '#/needs-you', 'Needs you')
    await side('Drafts ready', '#/needs-you/drafts', 'Needs you')
    await side('Blockers', '#/needs-you/blockers', 'Blockers')
    await side('Your call', '#/needs-you/your-call', 'Needs you')
    await side('Approved', '#/posted/approved', 'Approved')
    await side('Commented', '#/posted/comments', 'Commented')
    await side('No findings', '#/posted/no-findings', 'No findings')
    await side('Failed', '#/posted/failed', 'Failed')
  })
  await step('chips filter the list', async () => {
    await go(page, '#/needs-you', title('Needs you'))
    const all = await page.count('#screen a.repo')
    assert.equal(all, 13)
    await page.click('button[data-key="chip-group:draft"]')
    assert.equal(await page.count('#screen a.repo'), 6)
    await page.click('button[data-key="chip-group:call"]')
    assert.equal(await page.count('#screen a.repo'), 7)
    await page.click('button[data-key="chip-repo:acme/infra"]')
    assert.equal(await page.count('#screen a.repo'), 2)
    await page.click('button[data-key="chip-repo:"]')
    await page.click('button[data-key="chip-group:all"]')
    await page.click('button[data-key="chip-repo:acme/web"]')
    assert.ok((await page.count('#screen a.repo')) >= 2)
    await page.click('button[data-key="chip-repo:"]')
    assert.equal(await page.count('#screen a.repo'), 13)
  })
  await step(
    'a group page moves with j and k, shows the preview, and Enter opens the pull request',
    async () => {
      await go(page, '#/needs-you/blockers', title('Blockers'))
      await has(page, 'The retry loop never stops')
      await page.press('j')
      await page.waitFor(
        'document.querySelector("[data-row][aria-current=true]")?.textContent.includes("acme/api#102")',
        'the second row',
      )
      await has(page, 'A missing await drops the error')
      assert.ok((await page.text('#live')).length > 0, 'the move was not announced')
      await page.press('k')
      await page.waitFor(
        'document.querySelector("[data-row][aria-current=true]")?.textContent.includes("acme/api#101")',
        'the first row',
      )
      await page.press('Enter')
      await page.waitFor(title('Add retry to the uploader'), 'the pull request page')
    },
  )
})

flow(
  'pull request page',
  async ({ page, server }, step) => {
    await go(page, '#/pull/acme/api/101', title('Add retry to the uploader'))
    await step(
      'the pages of a merged and of a moved pull request agree with the lists',
      async () => {
        const screen = (): Promise<string> => page.text('#screen')
        await go(page, '#/pull/acme/api/121', title('Fix the date parser'))
        let said = (await screen()).replace(/\s+/g, ' ')
        assert.match(said, /is merged, so nothing more happens/)
        assert.doesNotMatch(said, /Nothing more happens unless the author pushes/)
        assert.equal(
          await page.count('button[data-key="review-pull"]'),
          0,
          'no Review on a merged pull request',
        )
        await go(page, '#/pull/acme/api/124', title('Add a timeout to the client'))
        await page.waitFor(
          "document.getElementById('screen').innerText.includes('newer commit')",
          'the page of the moved pull request',
        )
        said = (await screen()).replace(/\s+/g, ' ')
        assert.match(said, /newer commit/)
        assert.match(said, /follow-up once the quiet period passes/)
        assert.doesNotMatch(said, /Nothing more happens/)
        assert.equal(await page.count('button[data-key="review-pull"]'), 1)
        await go(page, '#/pull/acme/web/125', title('Add the export button'))
        await page.waitFor(
          "document.getElementById('screen').innerText.includes('is closed')",
          'the page of the closed pull request',
        )
        assert.equal(await page.count('button[data-key="review-pull"]'), 0)
        await go(page, '#/pull/acme/api/101', title('Add retry to the uploader'))
      },
    )
    await step('the finding cards and the pass panel', async () => {
      for (const text of [
        'The retry loop never stops',
        'Blocker',
        'Major',
        'Nit',
        'src/queue/retry.ts:41',
        'How it was read',
        'at API prices',
        'Files read',
        'Why it needs you',
        'The draft review',
      ])
        await has(page, text)
    })
    await step('a large review names its passes and what it left out', async () => {
      await go(page, '#/pull/acme/api/101', title('Add retry to the uploader'))
      await page.click('.file-list > summary')
      for (const text of [
        'Diagnosis',
        'Tests and documents',
        'Skimmed files',
        'Across the groups',
        'Read in part',
        'Not reached',
        'Only skimmed',
        'src/export/rows.ts',
        'src/export/totals.ts',
        'reviewed in parts: 2 groups of code ran. It was planned as mostly recorded data.',
      ])
        await has(page, text)
      // The picture is of what a person sees: the panel scrolled clear of the status bar.
      await page.eval("document.querySelector('.files-fold').scrollIntoView({ block: 'center' })")
      assert.ok(
        await page.eval<boolean>(
          "document.querySelector('.files-fold').getBoundingClientRect().bottom <= document.getElementById('statusbar').getBoundingClientRect().top",
        ),
        'the "Files read" panel is not covered by the status bar',
      )
      await page.shotOf('big-review-files', '.files-fold')
      await page.shotOf('big-review-passes', '.passes')
    })
    await step('Review again asks first, runs, and says what happened', async () => {
      await go(page, '#/pull/acme/api/124', title('Add a timeout to the client'))
      await page.click('button[data-key="review-pull"]')
      await page.waitFor("document.getElementById('confirm').open", 'the confirmation')
      assert.ok((await page.text('#confirm')).includes('Review again'))
      assert.ok((await page.text('#confirm')).includes('cannot clear a serious finding'))
      await page.shot('review-again-question')
      await page.click('#confirm-no')
      assert.equal(
        await server.store.listJobs(['queued']).filter((j) => j.number === 124).length,
        0,
        'cancel must change nothing',
      )
      await page.click('button[data-key="review-pull"]')
      await confirmAndWait(page)
      const said = await waitNotice(page, 'queued')
      assert.match(said, /acme\/api#124/)
      assert.equal(server.store.listJobs(['queued']).filter((j) => j.number === 124).length, 1)
    })
    await step('Dismiss takes the item out of Needs you', async () => {
      await go(page, '#/pull/acme/api/105', title('Tidy the list helpers'))
      await page.click('button[data-key="dismiss-pull"]')
      await confirmAndWait(page)
      await waitNotice(page, 'dismissed')
      await go(page, '#/needs-you', title('Needs you'))
      assert.equal(await page.count('#screen a.repo'), 12)
      await hasNot(page, 'acme/api#105')
    })
    await step(
      'Post the draft: asks first, submits a Comment only, and the item leaves Needs you',
      async () => {
        await go(page, '#/pull/acme/web/103', title('Cache the settings page'))
        await page.click('button[data-key="post-draft"]')
        await page.waitFor("document.getElementById('confirm').open", 'the confirmation')
        assert.ok((await page.text('#confirm')).toLowerCase().includes('comment'))
        await page.click('#confirm-no')
        assert.equal(server.writer.submitted().length, 0, 'cancel must post nothing')
        await page.click('button[data-key="post-draft"]')
        await confirmAndWait(page)
        const said = await waitNotice(page, 'Posted the draft')
        assert.match(said, /Comment review/)
        assert.equal(server.writer.submitted().length, 1)
        assert.equal(server.writer.approved().length, 0)
        assert.equal(server.writer.commented().length, 0)
        assert.deepEqual(
          server.writer.calls.map((c) => c.method),
          ['submitPendingReview'],
        )
        await go(page, '#/needs-you', title('Needs you'))
        await hasNot(page, 'acme/web#103')
      },
    )
    await step('a head that moved is refused in words, and posts nothing', async () => {
      server.moveHead(NUMBERS.blockerDraft2, headOf(999))
      await go(page, '#/pull/acme/api/102', title('Move the job runner to a pool'))
      await page.click('button[data-key="post-draft"]')
      await confirmAndWait(page)
      const said = await waitNotice(page, 'newer commit')
      assert.match(said, /review it again instead/)
      assert.equal(server.writer.submitted().length, 1, 'nothing more was posted')
    })
    await step('paused is refused in words', async () => {
      await page.click('#top-actions button')
      await confirmAndWait(page)
      await page.waitFor(
        'document.getElementById("owl").dataset.state === "paused"',
        'the owl to pause',
      )
      await go(page, '#/pull/acme/api/104', title('Format the audit log lines'))
      await page.click('button[data-key="post-draft"]')
      await confirmAndWait(page)
      const said = await waitNotice(page, 'paused')
      assert.match(said, /resume it first/)
      await page.click('#top-actions button')
      await confirmAndWait(page)
      await page.waitFor(
        'document.getElementById("owl").dataset.state !== "paused"',
        'the owl to wake',
      )
    })
  },
  false,
  /status of 422/,
)

flow('what happened since', async ({ page }, step) => {
  const nowWords = (): Promise<string[]> =>
    page.eval<string[]>(
      `[...document.querySelectorAll('#screen .lrow .now')].map((n) => n.innerText.replace(/^Now:\\s*/, '').trim())`,
    )
  await step(
    'Approved says what became of each approval, with tiles counted from them',
    async () => {
      await go(page, '#/posted/approved', title('Approved'))
      assert.deepEqual((await nowWords()).sort(), ['merged', 'no change', 'no change'])
      for (const text of ['Standing', 'Merged', 'Withdrawn', 'Kept'])
        assert.ok(await visible(page, text, '.since-tiles'), `the tile ${text}`)
      const tiles = await page.eval<string[]>(
        `[...document.querySelectorAll('.since-tiles .kpi')].map((n) => n.querySelector('.kpi-v').innerText)`,
      )
      assert.deepEqual(tiles, ['2', '1', '0', '1'])
      await page.shot('approved-now')
    },
  )
  await step('Commented says new commits and closed, from what the pass read', async () => {
    await go(page, '#/posted/comments', title('Commented'))
    assert.deepEqual((await nowWords()).sort(), ['closed', 'new commits since'])
    assert.equal(await page.count('.since-tiles'), 0)
  })
  await step('a list without the column has no Now cell and no tiles', async () => {
    await go(page, '#/posted/failed', title('Failed'))
    assert.equal(await page.count('#screen .now'), 0)
    assert.equal(await page.count('.since-tiles'), 0)
  })
})

flow(
  'dismiss a finding',
  async ({ page, server }, step) => {
    const card = (id: string): string => `article[data-finding-card="${id}"]`
    const dismissals = (n: number) => server.store.listDismissals('acme/api', n)
    const ask = async (button: string): Promise<void> => {
      await page.click(button)
      await page.waitFor("document.getElementById('confirm').open", 'the dialog')
    }
    const reasonError = (): Promise<string> =>
      page.eval<string>(
        "document.getElementById('confirm-error').hidden ? '' : document.getElementById('confirm-error').innerText",
      )
    await step('the finding cards carry Dismiss, each with its id and file', async () => {
      await go(
        page,
        `#/pull/acme/api/${OWN_PULLS.plain}`,
        title(`Own pull request ${OWN_PULLS.plain}`),
      )
      await has(page, 'The cursor is never released')
      assert.equal(await page.count('.holding-block'), 0, 'one set of cards')
      assert.equal(await page.count('article[data-finding-card]'), 2)
      assert.equal(
        await page.count(
          `${card('F1')} button[data-action="dismiss-finding"]:not([data-remember])`,
        ),
        1,
      )
      assert.equal(await page.count(`${card('F1')} button[data-remember="yes"]`), 1)
      await has(page, 'src/db/cursor.ts')
      await page.shot('holding-findings')
    })
    await step('Cancel changes nothing, and a reason is required', async () => {
      await ask(`${card('F1')} button[data-action="dismiss-finding"]`)
      assert.ok((await page.text('#confirm')).includes('Dismiss this finding?'))
      assert.equal(await page.eval('document.activeElement.id'), 'confirm-reason')
      await page.click('#confirm-no')
      await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
      assert.equal(dismissals(OWN_PULLS.plain).length, 0)
      await ask(`${card('F1')} button[data-action="dismiss-finding"]`)
      await page.click('#confirm-yes')
      assert.match(await reasonError(), /Say why this is not a problem/)
      assert.ok(await confirmOpen(page), 'the dialog stays open')
      await page.shot('dismiss-needs-reason')
      assert.equal(dismissals(OWN_PULLS.plain).length, 0, 'nothing was asked for')
    })
    await step(
      'with a reason it dismisses, says so, and the card shows the reason and Undo',
      async () => {
        await page.click('#confirm-reason')
        await page.type('Intended: the loop is bounded by the caller')
        await page.click('#confirm-yes')
        await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
        const said = await waitNotice(page, 'dismissed F1')
        assert.match(said, /on this Mac only/)
        const [kept] = dismissals(OWN_PULLS.plain)
        assert.equal(kept?.reason, 'Intended: the loop is bounded by the caller')
        await page.waitFor(
          `document.querySelector('${card('F1')}')?.dataset.dismissed === 'yes'`,
          'the card to show the dismissal',
        )
        await has(page, 'Dismissed by you')
        await has(page, 'Intended: the loop is bounded by the caller')
        assert.equal(await page.count(`${card('F1')} button[data-action="undismiss-finding"]`), 1)
        await page.shot('dismissed')
      },
    )
    await step('Undo asks first, then the finding holds the approval again', async () => {
      await ask(`${card('F1')} button[data-action="undismiss-finding"]`)
      assert.ok((await page.text('#confirm')).includes('Undo the dismissal?'))
      assert.equal(await page.eval("document.getElementById('confirm-reason-box').hidden"), true)
      await confirmAndWait(page)
      await waitNotice(page, 'undid the dismissal')
      await page.waitFor(
        `document.querySelector('${card('F1')}')?.dataset.dismissed === 'no'`,
        'the card to hold again',
      )
      assert.equal(dismissals(OWN_PULLS.plain).filter((d) => d.revokedAt === null).length, 0)
    })
    await step('findings with the same title need the owner to include them', async () => {
      await go(
        page,
        `#/pull/acme/api/${OWN_PULLS.siblings}`,
        title(`Own pull request ${OWN_PULLS.siblings}`),
      )
      assert.equal(await page.count('article[data-finding-card]'), 2)
      // minors are folded; the owner opens the group first
      await page.eval(
        `document.querySelectorAll('details.sev-group').forEach((d) => (d.open = true))`,
      )
      await ask(`${card('F1')} button[data-action="dismiss-finding"]`)
      assert.ok(await visible(page, 'Also dismiss F2', '#confirm'), 'the dialog names the sibling')
      await page.click('#confirm-reason')
      await page.type('Both are the same log call')
      await page.click('#confirm-yes')
      assert.match(await reasonError(), /Tick the box/)
      assert.ok(await confirmOpen(page), 'the dialog stays open')
      assert.equal(dismissals(OWN_PULLS.siblings).length, 0)
      await page.shot('dismiss-siblings')
      await page.click('#confirm-include')
      await page.click('#confirm-yes')
      await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
      const said = await waitNotice(page, 'dismissed F1')
      assert.match(said, /also covers F2/)
      await page.waitFor(
        `document.querySelectorAll('article[data-dismissed="yes"]').length === 2`,
        'both cards to show the dismissal',
      )
    })
    await step(
      'a finding set that changed under the page is refused in words, and nothing is dismissed',
      async () => {
        await go(
          page,
          `#/pull/acme/api/${OWN_PULLS.stale}`,
          title(`Own pull request ${OWN_PULLS.stale}`),
        )
        assert.equal(await page.count('article[data-finding-card]'), 1)
        const record = server.store.getLatestReviewRecord('acme/api', OWN_PULLS.stale)
        assert.ok(record)
        // a later review of the pull request, at another head, becomes the newest record; it borrows the id of the
        // failed job (which has no record of its own), so no job is queued and no list changes
        const borrowed = server.store.listPullJobs('acme/api', NUMBERS.failed, 1)[0]
        assert.ok(borrowed)
        server.store.saveReviewRecord({
          ...record,
          jobId: borrowed.id,
          headSha: headOf(999),
          createdAt: Date.now() + 1000,
        })
        await ask(`${card('F1')} button[data-action="dismiss-finding"]`)
        await page.click('#confirm-reason')
        await page.type('Not a problem')
        await page.click('#confirm-yes')
        await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
        const said = await waitNotice(page, 'Could not do that')
        assert.match(said, /changed since you looked/)
        assert.ok(!said.includes('prowlet findings'), 'no terminal command in the window')
        assert.equal(dismissals(OWN_PULLS.stale).length, 0)
        await page.shot('dismiss-refused')
      },
    )
    await step(
      'the palette offers Dismiss finding only while a finding has focus, and asks first',
      async () => {
        await go(
          page,
          `#/pull/acme/api/${OWN_PULLS.plain}`,
          title(`Own pull request ${OWN_PULLS.plain}`),
        )
        const items = (): Promise<string> =>
          page.eval<string>(
            "[...document.querySelectorAll('#palette-list .palette-item')].map((n) => n.innerText).join('|')",
          )
        await page.press('k', { meta: true })
        await page.waitFor("document.getElementById('palette').open", 'the palette')
        await page.type('dismiss finding')
        assert.ok(!(await items()).includes('Dismiss finding'), 'no finding has focus')
        await page.press('Escape')
        await page.waitFor("!document.getElementById('palette').open", 'the palette to close')
        await page.eval(`document.querySelector('${card('F1')} button').focus()`)
        await page.press('k', { meta: true })
        await page.waitFor("document.getElementById('palette').open", 'the palette')
        await page.type('dismiss finding')
        assert.ok((await items()).includes('Dismiss finding F1'))
        await page.press('Enter')
        await page.waitFor("document.getElementById('confirm').open", 'the confirmation')
        assert.ok((await page.text('#confirm')).includes('Dismiss this finding?'))
        await page.click('#confirm-no')
        assert.equal(dismissals(OWN_PULLS.plain).filter((d) => d.revokedAt === null).length, 0)
      },
    )
  },
  false,
  /status of 422/,
)

flow('tabs', async ({ page }, step) => {
  const tabs = (): Promise<string[]> =>
    page.eval<string[]>(
      `[...document.querySelectorAll('#tabbar a')].map((a) => a.innerText.replace(/\\s+/g, ' ').trim())`,
    )
  await step('several pull requests open as tabs, and switching changes the page', async () => {
    await page.send('Page.reload')
    await page.waitFor(
      "document.getElementById('statusbar')?.innerText.length > 5",
      'the page to draw again',
    )
    await page.viewport(1280)
    for (const n of [101, 102, 104])
      await go(
        page,
        `#/pull/acme/api/${n}`,
        `location.hash.endsWith('/${n}') && document.getElementById('title')`,
      )
    const now = await tabs()
    for (const ref of ['acme/api#101', 'acme/api#102', 'acme/api#104'])
      assert.ok(
        now.some((t) => t.replace(/\s/g, '').includes(ref)),
        `no tab for ${ref}: ${now.join('|')}`,
      )
    await page.click('#tabbar a[data-key="tab-acme/api#101"]')
    await page.waitFor("location.hash === '#/pull/acme/api/101'", 'the first tab')
    assert.equal(
      await page.eval(
        'document.querySelector("#tabbar a[aria-current=page]")?.innerText.includes("101")',
      ),
      true,
    )
  })
  await step('closing the active tab goes to its neighbour', async () => {
    await page.click('#tabbar .tab.on .tab-x')
    await sleep(300)
    const h = await hash(page)
    assert.ok(h.startsWith('#/pull/') || h === '#/', h)
    assert.ok(
      !(await tabs()).some((t) => t.replace(/\s/g, '').includes('acme/api#101')) ||
        h !== '#/pull/acme/api/101',
    )
  })
  await step('the ninth tab closes the oldest', async () => {
    const refs: [string, number][] = [
      ['acme/web', 106],
      ['acme/api', 111],
      ['acme/web', 112],
      ['acme/api', 113],
      ['acme/infra', 114],
      ['acme/infra', 115],
      ['acme/api', 121],
      ['acme/web', 122],
      ['acme/api', 123],
    ]
    for (const [repo, n] of refs)
      await go(
        page,
        `#/pull/${repo}/${n}`,
        `location.hash === '#/pull/${repo}/${n}' && document.getElementById('title')`,
      )
    const now = (await tabs()).map((t) => t.replace(/\s/g, ''))
    assert.equal(now.filter((t) => t.includes('#')).length, 8, `Home plus 8: ${now.join('|')}`)
    assert.ok(
      !now.some((t) => t.includes('acme/web#106')),
      'the tab opened longest ago is still open',
    )
    assert.ok(
      now.some((t) => t.includes('acme/api#123')),
      'the newest tab is missing',
    )
  })
})

flow('command palette', async ({ page }, step) => {
  await go(page, '#/', title('Home'))
  await step('opens with the shortcut, searches a pull request and opens it', async () => {
    await page.press('k', { meta: true })
    await page.waitFor("document.getElementById('palette').open", 'the palette')
    await page.type('uploader')
    await page.waitFor(
      'document.querySelectorAll("#palette-list .palette-item").length > 0',
      'results',
    )
    await has(page, 'Add retry to the uploader')
    await page.press('Enter')
    await page.waitFor("location.hash === '#/pull/acme/api/101'", 'the pull request')
  })
  await step('goes to a view', async () => {
    await page.press('k', { meta: true })
    await page.waitFor("document.getElementById('palette').open", 'the palette')
    await page.type('usage')
    await page.press('Enter')
    await page.waitFor("location.hash === '#/usage'", 'Usage')
  })
  await step('runs an action only through its confirmation', async () => {
    await go(page, '#/pull/acme/api/102', title('Move the job runner to a pool'))
    await page.press('k', { meta: true })
    await page.waitFor("document.getElementById('palette').open", 'the palette')
    await page.type('review again')
    await page.press('Enter')
    await page.waitFor("document.getElementById('confirm').open", 'the confirmation')
    assert.ok((await page.text('#confirm')).includes('Review again'))
    await page.click('#confirm-no')
    assert.equal(await confirmOpen(page), false)
  })
  await step('Esc closes it and focus returns to where it was', async () => {
    await page.eval('document.getElementById("search").focus()')
    await page.press('k', { meta: true })
    await page.waitFor("document.getElementById('palette').open", 'the palette')
    await page.press('Escape')
    await page.waitFor("!document.getElementById('palette').open", 'the palette to close')
    assert.equal(await page.eval('document.activeElement.id'), 'search')
  })
  await step(
    'looks like the design: wide, a search icon, a borderless box and an esc chip',
    async () => {
      await page.press('k', { meta: true })
      await page.waitFor("document.getElementById('palette').open", 'the palette')
      await page.type('a')
      const look = await page.eval<{
        width: number
        icon: boolean
        border: string
        chip: string
      }>(`({
      width: document.getElementById('palette').getBoundingClientRect().width,
      icon: document.querySelector('#palette .palette-icon') !== null,
      border: getComputedStyle(document.getElementById('palette-input')).borderTopWidth,
      chip: document.querySelector('#palette .palette-top kbd').innerText,
    })`)
      assert.ok(look.width >= 740, `the palette is ${look.width}px wide`)
      assert.equal(look.icon, true)
      assert.equal(look.border, '0px')
      assert.equal(look.chip.toLowerCase(), 'esc')
    },
  )
  await step('"Go to" is reachable with the arrows', async () => {
    await page.press('k', { meta: true })
    await page.waitFor("document.getElementById('palette').open", 'the palette')
    await page.press('End')
    const last = await page.eval<boolean>(
      `(() => { const o = document.querySelector('#palette-list .palette-item.on'); const l = document.getElementById('palette-list'); const a = o.getBoundingClientRect(), b = l.getBoundingClientRect(); return a.top >= b.top - 1 && a.bottom <= b.bottom + 1 })()`,
    )
    assert.equal(last, true, 'the last option is not scrolled into view')
    await page.press('Escape')
  })
})

flow('activity, usage, settings', async ({ page, server }, step) => {
  await step('Activity filters by kind', async () => {
    await go(page, '#/activity', title('Activity'))
    const all = await page.count('#screen a.repo')
    assert.ok(all >= 4)
    await page.click('button[data-key="chip-kind:failures"]')
    assert.equal(await page.count('#screen a.repo'), 1)
    await page.click('button[data-key="chip-kind:all"]')
    assert.equal(await page.count('#screen a.repo'), all)
  })
  await step('Usage shows its figures and the chart', async () => {
    await go(page, '#/usage', title('Usage'))
    for (const text of ['Last 7 days', 'Last 30 days', 'Where the tokens go', 'Limits'])
      await has(page, text)
    assert.equal(await page.count('.bars .day'), 30)
    assert.ok((await page.count('.bars .bar:not(.pct-0)')) > 0)
  })
  await step('Settings shows the settings and no secret', async () => {
    await go(page, '#/settings', title('Settings'))
    await has(page, 'Change settings in the terminal.')
    const text = await page.eval<string>('document.documentElement.outerHTML')
    assert.ok(!text.includes(server.token), 'the window token is in the page')
    assert.ok(!text.includes('ghp_'), 'a GitHub token is in the page')
    assert.equal(await page.count('#screen input, #screen textarea, #screen select'), 0)
    const keys = await page.eval<string[]>(
      `[...document.querySelectorAll('#screen .set-key')].map((k) => k.textContent)`,
    )
    assert.ok(keys.length > 10)
    assert.equal(new Set(keys).size, keys.length, `a setting is listed twice: ${keys.join(' ')}`)
  })
})

flow('a long name in a narrow place', async ({ page }, step) => {
  await step(
    'the owner goes with its slash under three letters, the name is cut after it',
    async () => {
      await page.viewport(1280, 800)
      await go(page, '#/', "!!document.querySelector('#screen .rname')")
      const drawn = await page.eval<string[]>(`(async () => {
      const box = document.createElement('div')
      const { repoName, toDom } = await import('/render.js')
      const probe = toDom(document, repoName('acmecorp/shop_server'))
      probe.style.width = 'max-content'
      document.querySelector('#screen').append(probe)
      const whole = probe.getBoundingClientRect().width
      const own = probe.children[1].getBoundingClientRect().width
      probe.remove()
      const widths = [whole + 20, whole - 12, own + 8]
      for (const width of widths) {
        const cell = document.createElement('div')
        cell.style.width = width + 'px'
        cell.append(toDom(document, repoName('acmecorp/shop_server')))
        box.append(cell)
      }
      document.querySelector('#screen').append(box)
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
      const out = [...box.querySelectorAll('.rname')].map((n) => {
        const [head, tail] = n.children
        return [n.classList.contains('bare'), head.scrollWidth > head.clientWidth, tail.scrollWidth > tail.clientWidth].join()
      })
      box.remove()
      return out
    })()`)
      assert.deepEqual(drawn, ['false,false,false', 'false,true,false', 'true,true,false'])
    },
  )
  await step('an author with room for a letter or two goes, and one with more stays', async () => {
    const drawn = await page.eval<boolean[]>(`(async () => {
      const { repoName, toDom, h } = await import('/render.js')
      const box = document.createElement('div')
      const line = () => toDom(document, h('span', { class: 'row-sub' }, h('span', { class: 'repo' }, repoName('acmecorp/shop_server')), h('span', { class: 'who cut' }, 'riley-longname')))
      const probe = line()
      probe.style.width = 'max-content'
      document.querySelector('#screen').append(probe)
      const name = probe.querySelector('.repo').getBoundingClientRect().width
      probe.remove()
      for (const room of [30, 70]) {
        const row = line()
        row.style.width = name + room + 'px'
        box.append(row)
      }
      document.querySelector('#screen').append(box)
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
      const out = [...box.querySelectorAll('.who')].map((w) => w.classList.contains('bare'))
      box.remove()
      return out
    })()`)
    assert.deepEqual(drawn, [true, false])
  })
  await step('a finished list gives its room to the pull request', async () => {
    await go(page, '#/posted/approved', "!!document.querySelector('#screen .ltable .lrow')")
    const wide = await page.eval<number[]>(
      `['c-pr', 'c-took', 'c-cost', 'c-wait'].map((c) => document.querySelector('#screen .ltable th.' + c).getBoundingClientRect().width)`,
    )
    assert.ok((wide[0] ?? 0) >= 250, `the pull request has ${wide[0]}px`)
    assert.ok(Math.max(...wide.slice(1)) <= 60, `the figures have ${wide.slice(1).join()}px`)
  })
  await step('what happened since stands on one line', async () => {
    await go(page, '#/posted/approved', "!!document.querySelector('#screen .ltable .now')")
    const lines = await page.eval<number[]>(
      `[...document.querySelectorAll('#screen .ltable .now')]
        .filter((e) => e.textContent.includes('no change'))
        .map((e) => { const r = document.createRange(); r.selectNodeContents(e.lastChild); return new Set([...r.getClientRects()].map((c) => Math.round(c.top))).size })`,
    )
    assert.ok(lines.length > 0)
    assert.deepEqual([...new Set(lines)], [1])
  })
  await step("Usage's four figures stand level", async () => {
    await go(page, '#/usage', "!!document.querySelector('#screen .usage-strip .average')")
    const tops = await page.eval<number[]>(
      `[...document.querySelectorAll('#screen .usage-strip .strip-label')].map((e) => Math.round(e.getBoundingClientRect().top))`,
    )
    assert.equal(tops.length, 4)
    assert.equal(new Set(tops).size, 1, `the labels stand at ${tops.join()}`)
  })
})

flow('screens at each width', async ({ page }, step) => {
  const screens = [
    ['activity', '#/activity', 'Activity'],
    ['usage', '#/usage', 'Usage'],
    ['memory', '#/memory', 'Memory'],
    ['memory-repo', '#/memory/acme/api', 'acme/api'],
    ['settings', '#/settings', 'Settings'],
  ] as const
  const sizes = [
    [1280, 800],
    [1440, 900],
    [1024, 800],
    [840, 700],
    [420, 800],
  ] as const
  await step('no page scroll and nothing wider than the window', async () => {
    for (const [width, height] of sizes) {
      await page.viewport(width, height)
      for (const [name, address, heading] of screens) {
        await go(page, address, title(heading))
        const wide = await page.eval<string[]>(
          `[...document.querySelectorAll('#screen, #screen .card, #screen .table-scroll')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.className + ' ' + e.scrollWidth + '>' + e.clientWidth)`,
        )
        if (wide.length > 0) console.log(`      ${name} at ${width}: wider ${wide.join('; ')}`)
        assert.ok(
          await page.eval<boolean>('document.scrollingElement.scrollHeight <= innerHeight + 1'),
          `the page scrolls on ${name} at ${width}`,
        )
        await page.shot(`${name}-${width}`)
      }
      await go(page, '#/activity', title('Activity'))
      await page.press('k', { meta: true })
      await page.waitFor("document.getElementById('palette').open", 'the search')
      await page.shot(`search-${width}`)
      await page.press('Escape')
    }
    await page.viewport(1280, 800)
  })
  await step('a question, at 1280 and 420', async () => {
    for (const width of [1280, 420]) {
      await page.viewport(width, 800)
      await go(page, '#/memory/acme/api', title('acme/api'))
      await page.click('#screen button[data-action="remove-note"]')
      await page.waitFor("document.getElementById('confirm').open", 'the question')
      await page.shot(`question-${width}`)
      await page.press('Escape')
    }
    await page.viewport(1280, 800)
  })
})

flow('pause and resume', async ({ page, server }, step) => {
  await go(page, '#/', title('Home'))
  await step('Pause asks first, then the strip and the owl change', async () => {
    await page.click('#top-actions button')
    await page.waitFor("document.getElementById('confirm').open", 'the confirmation')
    await page.click('#confirm-no')
    assert.equal(await page.eval('document.getElementById("owl").dataset.state'), 'needs-reviewing')
    await page.click('#top-actions button')
    await confirmAndWait(page)
    await page.waitFor(
      'document.getElementById("owl").dataset.state === "paused"',
      'the owl to pause',
    )
    await has(page, 'Paused')
    assert.ok((await page.text('#statusbar')).includes('Paused'))
    assert.ok((await page.text('#top-actions')).includes('Resume'))
  })
  await step('Resume keeps the keyboard focus on the button that took its place', async () => {
    await page.eval(`document.querySelector('#top-actions button').focus()`)
    await page.press('Enter')
    await page.waitFor("document.getElementById('confirm').open", 'the confirmation')
    await page.click('#confirm-no')
    assert.equal(
      await page.eval(`document.activeElement === document.querySelector('#top-actions button')`),
      true,
    )
  })
  await step('an action asked for while another is still running is refused in words', async () => {
    await page.eval(`(() => {
      window.__fetch = window.fetch
      window.fetch = (path, options) => options?.method === 'POST'
        ? new Promise((done) => { window.__answer = () => done(new Response('{}', { status: 500 })) })
        : window.__fetch(path, options)
    })()`)
    await go(page, '#/pull/acme/api/101', title('Add retry to the uploader'))
    await page.click('button[data-key="review-pull"]')
    await page.waitFor("document.getElementById('confirm').open", 'the confirmation')
    await page.click('#confirm-no')
    await page.click('#top-actions button')
    await confirmAndWait(page)
    await page.press('k', { meta: true })
    await page.type('Dismiss from my inbox')
    await page.press('Enter')
    await waitNotice(page, 'Another action is still running.')
    await page.eval(`(() => { window.fetch = window.__fetch; window.__answer() })()`)
    await page.waitFor("!document.querySelector('main[aria-busy]')", 'the answer')
    await go(page, '#/', title('Home'))
  })
  await step('the alert on Home offers Resume, and it works', async () => {
    await page.waitFor(
      'document.querySelector("#screen [role=alert], #screen .hm-banner") !== null',
      'the alert',
    )
    await page.clickText('#screen button', 'Resume')
    await confirmAndWait(page)
    await page.waitFor(
      'document.getElementById("owl").dataset.state !== "paused"',
      'the owl to wake',
    )
    assert.match(await page.text('#statusbar'), RUNNING)
  })
  await step('a usage limit says its day, and Check now asks Claude at once', async () => {
    const now = Date.now()
    const limit = {
      until: now + 3 * 86_400_000,
      hits: 1,
      relimits: 0,
      cleared: false,
      failedChecks: 0,
      at: now,
      scope: 'weekly',
      source: 'reset' as const,
      resetText: null,
    }
    server.store.patchState({ usageLimit: limit })
    try {
      await page.click('#refresh')
      await has(page, 'Reviews are waiting for the Claude usage limit, until')
      assert.match(await page.text('#statusbar'), /Usage limit until [A-Z][a-z]{2} \d{1,2}, /)
      await page.shot('usage-limit-home')
      await page.clickText('#screen button', 'Check now')
      await page.waitFor("document.getElementById('confirm').open", 'the confirmation')
      assert.match(await page.text('#confirm'), /Ask Claude now whether the usage limit is over/)
      await page.shot('usage-limit-check-now')
      await confirmAndWait(page)
      await page.waitFor(
        "document.body.innerText.includes('Claude is being asked now.')",
        'the answer in words',
      )
      assert.equal(server.store.getState().usageLimit?.asked, true)
    } finally {
      server.store.patchState({ usageLimit: null })
      await page.click('#refresh')
    }
    await page.waitFor(
      "/Running|Needs you/.test(document.getElementById('statusbar').innerText)",
      'the wait to be over',
    )
  })
})

// The page's own POSTs wait here until a step answers them, so a step can look at the screen while an action runs, and
// none of them reaches the server or changes what another flow reads.
const HOLD_POSTS = `(() => {
  const real = window.fetch
  window.__held = []
  window.fetch = (path, init) =>
    init?.method === 'POST' ? new Promise((answer) => window.__held.push(answer)) : real(path, init)
})()`
const answerHeld = (page: Page, status: number, message: string): Promise<unknown> =>
  page.eval(
    `window.__held.shift()(new Response(${JSON.stringify(JSON.stringify({ ok: status === 200, message }))}, { status: ${status} }))`,
  )

flow('messages', async ({ page }, step) => {
  await page.eval(HOLD_POSTS)
  const start = async (): Promise<void> => {
    await page.click('button[data-key="review-pull"]')
    await confirmAndWait(page)
    await page.waitFor('window.__held.length === 1', 'the action to be sent')
  }
  const noticeHidden = (): Promise<boolean> =>
    page.eval<boolean>("document.getElementById('notice').hidden")
  await step('the last message goes when the next action starts', async () => {
    await go(page, '#/pull/acme/api/101', title('Add retry to the uploader'))
    await start()
    await answerHeld(page, 422, 'the first answer')
    await waitNotice(page, 'the first answer')
    await start()
    assert.ok(await noticeHidden(), 'the first answer still shows while the second action runs')
    await answerHeld(page, 200, 'the second answer')
    await waitNotice(page, 'the second answer')
  })
  await step('an answer on another screen says what it is about, and takes no focus', async () => {
    await start()
    await go(page, '#/needs-you', title('Needs you'))
    assert.ok(await noticeHidden())
    await page.eval("document.getElementById('refresh').focus()")
    await answerHeld(page, 422, 'the head moved')
    const said = await waitNotice(page, 'the head moved')
    assert.match(said, /^acme\/api#101: Could not do that: the head moved/)
    await sleep(300)
    assert.equal(await page.eval('document.activeElement?.id'), 'refresh')
  })
  await step('leaving with the dialog open closes it, and nothing is sent', async () => {
    await go(page, '#/pull/acme/api/101', title('Add retry to the uploader'))
    await page.click('button[data-key="review-pull"]')
    await page.waitFor("document.getElementById('confirm').open", 'the confirmation')
    await go(page, '#/needs-you', title('Needs you'))
    assert.equal(await page.eval("document.getElementById('confirm').open"), false)
    await sleep(300)
    assert.equal(await page.eval('window.__held.length'), 0)
  })
})

flow('narrow window', async ({ page }, step) => {
  await page.viewport(700)
  await go(page, '#/', title('Home'))
  // more than a 700 px strip holds, so the flow leans on no tab an earlier flow left open
  for (const n of [101, 102, 103, 104, 105, 106, 111, 112])
    await go(page, `#/pull/acme/api/${n}`, `location.hash.endsWith('/${n}')`)
  await go(page, '#/', title('Home'))
  await step(
    'the sidebar sits above the content and the page does not scroll sideways',
    async () => {
      const r = await page.eval<{ side: number; main: number; wide: boolean }>(
        `({ side: document.getElementById('side').getBoundingClientRect().bottom, main: document.getElementById('screen').getBoundingClientRect().top, wide: document.documentElement.scrollWidth > window.innerWidth + 1 })`,
      )
      assert.ok(r.side <= r.main + 1, `sidebar ends ${r.side}, content starts ${r.main}`)
      assert.equal(r.wide, false, 'the page scrolls sideways')
    },
  )
  await step(
    'the tabs show whole, the rest are counted, and nothing in the top bar overlaps',
    async () => {
      const strip = await page.eval<{ cut: string[]; hidden: number; more: string }>(`(() => {
      const bar = document.getElementById('tabbar').getBoundingClientRect()
      const tabs = [...document.querySelectorAll('#tabbar .tab')]
      const cut = tabs.filter((t) => !t.hidden && t.getBoundingClientRect().right > bar.right + 1).map((t) => t.innerText)
      const more = document.querySelector('#tabbar .tab-more')
      return { cut, hidden: tabs.filter((t) => t.hidden).length, more: more ? more.innerText : '' }
    })()`)
      assert.deepEqual(strip.cut, [])
      assert.equal(strip.more, strip.hidden === 0 ? '' : `${strip.hidden} more`)
      const overlap = await page.eval<string[]>(`(() => {
      const els = ['.brand', '#tabbar', '#search', '#top-actions', '#refresh'].map((s) => [s, document.querySelector(s).getBoundingClientRect()])
      const bad = []
      for (let i = 0; i < els.length; i++) for (let j = i + 1; j < els.length; j++) {
        const [a, ra] = els[i], [b, rb] = els[j]
        if (ra.width && rb.width && ra.left < rb.right - 1 && rb.left < ra.right - 1 && ra.top < rb.bottom - 1 && rb.top < ra.bottom - 1) bad.push(a + ' over ' + b)
      }
      return bad
    })()`)
      assert.deepEqual(overlap, [])
    },
  )
  await step(
    'the "more" button opens the palette, which lists the tabs that do not fit',
    async () => {
      assert.ok(
        await page.eval<boolean>("!!document.querySelector('#tabbar .tab-more')"),
        'no more button',
      )
      await page.click('#tabbar .tab-more')
      await page.waitFor('document.getElementById("palette").open', 'the palette')
      const hidden = await page.eval<string>(
        "document.querySelector('#tabbar .tab[hidden] a').title.replace('#', ' #').replace('  #', ' #')",
      )
      const listed = (await page.text('#palette-list')).replace(/\s+/g, '')
      assert.ok(listed.includes(hidden.replace(/\s+/g, '')), hidden)
      await page.press('Escape')
      await page.waitFor('!document.getElementById("palette").open', 'the palette to close')
    },
  )
  await step('the status bar still says the state, usage limit and cost', async () => {
    const bar = await page.text('#statusbar')
    assert.ok(RUNNING.test(bar) && bar.includes('Usage limit') && bar.includes('today'), bar)
  })
  await page.viewport(1280)
})

flow('tabs at 1024', async ({ page }, step) => {
  await page.viewport(1024, 600)
  for (const n of [121, 101, 102, 111, 112, 113, 103, 104])
    await go(page, `#/pull/acme/api/${n}`, `location.hash.endsWith('/${n}')`)
  await go(page, '#/', title('Home'))
  await step('a tab that does not fit is counted in a visible button, on Home too', async () => {
    const strip = await page.eval<{
      hidden: number
      shown: number
      more: string
      moreIn: boolean
      cut: string[]
    }>(`(() => {
      const bar = document.getElementById('tabbar').getBoundingClientRect()
      const tabs = [...document.querySelectorAll('#tabbar .tab')]
      const more = document.querySelector('#tabbar .tab-more')
      const m = more ? more.getBoundingClientRect() : null
      return {
        hidden: tabs.filter((t) => t.hidden).length,
        shown: tabs.filter((t) => !t.hidden).length,
        more: more ? more.innerText : '',
        moreIn: m !== null && m.width > 0 && m.left >= bar.left - 1 && m.right <= bar.right + 1,
        cut: tabs.filter((t) => !t.hidden && t.getBoundingClientRect().bottom > bar.bottom + 1).map((t) => t.innerText),
      }
    })()`)
    assert.ok(strip.shown >= 1, 'no tab is shown')
    assert.ok(
      strip.hidden > 0,
      `eight open pull requests fit at 1024x600: ${JSON.stringify(strip)}`,
    )
    assert.equal(strip.more, `${strip.hidden} more`, JSON.stringify(strip))
    assert.deepEqual(strip.cut, [], 'a tab is cut at the strip edge with no mark')
    assert.ok(strip.moreIn, `the more button is not inside the tab bar: ${JSON.stringify(strip)}`)
  })
  await page.viewport(1280)
})

flow('a name selected by hand', async ({ page }, step) => {
  /** What the clipboard would hold after selecting what \`selector\` draws and copying it. */
  const copied = (selector: string): Promise<string> =>
    page.eval<string>(`(() => {
      const range = document.createRange()
      range.selectNodeContents(document.querySelector(${JSON.stringify(selector)}))
      getSelection().removeAllRanges()
      getSelection().addRange(range)
      const data = new DataTransfer()
      const event = new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true })
      document.body.dispatchEvent(event)
      return event.defaultPrevented ? data.getData('text/plain') : getSelection().toString()
    })()`)
  await step(
    'is copied on one line, in a list, in a whole row and on the pull request',
    async () => {
      await go(page, '#/needs-you', title('Needs you'))
      const name = '#screen a.repo[title="acme/api#101"]'
      assert.equal(await copied(name), 'acme/api#101')
      const row = await copied('#screen tr:has(a.repo[title="acme/api#101"])')
      assert.ok(row.includes('acme/api#101'), JSON.stringify(row))
      await go(page, '#/pull/acme/api/101', title('Add retry to the uploader'))
      assert.equal(await copied('#page-slot .repo[title="acme/api #101"]'), 'acme/api#101')
      await page.eval('getSelection().removeAllRanges()')
    },
  )
})

flow('references', async ({ page }, step) => {
  type Cut = { head: boolean; tail: boolean; num: boolean; numInside: boolean; text: string }
  /** Draws rows through the page's own render code into the list's own row class, and measures what is cut. */
  const measure = (refs: [string, number][]): Promise<Cut[]> =>
    page.eval<Cut[]>(`(async () => {
      const render = await import('/render.js')
      document.getElementById('ref-probe')?.remove()
      const box = document.createElement('ul')
      box.id = 'ref-probe'
      box.className = 'lrows'
      box.style.cssText = 'list-style:none;margin:0;padding:0'
      for (const [repo, n] of ${JSON.stringify(refs)}) {
        const row = document.createElement('li')
        row.className = 'lrow'
        row.append(render.toDom(document, render.pullName(repo, n, 'probe-' + n)))
        for (let i = 0; i < 4; i++) row.append(document.createElement('span'))
        box.append(row)
      }
      document.getElementById('screen').prepend(box)
      const out = [...box.querySelectorAll('.repo')].map((r) => {
        const cut = (e) => e.scrollWidth > e.clientWidth
        const num = r.querySelector('.rnum')
        return {
          head: cut(r.querySelector('.rhead')),
          tail: cut(r.querySelector('.rtail')),
          num: cut(num),
          numInside: num.getBoundingClientRect().right <= r.getBoundingClientRect().right + 1,
          text: r.querySelector('.rhead').innerText + '|' + r.querySelector('.rtail').innerText,
        }
      })
      return out
    })()`)
  await go(page, '#/', title('Home'))
  for (const width of [1024, 1440, 1920]) {
    await page.viewport(width)
    await sleep(200)
    await step(
      `at ${width}: the number is whole, a name is cut only for want of room, two long names differ`,
      async () => {
        const [six, shortName, long, mid, apiRow, webRow] = await measure([
          ['acme/api', 123456],
          ['acme/api', 12],
          ['acme-payments-platform/platform-api', 4012],
          ['acme-payments/platform-api', 4012],
          ['acme-payments-platform-eu/api', 12],
          ['acme-payments-platform-eu/web', 12],
        ])
        assert.ok(six && shortName && long && mid && apiRow && webRow)
        for (const r of [six, shortName, long, mid, apiRow, webRow]) {
          assert.equal(r.num, false, `a number is cut at ${width}`)
          assert.ok(r.numInside, `a number leaves its reference at ${width}`)
        }
        assert.equal(
          shortName.head || shortName.tail,
          false,
          `acme/api is cut at ${width}: ${shortName.text}`,
        )
        if (width >= 1440)
          assert.equal(
            mid.head || mid.tail,
            false,
            `a 26-character name is cut at ${width} with room to spare`,
          )
        if (width >= 1920)
          assert.equal(
            long.head || long.tail,
            false,
            `a 35-character name is cut at ${width} with room to spare`,
          )
        assert.notEqual(
          apiRow.text,
          webRow.text,
          'two repositories under one long owner look the same',
        )
        assert.equal(apiRow.tail, false)
        assert.equal(webRow.tail, false)
        await page.eval(`document.getElementById('ref-probe').remove()`)
      },
    )
    await step(
      `at ${width}: Usage's attempts do not cut a short repository, and the sidebar keeps a name's end`,
      async () => {
        await go(page, '#/usage', title('Usage'))
        const cutShort = await page.eval<string[]>(
          `[...document.querySelectorAll('#screen td .repo')].filter((r) => [...r.querySelectorAll('.rhead,.rtail,.rnum')].some((e) => e.scrollWidth > e.clientWidth)).map((r) => r.title)`,
        )
        assert.deepEqual(cutShort, [], `the Attempts table cuts a reference at ${width}`)
        assert.ok((await page.count('#screen td .repo')) > 0, 'the Attempts table has no reference')
        const side = await page.eval<string[]>(
          `[...document.querySelectorAll('#side .rlabel')].filter((r) => r.querySelector('.rtail').scrollWidth > r.querySelector('.rtail').clientWidth).map((r) => r.title)`,
        )
        assert.deepEqual(side, [], `the sidebar cuts the end of a name at ${width}`)
        await go(page, '#/', title('Home'))
      },
    )
  }
  await page.viewport(1280)
})

flow('a dismissed finding', async ({ page }, step) => {
  const n = OWN_PULLS.dismissedOut
  await go(page, `#/pull/acme/api/${n}`, title(`Own pull request ${n}`))
  await step(
    'the page counts one finding and draws the dismissed one only as its own card',
    async () => {
      await has(page, 'Dismissed by you, left out of the review: 1')
      assert.equal(await page.count('#screen .finding.dismissed'), 1)
      assert.equal(await page.count('#screen .finding'), 2)
      const where = await page.eval<string>(
        `document.querySelector('#screen .finding.dismissed').innerText`,
      )
      assert.match(where, /cache is never cleared/)
      assert.match(where, /Dismissed by you/)
      const review = await page.eval<string>(`document.querySelector('.review-block').innerText`)
      assert.ok(!/2 findings|1 major/i.test(review.split('Dismissed by you')[0] ?? ''), review)
    },
  )
})

flow(
  'screens at three widths',
  async ({ page, server }, step) => {
    const repoView = '#/needs-you/repo/acme/api'
    for (const width of [1024, 1440, 1920]) {
      await page.viewport(width, 1300)
      await step(`${width}: Home`, async () => {
        await go(page, '#/', title('Home'))
        await has(page, 'Ended today')
      })
      await step(`${width}: a repository view`, async () => {
        await go(page, repoView, title('Needs you'))
        await has(page, 'Showing acme/api')
        const counts = await page.eval<string[]>(
          `[...document.querySelectorAll('.lgroup .grp-n')].map((e) => e.innerText)`,
        )
        const rows = await page.eval<number[]>(
          `[...document.querySelectorAll('.lgroup')].map((g) => g.querySelectorAll('tr.lrow').length)`,
        )
        assert.deepEqual(counts, rows.map(String), 'a group count differs from the rows under it')
      })
      await step(`${width}: Usage`, async () => {
        await go(page, '#/usage', title('Usage'))
        await has(page, 'Attempts')
      })
      await step(`${width}: a pull page with a dismissed finding`, async () => {
        const n = OWN_PULLS.dismissedOut
        await go(page, `#/pull/acme/api/${n}`, title(`Own pull request ${n}`))
        await has(page, 'Dismissed by you, left out of the review: 1')
      })
      await step(`${width}: the status bar in a stale state`, async () => {
        await go(page, '#/', title('Home'))
        await server.stopListening()
        await page.waitFor(
          "/Stale: last read/.test(document.getElementById('statusbar').innerText)",
          'the stale words',
        )
        const bar = await page.eval<{ ok: boolean }>(
          `(() => { const b = document.getElementById('statusbar'); const f = b.querySelector('.sb-fresh'); return { ok: !!f && b.scrollWidth <= b.clientWidth + 1 && f.getBoundingClientRect().right <= b.getBoundingClientRect().right + 1 } })()`,
        )
        assert.ok(bar.ok, `the stale freshness is cut at ${width}`)
        await page.shot(`stale-status-bar-${width}`)
        await server.startListening()
        await page.waitFor(
          "!/Stale: last read/.test(document.getElementById('statusbar').innerText)",
          'the stale words to clear',
        )
      })
    }
    await page.viewport(1280)
  },
  true,
)

flow('keyboard only', async ({ page }, step) => {
  await page.send('Page.reload')
  await page.waitFor(
    "document.getElementById('statusbar')?.innerText.length > 5",
    'the page to draw again',
  )
  await step('Tab reaches every control, and each shows a focus ring', async () => {
    await page.eval('document.activeElement.blur(); window.scrollTo(0, 0)')
    const seen: { tag: string; text: string; ring: boolean }[] = []
    for (let i = 0; i < 70; i++) {
      await page.press('Tab')
      const at = await page.eval<{
        tag: string
        text: string
        ring: boolean
        body: boolean
      }>(`(() => {
        const e = document.activeElement
        const s = getComputedStyle(e)
        return { tag: e.tagName, text: (e.innerText || e.getAttribute('aria-label') || e.id || '').slice(0, 30), ring: s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2, body: e === document.body }
      })()`)
      if (at.body) break
      seen.push(at)
    }
    const names = seen.map((s) => s.text).join(' | ')
    for (const need of [
      'Skip to the content',
      'PRowlet',
      'Jump to',
      'Pause',
      'Refresh',
      'Home',
      'Activity',
      'Usage',
      'Settings',
      'Needs you',
    ])
      assert.ok(names.includes(need), `Tab never reached "${need}": ${names}`)
    const bare = seen.filter((s) => !s.ring).map((s) => `${s.tag} ${s.text}`)
    assert.deepEqual(bare, [], `controls reached by Tab with no focus ring: ${bare.join(' ; ')}`)
  })
  for (const [to, heading] of [
    ['#/', 'Home'],
    ['#/posted/approved', 'Approved'],
    ['#/pull/acme/api/101', 'Add retry to the uploader'],
  ] as const) {
    await step(
      `${heading}: Tab stops at every control of the screen, in view, and leaves it`,
      async () => {
        await go(page, to, title(heading))
        // what a person can use with a mouse on the screen itself; found anew each time, since the page may draw again
        const usable = `[...document.querySelectorAll('#screen :is(a[href], button, summary, input, select, textarea, [tabindex="0"])')].filter((e) => !e.disabled && e.tabIndex >= 0 && e.checkVisibility({ visibilityProperty: true }))`
        const count = await page.eval<number>(`${usable}.length`)
        await page.eval(`document.getElementById('title').focus()`)
        assert.ok(count > 3, `${count} controls`)
        const stops: number[] = []
        const hidden: string[] = []
        for (let i = 0; i < count + 30; i++) {
          await page.press('Tab')
          const at = await page.eval<{
            stop: number
            inView: boolean
            name: string
          }>(`(() => {
          const e = document.activeElement
          const r = e.getBoundingClientRect()
          const over = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          return {
            stop: ${usable}.indexOf(e),
            inView: r.top >= 0 && r.bottom <= innerHeight + 1 && over !== null && (e.contains(over) || over.contains(e)),
            name: (e.innerText || e.getAttribute('aria-label') || e.id || e.tagName).slice(0, 40),
          }
        })()`)
          if (at.stop === -1) {
            if (stops.length > 0) break
            continue
          }
          stops.push(at.stop)
          if (!at.inView) hidden.push(at.name)
        }
        assert.deepEqual(hidden, [], 'Tab stopped where it cannot be seen')
        assert.deepEqual(
          stops,
          Array.from({ length: count }, (_, i) => i),
          'each control once, in the order it stands in',
        )
      },
    )
  }
  await step('the live region speaks a manual refresh and a moved selection', async () => {
    await page.eval('document.getElementById("live").textContent = ""')
    await page.eval('document.getElementById("refresh").focus()')
    await page.press('Enter')
    await page.waitFor(
      'document.getElementById("live").textContent.length > 0',
      'the refresh to be announced',
    )
    await go(page, '#/needs-you/blockers', title('Blockers'))
    await page.eval('document.getElementById("live").textContent = ""')
    await page.press('j')
    await page.waitFor(
      'document.getElementById("live").textContent.length > 0',
      'the selection to be announced',
    )
  })
})

flow('brand', async ({ page }, step) => {
  await go(page, '#/', title('Home'))
  const states = ['idle', 'needs', 'reviewing', 'paused', 'problem', 'waiting', 'quiet', 'approved']
  // what the corner owl draws for a state: its eyes, its tilt, its colour and its moon
  const shapeOf = (state: string): Promise<string> =>
    page.eval<string>(`(() => {
      const stage = document.querySelector('#owl .owl-stage')
      stage.setAttribute('class', 'owl-stage at-corner s-' + ${JSON.stringify(state)})
      const of = (part, property) => getComputedStyle(stage.querySelector(part))[property]
      return ['.e-open', '.e-read', '.e-shut', '.e-one', '.e-happy', '.e-cross', '.o-moon']
        .map((part) => part + ':' + of(part, 'opacity'))
        .concat('tilt:' + of('.o-tilt', 'transform'), 'body:' + of('.o-body', 'fill'))
        .join(' ')
    })()`)
  await step('the top bar has the face beside the name', async () => {
    assert.equal(await page.text('.brand-name'), 'PRowlet')
    const style = await page.eval<string>(
      `(() => { const s = getComputedStyle(document.querySelector('.brand-name')); return s.fontFamily + '|' + s.fontWeight })()`,
    )
    assert.match(style, /Inter.*\|600/)
    assert.ok(await page.eval('document.fonts.check("600 16px Inter")'))
    await page.shotOf('brand-header-reviewing', '.brand-box', 4)
  })
  await step('each state draws a different shape in the real browser', async () => {
    // with motion off a state is drawn at once
    await page.reducedMotion(true)
    const seen = new Set<string>()
    for (const state of states) {
      seen.add(await shapeOf(state))
      await page.shotOf(`brand-header-${state}`, '.brand-box', 4)
    }
    assert.equal(seen.size, states.length, 'two states draw the same shape')
    await page.reducedMotion(false)
  })
  await step('under reduced motion nothing in the owl is animated', async () => {
    await page.reducedMotion(true)
    // the owner's system says so before the window opens
    await page.send('Page.reload')
    await page.waitFor(`document.querySelector('#owl .owl-stage') !== null`, 'the page to open')
    for (const state of states) {
      await shapeOf(state)
      await page
        .waitFor(
          `document.getElementById('owl').getAnimations({ subtree: true }).length === 0`,
          `the ${state} owl to stand still under reduced motion`,
        )
        .catch(async (error: Error) => {
          const moving = await page.eval<string>(
            `matchMedia('(prefers-reduced-motion: reduce)').matches + ' ' + document.getElementById('owl').getAnimations({ subtree: true }).map((a) => (a.animationName ?? a.transitionProperty) + ' ' + a.playState + ' on ' + (a.effect.target.getAttribute('class') ?? '')).join(', ')`,
          )
          throw new Error(`${error.message}; reduced: ${moving}`)
        })
    }
    await page.reducedMotion(false)
    await shapeOf('idle')
    assert.ok(
      (await page.eval<number>(
        `document.getElementById('owl').getAnimations({ subtree: true }).length`,
      )) > 0,
      'the idle owl blinks when motion is allowed',
    )
  })
  await step('the favicon is served and drawn', async () => {
    for (const name of ['favicon']) {
      const status = await page.eval<number>(`fetch('/${name}.svg').then((r) => r.status)`)
      assert.equal(status, 200, name)
      await page.eval(`(() => {
        const img = document.createElement('img')
        img.id = 'brand-probe'
        img.src = '/${name}.svg'
        img.style.cssText = 'position:fixed;left:20px;top:80px;width:256px;height:256px;z-index:99;background:#222'
        document.body.append(img)
        return img.decode()
      })()`)
      await page.shotOf(`brand-${name}`, '#brand-probe', 1)
      await page.eval(`document.getElementById('brand-probe').remove()`)
    }
  })
  await step('the empty Home shows the owl in its ring and says nothing needs you', async () => {
    await page.eval(`(async () => {
      const render = await import('/render.js')
      const home = await import('/home.js')
      const inbox = await fetch('/api/inbox').then((r) => r.json())
      inbox.needsYou = []
      inbox.home.groups = []
      inbox.home.kpis.needsYou = { total: 0, drafts: 0, yourCall: 0, newLastHour: 0 }
      inbox.home.reviewing = []
      inbox.home.next = []
      inbox.home.finished = { commented: [], requested: [], approved: [], noFindings: [], failed: [] }
      document
        .getElementById('screen')
        .replaceChildren(...home.homeView(inbox, Date.now()).map((n) => render.toDom(document, n)))
    })()`)
    assert.equal(await page.count('#screen .empty-list .owl-stage'), 1)
    await has(page, 'Nothing needs you right now.')
  })
})

flow('head moved during a review', async ({ page }, step) => {
  const n = NUMBERS.headMoved
  await step(
    'the item from the earlier commit is still listed, with its reason and commit',
    async () => {
      await go(page, `#/pull/acme/api/${n}`, title('Add the batch endpoint'))
      await has(page, 'needs a fresh look')
      await has(page, `On commit ${headOf(n).slice(0, 7)} (an earlier commit)`)
    },
  )
  await step(
    'the review says what it decided, which commit it read and that the pull request moved',
    async () => {
      await has(page, 'Posted nothing: the author pushed a new commit while PRowlet was reviewing')
      await has(page, 'Not approved: 1 blocker')
      await has(page, `reviewed commit ${headOf(n).slice(0, 7)}`)
      await has(page, 'The pull request has a newer commit')
    },
  )
  await step(
    'the findings come worst first with the counts above and the nits folded',
    async () => {
      await has(page, '1 blocker · 2 minors · 2 nits')
      assert.equal(await page.count('.summary-line'), 1)
      const titles = await page.eval<string[]>(
        `[...document.querySelectorAll('.review-block .finding-title')].map((n) => n.innerText)`,
      )
      assert.equal(titles[0], 'The batch size is never checked')
      assert.equal(await page.count('.review-block details.folded.sev-nit'), 1)
      assert.equal(
        await page.count('.review-block details.explain'),
        0,
        'one-sentence bodies need no fold',
      )
    },
  )
  await step('the header says what the new commit needs and offers Review again', async () => {
    await has(page, 'is waiting for you')
    await has(page, 'PRowlet reviews it when you ask.')
    assert.equal(await page.count('[data-key="review-pull"]'), 1)
  })
})

flow('live', async ({ page, server }, step) => {
  await go(page, '#/', title('Home'))
  const approvedTab = (): Promise<string> =>
    page.eval<string>(`document.querySelector('[data-list="approved"] .count')?.innerText ?? ''`)
  const bar = (): Promise<string> => page.text('#statusbar')
  await step(
    'the status bar says when GitHub was last checked and when the window last heard',
    async () => {
      await page.waitFor(
        "/GitHub checked [\\s\\S]+Updated /.test(document.getElementById('statusbar').innerText)",
        'the freshness words',
      )
      assert.doesNotMatch(await bar(), /Stale/)
    },
  )
  let before = 0
  await step(
    'a review that finishes shows in the window within a few seconds, with no Refresh',
    async () => {
      before = Number(await approvedTab())
      const number = 190
      const now = Date.now()
      server.store.saveCheck(
        {
          repo: 'acme/api',
          number,
          seenUpdatedAt: null,
          verdict: 'accepted',
          reason: null,
          baseline: false,
          checkedAt: now - 5 * MIN,
          fingerprint: null,
          detail: null,
        },
        {
          repo: 'acme/api',
          number,
          headSha: headOf(number),
          baseSha: headOf(1),
          baseRef: 'main',
          title: 'Live approved pull request',
          author: 'ash-w',
          via: 'user',
          state: 'queued',
          source: 'notification',
        },
      )
      const claimed = server.store.claimNext(now - 4 * MIN)
      assert.ok(claimed, 'a job to claim')
      server.store.finish(claimed.id, 'done', now, 0, false, {
        kind: 'approved',
        jobId: claimed.id,
        repo: 'acme/api',
        number,
        headSha: headOf(number),
        title: 'Live approved pull request',
        summary: null,
        counts: null,
        reviewId: null,
        condition: null,
        episode: null,
        dry: false,
        createdAt: now,
      })
      await page.waitFor(
        `document.querySelector('[data-list="approved"] .count')?.innerText === ${JSON.stringify(String(before + 1))}`,
        'Approved to count the new review',
      )
    },
  )
  await step('the new row is on the Approved list in the same window', async () => {
    await page.click('[data-list="approved"]')
    await page.waitFor(
      "document.getElementById('screen').innerText.includes('Live approved pull request')",
      'the new row',
    )
  })
})

flow('a redraw keeps your place', async ({ page }, step) => {
  /** Draws the screen again as a minute later would: every age on it has changed. */
  const later = async (): Promise<void> => {
    await page.eval(`(() => {
      document.querySelector('#screen > *').dataset.drawnBefore = 'yes'
      const real = Date.now.real ?? Date.now
      const ahead = (Date.now.ahead ?? 0) + 3600000
      Date.now = Object.assign(() => real() + ahead, { real, ahead })
      document.dispatchEvent(new Event('visibilitychange'))
    })()`)
    await page.waitFor(
      `document.querySelector('#screen > *') !== null && document.querySelector('[data-drawn-before]') === null`,
      'the screen to be drawn again',
    )
  }
  await page.viewport(1280, 600)
  for (const [hash, heading, name] of [
    ['#/', 'Home', 'home-today'],
    ['#/', 'Home', 'side'],
    ['#/activity', 'Activity', 'table-all-all'],
    ['#/usage', 'Usage', 'table'],
    ['#/memory', 'Memory', 'table'],
  ] as const) {
    await step(`${heading}: the ${name} scroller stays where it was`, async () => {
      // few repositories have notes: only a low window makes that table scroll
      await page.viewport(1280, heading === 'Memory' ? 360 : 600)
      await go(page, hash, title(heading))
      // the list the owner left open is not always this one
      if (name === 'home-today') await page.click('button[data-list="today"]')
      const at = `document.querySelector('[data-scroll="${name}"]').scrollTop`
      await page.eval(`${at} = 90`)
      const before = await page.eval<number>(at)
      assert.ok(before > 20, `it scrolls: ${before}`)
      await later()
      assert.equal(await page.eval<number>(at), before)
    })
  }
  await step('Needs you: another filter starts at its top', async () => {
    await page.viewport(1280, 420)
    await go(page, '#/needs-you', title('Needs you'))
    await page.eval(`document.querySelector('[data-scroll="needs-all-all"]').scrollTop = 120`)
    await page.click('[data-chip="group:draft"]')
    await page.waitFor(
      `document.querySelector('[data-scroll="needs-draft-all"]') !== null`,
      'the filter',
    )
    assert.equal(
      await page.eval<number>(
        `document.querySelector('[data-scroll="needs-draft-all"]').scrollTop`,
      ),
      0,
    )
  })
  await step('Activity: another filter starts at its top', async () => {
    await page.viewport(1280, 600)
    await go(page, '#/activity', title('Activity'))
    await page.eval(`document.querySelector('[data-scroll="table-all-all"]').scrollTop = 90`)
    await page.click('button[data-chip="kind:reviews"]')
    await page.waitFor(
      `document.querySelector('[data-scroll="table-reviews-all"]') !== null`,
      'the filter',
    )
    assert.equal(
      await page.eval<number>(
        `document.querySelector('[data-scroll="table-reviews-all"]').scrollTop`,
      ),
      0,
    )
    await page.click('button[data-chip="kind:all"]')
  })
  await step(
    'a pull request: opened sections stay open, closed ones closed, and focus stays',
    async () => {
      await go(page, '#/pull/acme/api/101', title('Add retry to the uploader'))
      const states = `[...document.querySelectorAll('#screen [data-section]')].map((e) => e.dataset.section + ':' + e.open).join()`
      const first = await page.eval<string>(
        `document.querySelector('#screen [data-section]').dataset.section`,
      )
      await page.eval(`(() => {
      const fold = document.querySelector('#screen [data-section]')
      fold.open = true
      fold.querySelector('summary').focus()
    })()`)
      const before = await page.eval<string>(states)
      assert.ok(before.includes(`${first}:true`) && before.includes(':false'), before)
      await later()
      assert.equal(await page.eval<string>(states), before)
      assert.equal(
        await page.eval<string>('document.activeElement.dataset.key'),
        `section-${first}`,
      )
      await page.eval(`document.querySelector('#screen [data-section]').open = false`)
      await later()
      assert.ok((await page.eval<string>(states)).includes(`${first}:false`))
    },
  )
  await page.viewport(1440, 900)
})

flow('a pull request in each situation', async ({ page }, step) => {
  /** What the header's chip and the line or block under it say. */
  const says = (): Promise<string> =>
    page.eval<string>(
      `[document.querySelector('#screen .lbl'), document.querySelector('#screen .status-line') ?? document.querySelector('#screen .owl-block')].map((e) => e?.innerText ?? 'nothing').join(' / ')`,
    )
  // pull requests no other flow asks to review again
  for (const [list, chip, words, pull] of [
    ['approved', 'Approved', /Approved on GitHub/, 'acme/api/121'],
    ['comments', 'Commented', /comment/i, 'acme/web/125'],
    ['no-findings', 'No findings', /Nothing is waiting on you/, 'acme/api/123'],
    ['failed', 'Failed', /Why it failed/, 'acme/api/126'],
  ] as const) {
    await step(`${chip}: opened from its list, the page says so and leads back there`, async () => {
      await go(page, `#/posted/${list}`, title(chip))
      await page.click(`#screen .lrow a[href="#/pull/${pull}"]`)
      await page.waitFor(
        `document.querySelector('#screen .course, #screen .timeline') !== null`,
        'the page',
      )
      const said = await says()
      assert.ok(said.startsWith(`${chip} / `), said)
      assert.match(said, words)
      assert.equal(await page.text('.page-back'), chip)
      await page.shot(`pull-${list}`)
    })
  }
  await step('under review, and in line', async () => {
    await go(page, '#/pull/acme/web/131', title('Add a dark theme'))
    await page.waitFor(`document.querySelector('.owl-block.reading') !== null`, 'the reading owl')
    assert.match(await says(), /^Reviewing \/ Reading it now/)
    await has(page, 'In line')
    await hasNot(page, 'has not reviewed it yet')
    await page.shot('pull-reviewing')
    await go(page, '#/pull/acme/api/132', title('Group the settings screen'))
    await page.waitFor(
      `document.querySelector('#screen .lbl')?.innerText === 'In line'`,
      'the chip',
    )
    await page.shot('pull-in-line')
  })
  // the pull requests opened here would stand in the side menu of every flow after this one
  await page.send('Page.reload')
  await page.waitFor("document.getElementById('statusbar')?.innerText.length > 5", 'the page')
})

flow('memory', async ({ page, server }, step) => {
  const NOW = Date.now()
  await step(
    'the sidebar has Memory and the list shows each repository with its count',
    async () => {
      await page.viewport(1440, 900)
      await go(page, '#/memory', title('Memory'))
      assert.equal(
        await page.eval<string>(
          `document.querySelector('#side nav[aria-label=Screens] a[data-screen="memory"]').getAttribute('aria-current')`,
        ),
        'page',
      )
      for (const words of [
        'told to every review of its repository',
        'but never one about security',
        'security-sensitive files',
        'prowlet remember <owner/repo> "<fact>"',
        'prowlet memory remove <id>',
        'acme/api',
        'Could not be read as notes',
      ])
        await has(page, words)
      const rows = await page.eval<string[]>(
        `[...document.querySelectorAll('#screen tbody tr')].map((r) => r.innerText.replace(/\\s+/g, ' ').replace(/ (?=\\/)/g, '').trim())`,
      )
      assert.deepEqual(rows, [
        'acme-payments-platform/settlement-api 0 0 Add the first',
        'acme/api 12 2 Open the notes',
        'acme/infra 0 0 Add the first',
        'acme/old Could not be read as notes Open the notes',
        'acme/web 1 1 Open the notes',
      ])
      await has(page, 'One that PRowlet has no review or note for yet is not listed')
    },
  )
  await step('the list at 1024', async () => {
    await page.viewport(1024, 800)
    await sleep(200)
    await page.shot('memory-list-1024')
    await page.viewport(1440, 900)
  })
  await step('twelve notes with their figures; markup in a note is plain text', async () => {
    await page.click('a[data-key="mem-acme/api"]')
    await page.waitFor(title('acme/api'), 'the notes')
    assert.equal(await page.count('#screen tbody tr'), 12)
    await has(page, 'SQL migrations are applied by hand')
    await has(page, 'categories reliability, tests · paths src/uploader.ts, src/jobs/**')
    await has(page, 'Any finding not about security')
    await has(page, 'kept with prowlet remember')
    assert.ok(await visible(page, 'The <b>billing</b> module owns its tables', '#screen'))
    assert.equal(await page.count('#screen td b, #screen td script'), 0)
    const row = await page.eval<string>(
      `[...document.querySelectorAll('#screen tbody tr')].find((r) => r.innerText.includes('m-a0000001')).innerText.replace(/\\s+/g, ' ')`,
    )
    assert.match(row, /Never|ago/)
    assert.match(row, /2\b/)
    await has(page, 'Files from the repository, last review')
    await has(page, 'never set a finding aside')
    await page.shot('memory-twelve-1440')
    await page.viewport(1024, 800)
    await sleep(200)
    await page.shot('memory-twelve-1024')
    // A note's row is as tall as the note and the lines under it: nothing beside them makes it taller.
    const over = await page.eval<{ rows: number; worst: number }>(
      `(() => {
        let worst = -1000
        const rows = document.querySelectorAll('#screen .note-table tbody tr')
        for (const row of rows) {
          const cell = row.querySelector('.note-fact')
          const style = getComputedStyle(cell)
          const lines = [...cell.children].reduce((sum, line) => sum + line.getBoundingClientRect().height, 0)
          const margins = [...cell.children].reduce((sum, line) => sum + parseFloat(getComputedStyle(line).marginBottom), 0)
          worst = Math.max(worst, row.offsetHeight - lines - margins - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom))
        }
        return { rows: rows.length, worst }
      })()`,
    )
    assert.equal(over.rows, 12)
    assert.equal(
      await page.eval<number>(
        `[...document.querySelectorAll('#screen .table-scroll')].filter((t) => t.scrollWidth > t.clientWidth + 1).length`,
      ),
      0,
      'the notes table scrolls sideways at 1024',
    )
    assert.ok(
      over.worst <= 3,
      `a note's row is no taller than its own lines at 1024 (over by ${over.worst}px)`,
    )
    await page.viewport(1440, 900)
  })
  await step('the files the last review read, once one is recorded', async () => {
    server.store.saveReviewRecord({
      jobId: 90001,
      repo: 'acme/api',
      number: 124,
      headSha: headOf(124),
      baseSha: headOf(1),
      gate: 'PASS',
      reasons: [],
      findingsText: '',
      findings: [],
      draftText: null,
      coverage: {
        readInFull: [],
        diffOnly: [],
        deleted: [],
        binary: [],
        repoMemory: {
          tip: 'a'.repeat(40),
          files: [
            { kind: 'agents', path: 'AGENTS.md', status: 'used', chars: 1800 },
            { kind: 'claude', status: 'missing' },
            { kind: 'readme', path: 'README.md', status: 'cut', chars: 4000, leftOut: 2500 },
            {
              kind: 'contributing',
              path: 'CONTRIBUTING.md',
              status: 'skipped-by-scan',
              rule: 'hidden-text',
            },
          ],
        },
      },
      lenses: [],
      postedKind: 'draft',
      reviewId: null,
      model: null,
      costUsd: null,
      costPartial: false,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      createdAt: NOW + 5000,
    })
    await page.eval('document.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(
      `document.getElementById('screen').innerText.includes('Used, cut at the size limit')`,
      'the files',
    )
    await has(page, 'AGENTS.md')
    await has(page, 'Left out: the safety scan flagged it (hidden-text)')
    await page.eval("document.getElementById('mem-files-h').scrollIntoView()")
    await page.shot('memory-files-1440')
  })
  await step('a long note whole, and an entry PRowlet does not use', async () => {
    await go(page, '#/memory/acme/web', title('acme/web'))
    assert.equal(await page.count('#screen tbody tr'), 1)
    await has(page, 'The settlement export runs overnight')
    await has(page, 'Line 8: it has no usable from: line')
    assert.equal(
      await page.eval<number>(
        `[...document.querySelectorAll('#screen .table-scroll')].filter((t) => t.scrollWidth > t.clientWidth + 1).length`,
      ),
      0,
      'a table scrolls sideways at 1440',
    )
    await page.shot('memory-long-note-1440')
    await page.viewport(1024, 800)
    await sleep(200)
    await page.shot('memory-long-note-1024')
    await page.viewport(1440, 900)
  })
  await step('a file that is not a notes file is its own sentence', async () => {
    await go(page, '#/memory/acme/old', title('acme/old'))
    await has(page, 'could not be read as notes')
    await hasNot(page, 'profile/')
    await page.shot('memory-unreadable-1440')
  })
  await step('a repository with no notes has an empty state', async () => {
    await go(page, '#/memory/acme/empty', title('acme/empty'))
    await has(page, 'No notes yet')
    await page.shot('memory-empty-1440')
  })
  await step('a note added in the terminal shows after the window reads again', async () => {
    await server.profile.write(
      'repos/acme__empty.md',
      'repo: acme/empty\n\n## m-c0000001\nfact: added from the terminal\nfrom: remember\nadded: 2026-12-12T10:00:00Z\n',
    )
    await page.eval('document.dispatchEvent(new Event("visibilitychange"))')
    await page.waitFor(
      `document.getElementById('screen').innerText.includes('added from the terminal')`,
      'the new note',
    )
    await hasNot(page, 'No notes yet')
  })
})

flow(
  'remember a finding, keep a note and remove one',
  async ({ page, server }, step) => {
    const N = OWN_PULLS.remember
    const dismissals = (n: number) => server.store.listDismissals('acme/api', n)
    const NOTE_LIMIT = 500
    const field = "document.getElementById('note-text')"
    const confirmText = (): Promise<string> => page.text('#confirm')
    const active = (): Promise<string> =>
      page.eval<string>('document.activeElement?.dataset?.key ?? document.activeElement?.id ?? ""')
    // The cards are found by their titles: the ids F1, F2 ... are positions in the review and depend on its order.
    const idOf = (words: string): Promise<string> =>
      page.eval<string>(
        `[...document.querySelectorAll('article[data-finding-card]')].find((a) => a.innerText.includes(${JSON.stringify(words)})).dataset.findingCard`,
      )
    const ORDINARY = 'The upload retries forever'
    const SECURITY = 'The token is written to the log'
    const LAST = 'The page size is not validated'
    const card = (id: string): string => `article[data-finding-card="${id}"]`
    const remember = (id: string): string => `${card(id)} button[data-remember="yes"]`
    const open = async (button: string): Promise<void> => {
      await page.click(button)
      await page.waitFor("document.getElementById('confirm').open", 'the dialog')
    }
    const notesOf = async (file: string): Promise<string> =>
      (await server.profile.read(`repos/${file}.md`)) ?? ''
    const clearReason = (): Promise<unknown> =>
      page.eval(
        `(() => { const r = document.getElementById('confirm-reason'); r.value = ''; r.dispatchEvent(new Event('input')) })()`,
      )
    const setField = (text: string): Promise<unknown> =>
      page.eval(
        `(() => { const f = ${field}; f.value = ${JSON.stringify(text)}; f.dispatchEvent(new Event('input', { bubbles: true })) })()`,
      )
    const noteIds = (): Promise<string[]> =>
      page.eval<string[]>(
        `[...document.querySelectorAll('#screen tbody tr td:first-child .mono')].map((n) => n.innerText)`,
      )
    const both = async (name: string): Promise<void> => {
      for (const width of [1440, 1024]) {
        await page.viewport(width, 900)
        await sleep(200)
        await page.shot(`${name}-${width}`)
      }
      await page.viewport(1440, 900)
    }
    let ordinary = ''
    let security = ''
    let last = ''

    await step('each holding finding has Dismiss and Remember this side by side', async () => {
      await page.viewport(1440, 900)
      await go(page, `#/pull/acme/api/${N}`, title(`Own pull request ${N}`))
      ordinary = await idOf(ORDINARY)
      security = await idOf(SECURITY)
      last = await idOf(LAST)
      for (const id of [ordinary, security, last]) {
        assert.equal(await page.count(`${card(id)} button[data-action="dismiss-finding"]`), 2, id)
        assert.equal(await page.count(remember(id)), 1, id)
      }
      assert.ok(
        (
          await page.eval<string>(
            `document.querySelector('${remember(ordinary)}').innerText.trim()`,
          )
        ).startsWith('Remember this'),
      )
      await both('remember-cards')
    })
    await step('the dialog says what happens, shows the limit, and starts empty', async () => {
      await open(remember(ordinary))
      const said = await confirmText()
      assert.ok(
        said.includes(
          'Dismisses this finding and keeps your reason as a note. Every later review of acme/api is told it, and it may set similar findings aside.',
        ),
        said,
      )
      assert.ok(!said.includes('can never set a security finding aside'), 'an ordinary finding')
      assert.equal(await page.eval<string>("document.getElementById('confirm-reason').value"), '')
      assert.equal(await page.eval('document.activeElement.id'), 'confirm-reason')
      assert.equal(await page.text('#confirm-reason-count'), '0 of 300 characters')
      await page.type('The retry is bounded by the caller')
      assert.equal(await page.text('#confirm-reason-count'), '34 of 300 characters')
      await clearReason()
      await both('remember-dialog')
    })
    await step(
      'a reason over 300 characters says so before the click, the button is off, and pressing it anyway refuses with the length and the limit',
      async () => {
        const setReason = (text: string): Promise<unknown> =>
          page.eval(
            `(() => { const r = document.getElementById('confirm-reason'); r.value = ${JSON.stringify(text)}; r.dispatchEvent(new Event('input')) })()`,
          )
        const live = (): Promise<string> => page.text('#live')
        const yes = "document.getElementById('confirm-yes')"
        assert.equal(
          await page.eval<string>(
            "document.getElementById('confirm-reason').getAttribute('aria-describedby')",
          ),
          'confirm-reason-count',
        )
        await setReason('x'.repeat(300))
        assert.equal(await page.text('#confirm-reason-count'), '300 of 300 characters')
        assert.equal(await page.eval<boolean>(`${yes}.disabled`), false)
        await setReason('y'.repeat(301))
        assert.equal(await page.text('#confirm-reason-count'), '301 of 300 characters: 1 too many')
        assert.equal(
          await page.eval<boolean>(
            "document.getElementById('confirm-reason-count').classList.contains('over')",
          ),
          true,
        )
        assert.equal(await page.eval<boolean>(`${yes}.disabled`), true)
        assert.equal(
          await page.eval<number>("document.getElementById('confirm-reason').value.length"),
          301,
        )
        await sleep(150)
        assert.equal(await live(), '301 of 300 characters: 1 too many', 'announced when crossed')
        await page.eval("document.getElementById('live').textContent = ''")
        await setReason('y'.repeat(310))
        await sleep(150)
        assert.equal(await live(), '', 'not announced again on the next key')
        assert.equal(await page.text('#confirm-reason-count'), '310 of 300 characters: 10 too many')
        await both('remember-dialog-over')
        // pressed anyway (the button taken on again by hand): the page refuses and nothing is dismissed
        await page.eval(`${yes}.disabled = false`)
        await page.click('#confirm-yes')
        assert.match(
          await page.text('#confirm-error'),
          /The reason is 310 characters and the limit is 300\. Shorten it by 10/,
        )
        assert.equal(await page.eval<boolean>("document.getElementById('confirm').open"), true)
        assert.equal(
          await page.eval<number>("document.getElementById('confirm-reason').value.length"),
          310,
        )
        assert.equal(dismissals(N).length, 0)
        await setReason('y'.repeat(300))
        assert.equal(await page.eval<boolean>(`${yes}.disabled`), false)
        assert.equal(await page.text('#confirm-reason-count'), '300 of 300 characters')
        await clearReason()
        await page.press('Escape')
        await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
        // the plain dismissal is the same
        await open(`${card(ordinary)} button[data-action="dismiss-finding"]:not([data-remember])`)
        await setReason('z'.repeat(301))
        assert.equal(await page.text('#confirm-reason-count'), '301 of 300 characters: 1 too many')
        assert.equal(await page.eval<boolean>(`${yes}.disabled`), true)
        await clearReason()
        await page.press('Escape')
        await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
        assert.equal(dismissals(N).length, 0)
        await open(remember(ordinary))
      },
    )
    await step('Escape and Cancel keep nothing, and focus goes back to the button', async () => {
      await page.press('Escape')
      await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
      assert.equal(dismissals(N).length, 0)
      assert.ok(!(await notesOf('acme__api')).includes('retry is bounded'))
      assert.equal(await active(), `remember-${ordinary}`)
      await open(remember(ordinary))
      await page.click('#confirm-no')
      await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
      assert.equal(await active(), `remember-${ordinary}`)
      assert.equal(dismissals(N).length, 0)
    })
    await step(
      'a security finding says before the click that a note can never set it aside',
      async () => {
        await open(remember(security))
        const said = await confirmText()
        assert.ok(said.includes('A note never sets a security finding aside.'), said)
        assert.ok(said.includes('The dismissal works as usual'), said)
        assert.ok(!said.includes('may set similar findings aside'), said)
        assert.equal(await page.eval<string>("document.getElementById('confirm-reason').value"), '')
        await both('remember-dialog-security')
        await page.press('Escape')
        await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
      },
    )
    await step(
      "a refusal is shown in the command's words, nothing is kept, and the typed reason is there on reopening",
      async () => {
        // a later review of the pull request at another head: what the page shows is out of date
        const record = server.store.getLatestReviewRecord('acme/api', N)
        assert.ok(record)
        // it borrows the id of the queued job, which has no record, so no list changes
        const borrowed = server.store.listPullJobs('acme/api', NUMBERS.queued, 1)[0]
        assert.ok(borrowed)
        server.store.saveReviewRecord({
          ...record,
          jobId: borrowed.id,
          headSha: headOf(998),
          createdAt: Date.now() + 1000,
        })
        await open(remember(ordinary))
        await page.type('Bounded by the caller, which checks the size first')
        await page.click('#confirm-yes')
        await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
        const said = await waitNotice(page, 'Could not do that')
        assert.match(said, /changed since you looked/)
        assert.equal(dismissals(N).length, 0)
        assert.ok(!(await notesOf('acme__api')).includes('Bounded by the caller'))
        await page.shot('remember-refused')
        // the page reads again and the card carries the new head; the same dialog opens with what was typed
        await page.waitFor(
          `document.querySelector('${card(ordinary)}')?.dataset.head === '${headOf(998)}'`,
          'the card to be drawn again',
        )
        await open(remember(ordinary))
        assert.equal(
          await page.eval<string>("document.getElementById('confirm-reason').value"),
          'Bounded by the caller, which checks the size first',
        )
        assert.equal(await page.text('#confirm-reason-count'), '50 of 300 characters')
        // another pull request's finding with the same number does not get this reason
        await page.press('Escape')
        await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
        await go(
          page,
          `#/pull/acme/api/${OWN_PULLS.plain}`,
          title(`Own pull request ${OWN_PULLS.plain}`),
        )
        const other = await idOf('The cursor is never released')
        assert.equal(other, ordinary, 'the same finding number on another pull request')
        await open(remember(other))
        assert.equal(await page.eval<string>("document.getElementById('confirm-reason').value"), '')
        assert.equal(await page.text('#confirm-reason-count'), '0 of 300 characters')
        await page.press('Escape')
        await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
        // back on the first one, the reason is still there: leaving the screen does not lose it
        await go(page, `#/pull/acme/api/${N}`, title(`Own pull request ${N}`))
        await page.waitFor(
          `document.querySelector('${card(ordinary)}')?.dataset.head === '${headOf(998)}'`,
          'the card to be drawn again',
        )
        await open(remember(ordinary))
        assert.equal(
          await page.eval<string>("document.getElementById('confirm-reason').value"),
          'Bounded by the caller, which checks the size first',
        )
      },
    )
    await step(
      'a refused reason comes along when the page reloads for a new version, which waits for a message on show',
      async () => {
        await page.press('Escape')
        await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
        // the flows share one tab, and a tab reloads at most once a minute
        await page.eval('window.sessionStorage.clear()')
        await page.eval("document.getElementById('notice').hidden = false; window.__same = true")
        server.upgrade()
        await sleep(2 * PULSE_MS)
        assert.equal(await page.eval('window.__same'), true, 'reloaded over a message')
        await page.eval("document.getElementById('notice').hidden = true")
        await page.waitFor('window.__same === undefined', 'the reload', 4 * PULSE_MS)
        await page.waitFor(title(`Own pull request ${N}`), 'the same address again')
        await open(remember(ordinary))
        assert.equal(
          await page.eval<string>("document.getElementById('confirm-reason').value"),
          'Bounded by the caller, which checks the size first',
        )
      },
    )
    await step(
      'with the page read again it dismisses and keeps the note, and says both',
      async () => {
        await page.click('#confirm-yes')
        await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
        const said = await waitNotice(page, 'your reason is kept as note')
        assert.match(
          said,
          /^The finding is dismissed and your reason is kept as note m-[0-9a-f]{8} for acme\/api/,
        )
        assert.equal(dismissals(N).length, 1)
        const file = await notesOf('acme__api')
        assert.ok(file.includes('fact: Bounded by the caller, which checks the size first'))
        assert.ok(file.includes(`from: dismiss-finding acme/api#${N}`))
        await page.waitFor(
          `document.querySelector('${card(ordinary)}')?.dataset.dismissed === 'yes'`,
          'the card to show the dismissal',
        )
        assert.equal(await page.count(`${card(ordinary)} button[data-remember]`), 0)
        await both('remember-done')
      },
    )
    await step(
      'a security finding is dismissed, its note is kept, and the sentence says it can never set a security finding aside',
      async () => {
        await open(remember(security))
        await page.type('The token shown is a test token')
        await page.click('#confirm-yes')
        await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
        const said = await waitNotice(page, 'your reason is kept as note')
        assert.match(said, /A note can never set a security finding aside\.$/)
        await page.shot('remember-security-done')
      },
    )
    await step(
      'when the repository already holds 50 notes the page says the finding is dismissed and the note is not kept',
      async () => {
        const have = (await notesOf('acme__api')).split('\n## ').length - 1
        const filler = Array.from(
          { length: 50 - have },
          (_, i) =>
            `\n## m-f${String(i).padStart(7, '0')}\nfact: filler note ${i}\nfrom: remember\nadded: 2026-12-01T10:00:00Z\n`,
        ).join('')
        await server.profile.write('repos/acme__api.md', (await notesOf('acme__api')) + filler)
        await open(remember(last))
        await page.type('Validated by the caller')
        await page.click('#confirm-yes')
        await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
        const said = await waitNotice(page, 'The finding is dismissed. Its note was not kept')
        assert.match(
          said,
          /^The finding is dismissed\. Its note was not kept: .*already has 50 notes/,
        )
        assert.ok(!said.includes('Could not do that'), said)
        assert.ok(!said.includes('prowlet memory'), 'the page says what to press, not a command')
        assert.match(said, /Remove note on the repository's Memory page/)
        assert.ok(said.endsWith('Your reason, to keep yourself: "Validated by the caller"'), said)
        assert.equal(
          await page.eval<boolean>("document.getElementById('notice').classList.contains('warn')"),
          true,
          'a warning, not an error and not a success',
        )
        assert.equal(dismissals(N).length, 3, 'the dismissal stands')
        assert.ok(!(await notesOf('acme__api')).includes('Validated by the caller'))
        await both('remember-not-kept')
      },
    )

    await step('the repository page has the add form empty, with its limit', async () => {
      await go(page, '#/memory/acme/web', title('acme/web'))
      assert.equal(await page.eval<string>(`${field}.value`), '')
      await has(page, 'up to 500 characters')
      assert.equal(await page.text('#note-count'), '0 of 500 characters')
      assert.equal(await page.count('#screen button[data-action="remove-note"]'), 1)
      await both('note-form-empty')
    })
    await step('at the limit the count says so', async () => {
      await page.click(`#note-text`)
      await setField('x'.repeat(NOTE_LIMIT))
      assert.equal(await page.text('#note-count'), '500 of 500 characters')
      await both('note-form-limit')
    })
    await step(
      'over the limit the count says so in words and colour, the button is off, a screen reader hears it once, and a refresh keeps the text',
      async () => {
        await page.eval("document.getElementById('live').textContent = ''")
        await setField('x'.repeat(NOTE_LIMIT + 1))
        assert.equal(await page.text('#note-count'), '501 of 500 characters: 1 too many')
        assert.equal(
          await page.eval<boolean>(
            "document.getElementById('note-count').classList.contains('over')",
          ),
          true,
        )
        assert.equal(
          await page.eval<string>(`${field}.getAttribute('aria-describedby')`),
          'note-count',
        )
        assert.equal(
          await page.eval<boolean>(
            `document.querySelector('button[data-action="add-note"]').disabled`,
          ),
          true,
        )
        assert.equal(await page.text('#live'), '501 of 500 characters: 1 too many')
        await page.eval("document.getElementById('live').textContent = ''")
        await setField('x'.repeat(NOTE_LIMIT + 2))
        assert.equal(await page.text('#live'), '', 'not announced again on the next key')
        await setField('x'.repeat(NOTE_LIMIT + 1))
        await page.click('button[data-action="add-note"]')
        await sleep(300)
        assert.ok(!(await page.eval<boolean>("!document.getElementById('notice').hidden")))
        assert.equal(await page.eval<number>(`${field}.value.length`), NOTE_LIMIT + 1)
        await page.eval('document.dispatchEvent(new Event("visibilitychange"))')
        await sleep(600)
        assert.equal(await page.eval<number>(`${field}.value.length`), NOTE_LIMIT + 1)
        assert.ok(!(await notesOf('acme__web')).includes('xxxxxxxxxx'))
        await both('note-form-refused')
      },
    )
    await step('a line break is refused whole too', async () => {
      await setField('first line\nsecond line')
      await page.click('button[data-action="add-note"]')
      const said = await waitNotice(page, 'Could not do that')
      assert.match(
        said,
        /cannot hold the control or hidden character U\+000A at character 11 \(a line break included\)/,
      )
    })
    await step(
      'a note is kept with one click even when pressed twice, the field empties, and the page shows it',
      async () => {
        const before = await noteIds()
        await setField('Dates are stored in UTC')
        await page.eval(
          `(() => { const b = document.querySelector('button[data-action="add-note"]'); b.click(); b.click() })()`,
        )
        await waitNotice(page, 'Kept note m-')
        await page.waitFor(
          `document.getElementById('screen').innerText.includes('Dates are stored in UTC')`,
          'the new note',
        )
        const after = await noteIds()
        assert.equal(after.length, before.length + 1, 'exactly one note was kept')
        assert.equal(await page.eval<string>(`${field}.value`), '')
        assert.equal(await page.text('#note-count'), '0 of 500 characters')
        assert.equal((await notesOf('acme__web')).split('Dates are stored in UTC').length, 2)
        await both('note-kept')
      },
    )
    await step(
      'the remove dialog shows the note and what follows; Escape keeps it and focus returns',
      async () => {
        const [id] = (await noteIds()).filter((n) => n !== 'm-b0000001')
        assert.ok(id !== undefined)
        await open(`button[data-key="remove-${id}"]`)
        const said = await confirmText()
        assert.ok(said.includes('Dates are stored in UTC'), said)
        assert.ok(
          said.includes(
            'Reviews are no longer told it, and any finding it set aside holds again from the next review.',
          ),
          said,
        )
        await both('note-remove-dialog')
        await page.press('Escape')
        await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
        assert.ok((await notesOf('acme__web')).includes(id))
        assert.equal(await active(), `remove-${id}`)
      },
    )
    await step('confirming removes it, says so, and the page no longer lists it', async () => {
      const [id] = (await noteIds()).filter((n) => n !== 'm-b0000001')
      assert.ok(id !== undefined)
      await open(`button[data-key="remove-${id}"]`)
      await confirmAndWait(page)
      await waitNotice(page, 'Removed note')
      await page.waitFor(
        `!document.getElementById('screen').innerText.includes('Dates are stored in UTC')`,
        'the note to go',
      )
      assert.ok(!(await notesOf('acme__web')).includes(id))
      assert.deepEqual(await noteIds(), ['m-b0000001'])
      assert.equal(await active(), 'remove-m-b0000001', "focus goes to the next note's button")
      await both('note-removed')
    })
    await step("removing a note that is already gone says so in the command's words", async () => {
      await setField('A note that will be gone')
      await page.click('button[data-action="add-note"]')
      await waitNotice(page, 'Kept note m-')
      await page.waitFor(
        `document.getElementById('screen').innerText.includes('A note that will be gone')`,
        'the note',
      )
      const [id] = (await noteIds()).filter((n) => n !== 'm-b0000001')
      assert.ok(id !== undefined)
      await open(`button[data-key="remove-${id}"]`)
      // the owner removes it in a terminal while the dialog is open
      const file = await notesOf('acme__web')
      await server.profile.write(
        'repos/acme__web.md',
        file.replace(new RegExp(`## ${id}\\n[^#]*`), ''),
      )
      await page.click('#confirm-yes')
      await page.waitFor("!document.getElementById('confirm').open", 'the dialog to close')
      const said = await waitNotice(page, 'Could not do that')
      assert.match(said, new RegExp(id))
      assert.ok(!said.includes('prowlet memory'), 'the page says what to look at, not a command')
      assert.match(said, /the Memory page lists the notes there are/)
    })
    await step('removing the last note puts focus on the heading', async () => {
      await open('button[data-key="remove-m-b0000001"]')
      await confirmAndWait(page)
      await waitNotice(page, 'Removed note m-b0000001')
      await page.waitFor(
        `!document.getElementById('screen').innerText.includes('m-b0000001')`,
        'the note to go',
      )
      assert.equal(await page.eval<string>('document.activeElement?.id ?? ""'), 'title')
    })
    await step(
      'a repository with no notes is on the list with 0 and its page keeps the first note',
      async () => {
        await go(page, '#/memory', title('Memory'))
        const row = (): Promise<string[]> =>
          page.eval<string[]>(
            `[...document.querySelectorAll('#screen tbody tr')].map((r) => r.innerText.replace(/\\s+/g, ' ').replace(/ (?=\\/)/g, '').trim())`,
          )
        assert.ok(
          (await row()).includes('acme/infra 0 0 Add the first'),
          JSON.stringify(await row()),
        )
        await both('note-first-list')
        await page.click('a[data-key="mem-acme/infra"]')
        await page.waitFor(title('acme/infra'), 'the repository page')
        await has(page, 'No notes yet. Add one here')
        assert.equal(await page.count('#note-text'), 1)
        await setField('Migrations run before the deploy')
        await page.click('button[data-action="add-note"]')
        await waitNotice(page, 'Kept note m-')
        await page.waitFor(
          `document.getElementById('screen').innerText.includes('Migrations run before the deploy')`,
          'the new note',
        )
        assert.ok((await notesOf('acme__infra')).includes('fact: Migrations run before the deploy'))
        await go(page, '#/memory', title('Memory'))
        assert.ok(
          (await row()).includes('acme/infra 1 0 Open the notes'),
          JSON.stringify(await row()),
        )
      },
    )
    await step('text typed while a note is being sent stays in the field', async () => {
      await go(page, '#/memory/acme/infra', title('acme/infra'))
      await setField('Sent first')
      // typed in the same turn the button is pressed: before the answer can come back
      await page.eval(
        `(() => { document.querySelector('button[data-action="add-note"]').click(); const f = ${field}; f.value = 'Typed meanwhile'; f.dispatchEvent(new Event('input', { bubbles: true })) })()`,
      )
      await waitNotice(page, 'Kept note m-')
      await page.waitFor(
        `document.getElementById('screen').innerText.includes('Sent first')`,
        'the note that was sent',
      )
      assert.equal(await page.eval<string>(`${field}.value`), 'Typed meanwhile')
      assert.equal(await page.text('#note-count'), '15 of 500 characters')
      assert.ok((await notesOf('acme__infra')).includes('fact: Sent first'))
      assert.ok(!(await notesOf('acme__infra')).includes('Typed meanwhile'))
    })
    // The screen is drawn again at every minute and whenever the data changes; the field is rebuilt each time. These steps
    // mark the field, force the redraw, check it was rebuilt and then check what the owner typed and where the caret is.
    const markField = (): Promise<unknown> => page.eval(`${field}.__old = true`)
    const redrawn = (): Promise<void> =>
      page.waitFor(
        `document.getElementById('note-text') !== null && document.getElementById('note-text').__old !== true`,
        'the screen to be drawn again',
      )
    const forceMinute = async (): Promise<void> => {
      await markField()
      await page.eval(
        `(() => { window.__realNow = Date.now; const real = Date.now; Date.now = () => real() + 120000 })()`,
      )
      await page.eval('document.dispatchEvent(new Event("visibilitychange"))')
      await redrawn()
      await page.eval('Date.now = window.__realNow')
    }
    let terminalNotes = 0
    const forceRead = async (): Promise<void> => {
      await markField()
      terminalNotes += 1
      const file = await notesOf('acme__infra')
      await server.profile.write(
        'repos/acme__infra.md',
        `${file}\n## m-d000000${terminalNotes}\nfact: Added in a terminal while typing ${terminalNotes}\nfrom: remember\nadded: 2026-12-12T10:00:00Z\n`,
      )
      await page.eval('document.dispatchEvent(new Event("visibilitychange"))')
      await redrawn()
    }
    const caret = (): Promise<[number, number, string]> =>
      page.eval<[number, number, string]>(
        `[${field}.selectionStart, ${field}.selectionEnd, ${field}.selectionDirection]`,
      )
    await step(
      'typing across the minute redraw keeps the text in order, with the caret at the end',
      async () => {
        await setField('')
        await page.click('#note-text')
        await page.type('Dates are stored ')
        await forceMinute()
        assert.equal(await active(), 'note-text', 'the field keeps focus')
        assert.deepEqual((await caret()).slice(0, 2), [17, 17], 'the caret is still at the end')
        await page.type('in UTC')
        assert.equal(await page.eval<string>(`${field}.value`), 'Dates are stored in UTC')
        await both('note-typing-minute')
      },
    )
    await step(
      'typing across a read that changed the page keeps the text in order, with the caret in the middle',
      async () => {
        await setField('Hello world')
        await page.eval(`${field}.focus(); ${field}.setSelectionRange(5, 5)`)
        await forceRead()
        await page.waitFor(
          `document.getElementById('screen').innerText.includes('Added in a terminal while typing 1')`,
          'the note added in the terminal',
        )
        assert.equal(await active(), 'note-text')
        assert.deepEqual((await caret()).slice(0, 2), [5, 5], 'the caret is still after "Hello"')
        await page.type(', big')
        assert.equal(await page.eval<string>(`${field}.value`), 'Hello, big world')
        assert.equal(await page.text('#note-count'), '16 of 500 characters')
      },
    )
    await step(
      'a selection with its direction and the field scrolled survive a redraw, and typing replaces the selection',
      async () => {
        const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n')
        await setField(lines)
        await page.eval(
          `(() => { const f = ${field}; f.focus(); f.setSelectionRange(20, 27, 'backward'); f.scrollTop = 120 })()`,
        )
        const before = await page.eval<number>(`${field}.scrollTop`)
        assert.ok(before > 0, 'the field scrolls')
        await forceMinute()
        assert.deepEqual(await caret(), [20, 27, 'backward'])
        assert.equal(await page.eval<number>(`${field}.scrollTop`), before)
        await page.type('X')
        assert.equal(
          await page.eval<string>(`${field}.value`),
          `${lines.slice(0, 20)}X${lines.slice(27)}`,
        )
        await setField('')
      },
    )
    await step(
      'two real clicks 150 ms apart on Keep this note keep one note and end on the success, not a refusal',
      async () => {
        // a notice from the note before is on show, as it is in ordinary use
        await page.click('#note-text')
        await page.type('The note before')
        await page.click('button[data-action="add-note"]')
        await waitNotice(page, 'Kept note m-')
        assert.ok(
          await page.eval<boolean>("!document.getElementById('notice').hidden"),
          'a notice is on show',
        )
        const before = (await noteIds()).length
        await page.click('#note-text')
        await page.type('Pressed with a double click')
        const spot = await page.eval<{ x: number; y: number }>(
          `(() => { const r = document.querySelector('button[data-action="add-note"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`,
        )
        const mouse = (type: string, clickCount: number): Promise<unknown> =>
          page.send('Input.dispatchMouseEvent', { type, ...spot, button: 'left', clickCount })
        await mouse('mousePressed', 1)
        await mouse('mouseReleased', 1)
        await sleep(150)
        await mouse('mousePressed', 2)
        await mouse('mouseReleased', 2)
        await sleep(900)
        assert.equal(await noteIds().then((n) => n.length), before + 1, 'one note was kept')
        const said = await page.text('#notice')
        assert.match(said, /^Kept note m-/, said)
        assert.ok(!said.includes('Could not do that'), said)
        assert.equal((await notesOf('acme__infra')).split('Pressed with a double click').length, 2)
      },
    )
    await step(
      'the button is off while the field is empty or only spaces, and on again with text',
      async () => {
        const off = (): Promise<boolean> =>
          page.eval<boolean>(`document.querySelector('button[data-action="add-note"]').disabled`)
        await setField('')
        assert.equal(await off(), true, 'empty')
        await setField('   ')
        assert.equal(await off(), true, 'only spaces')
        await setField('a')
        assert.equal(await off(), false, 'with text')
        await setField('')
      },
    )
    await step(
      'when a slow answer arrives while the owner is typing the next note, focus, caret and text stay',
      async () => {
        await page.eval(
          `(() => { window.__realFetch = window.fetch; window.fetch = async (path, options) => { if (options?.method === 'POST') await new Promise((r) => setTimeout(r, 1000)); return window.__realFetch(path, options) } })()`,
        )
        try {
          // an earlier notice must not stand in for the answer this step waits for
          await page.eval(
            "(() => { const n = document.getElementById('notice'); n.hidden = true; n.textContent = '' })()",
          )
          await page.click('#note-text')
          await page.type('First of two')
          await page.click('button[data-action="add-note"]')
          // the owner goes back to the field, clears it and starts the next note
          await page.click('#note-text')
          await setField('')
          await page.type('Only half of')
          assert.equal(await page.text('#notice'), '', 'the answer has not come yet')
          await page.waitFor(
            `document.getElementById('notice').innerText.includes('Kept note')`,
            'the answer',
            9000,
          )
          await sleep(400)
          assert.equal(await active(), 'note-text', 'focus stays in the field')
          assert.equal(await page.eval<string>(`${field}.value`), 'Only half of')
          assert.deepEqual((await caret()).slice(0, 2), [12, 12])
          await page.press(' ')
          await sleep(300)
          assert.equal(await page.eval<string>(`${field}.value`), 'Only half of ')
          assert.ok(
            !(await notesOf('acme__infra')).includes('Only half of'),
            'the next note was not kept',
          )
          assert.ok((await notesOf('acme__infra')).includes('fact: First of two'))
        } finally {
          await page.eval('window.fetch = window.__realFetch')
        }
        await setField('')
      },
    )
  },
  false,
  /status of 422/,
)

flow('backlog', async ({ page, server }, step) => {
  const rows = (): Promise<string[]> =>
    page.eval<string[]>(
      `[...document.querySelectorAll('#screen tr.lrow.brow')].map((r) => r.innerText.replace(/\\n(?=\\/|#\\d)/g, ''))`,
    )
  await step(
    "Home's Queue figure opens the Backlog, oldest first, each row with what it needs",
    async () => {
      await go(page, '#/', title('Home'))
      await page.click('a[data-key="kpi-backlog"]')
      await page.waitFor(title('Backlog'), 'the Backlog to draw')
      assert.equal(await hash(page), '#/backlog')
      const listed = await rows()
      assert.equal(listed.length, 4)
      assert.match(listed[0] ?? '', /acme\/web\s*#134/, 'the oldest is first')
      assert.match(listed[0] ?? '', /Rework the invoice export/)
      assert.match(listed[0] ?? '', /ana-k/)
      assert.match(listed[0] ?? '', /Open at the first start/)
      assert.match(listed[0] ?? '', /2 d/)
      assert.match(listed.join('\n'), /Found later, but already open before the first start/)
      await has(page, 'PRowlet does not review them on its own')
      assert.equal(
        await page.eval<string>('document.getElementById("title").innerText.replace(/\\s+/g, " ")'),
        'Backlog',
      )
    },
  )
  await step('the sidebar opens it too, and marks it current', async () => {
    await go(page, '#/', title('Home'))
    await page.clickText('#side-lists a', 'Backlog')
    await page.waitFor(title('Backlog'), 'the Backlog to draw')
    assert.equal(await hash(page), '#/backlog')
    assert.equal(
      await page.eval(
        'document.querySelector("#side-lists a[aria-current=page]")?.innerText.includes("Backlog")',
      ),
      true,
    )
  })
  await step(
    'Review now asks first, then moves the pull request from the backlog to the queue',
    async () => {
      const job = server.store.listJobs(['backlog']).find((j) => j.number === NUMBERS.backlog)
      assert.ok(job)
      await page.click(`button[data-key="review-${job.id}"]`)
      await page.waitFor("document.getElementById('confirm').open", 'the confirmation')
      const dialog = await page.text('#confirm')
      assert.ok(dialog.includes('Review now?'), dialog)
      await page.click('#confirm-no')
      assert.equal(
        server.store.listJobs(['backlog']).filter((j) => j.number === NUMBERS.backlog).length,
        1,
        'cancel changes nothing',
      )
      await page.click(`button[data-key="review-${job.id}"]`)
      await confirmAndWait(page)
      await waitNotice(page, 'queued')
      assert.equal(
        server.store.listJobs(['backlog']).filter((j) => j.number === NUMBERS.backlog).length,
        0,
      )
      assert.equal(
        server.store.listJobs(['queued']).filter((j) => j.number === NUMBERS.backlog).length,
        1,
      )
      await page.waitFor(
        `document.querySelectorAll('#screen tr.lrow.brow').length === 3`,
        'the row to leave',
      )
      assert.ok(!(await rows()).join('\n').includes(`#${NUMBERS.backlog}`))
    },
  )
})

/** Scrolls the first Activity row that says `words` to the middle of the window, so a picture shows it. */
const showRow = async (page: Page, words: string): Promise<void> => {
  const found = await page.eval<boolean>(
    `(() => { const r = [...document.querySelectorAll('#screen .act-row')].find((e) => e.innerText.includes(${JSON.stringify(words)})); if (!r) return false; r.scrollIntoView({ block: 'center' }); document.scrollingElement.scrollTop = 0; return true })()`,
  )
  assert.ok(found, `no Activity row says "${words}"`)
  await sleep(150)
}

flow('activity checks', async ({ page }, step) => {
  const actRows = (): Promise<number> => page.count('#screen .act-row')
  let shownByDefault = 0
  await step(
    'the default view hides the checks that found nothing new, and says how many',
    async () => {
      await go(page, '#/activity', title('Activity'))
      await has(page, '9 routine checks that found nothing new are hidden.')
      await has(page, 'A dropped review counts under Notices.')
      shownByDefault = await actRows()
      assert.ok(!(await page.text('#screen')).includes('times,'))
      await has(page, 'found: 1 queued, 1 skipped')
    },
  )
  await step(
    'the dropped review shows its reason on the pull request’s row, linking to its page',
    async () => {
      const dropped = await page.eval<string[]>(
        `[...document.querySelectorAll('#screen .act-row')].filter((r) => r.innerText.includes('no longer requested')).map((r) => r.innerText.replace(/\\s+/g, ' ') + '|' + r.querySelector('a')?.getAttribute('href'))`,
      )
      assert.equal(dropped.length, 1)
      assert.equal((dropped[0] ?? '').match(/Dropped/g)?.length, 1, 'Dropped is said once')
      assert.match(
        dropped[0] ?? '',
        /Dropped\s*acme\/api#127 your review is no longer requested\|#\/pull\/acme\/api\/127/,
      )
      await showRow(page, 'no longer requested')
    },
  )
  await step(
    'Show them lists the checks, the same sentence in a row with a count and its times',
    async () => {
      await page.click('button[data-key="checks-toggle"]')
      await page.waitFor(
        "document.body.innerText.includes('Showing the 9 routine checks')",
        'the checks',
      )
      assert.equal(await actRows(), shownByDefault + 2)
      const text = await page.text('#screen')
      assert.match(text, /found: 1 skipped · 6 times, \d{1,2}:\d\d.[AP]M to \d{1,2}:\d\d.[AP]M/)
      assert.match(text, /found: 1 skipped · 3 times, \d{1,2}:\d\d.[AP]M to \d{1,2}:\d\d.[AP]M/)
      await has(page, 'Hide them')
      await showRow(page, '6 times,')
    },
  )
  await step('Hide them puts the checks away again', async () => {
    await page.click('button[data-key="checks-toggle"]')
    await page.waitFor(
      "document.body.innerText.includes('are hidden.')",
      'the checks to hide again',
    )
    assert.equal(await actRows(), shownByDefault)
  })
  await step('the Checks chip lists every check and counts what it counts', async () => {
    await page.click('button[data-key="chip-kind:checks"]')
    assert.match(await page.text('button[data-key="chip-kind:checks"]'), /^Checks\s*10$/)
    assert.equal(await actRows(), 3)
    await showRow(page, '6 times,')
  })
  await step('All brings the other rows back', async () => {
    await page.click('button[data-key="chip-kind:all"]')
  })
})

flow('window sizes', async ({ page }, step) => {
  const widths = [1024, 1440, 1920]
  await step('reviews are paused and a Commented pull request is queued again', async () => {
    await go(page, '#/pull/acme/api/124', title('Add a timeout to the client'))
    if (!(await page.text('#screen')).includes('Queued')) {
      await page.click('button[data-key="review-pull"]')
      await confirmAndWait(page)
      await waitNotice(page, 'queued')
    }
    await page.click('#top-actions button')
    await confirmAndWait(page)
    await page.waitFor('document.getElementById("owl").dataset.state === "paused"', 'the pause')
  })
  for (const width of widths) {
    await step(`${width}: Backlog, Activity, Home and the sidebar`, async () => {
      await page.viewport(width, 900)
      await go(page, '#/backlog', title('Backlog'))
      await page.shot(`size-${width}-backlog`)
      assert.equal(
        await page.eval<number>(
          `[...document.querySelectorAll('#screen tr.lrow.brow')].filter((r) => r.scrollWidth > r.clientWidth + 1).length`,
        ),
        0,
        'a Backlog row overflows',
      )
      await go(page, '#/activity', title('Activity'))
      await page.shot(`size-${width}-activity-default`)
      await showRow(page, 'no longer requested')
      await page.shot(`size-${width}-activity-dropped`)
      await page.click('button[data-key="checks-toggle"]')
      await page.waitFor(
        "document.body.innerText.includes('Showing the 9 routine checks')",
        'the checks',
      )
      await showRow(page, '6 times,')
      await page.shot(`size-${width}-activity-checks-shown`)
      await page.click('button[data-key="checks-toggle"]')
      await go(page, '#/', title('Home'))
      await page.click('button[data-key="list-changes"]')
      await page.waitFor(
        'document.querySelector("#screen .hm-c-note") !== null',
        'the queued-again row',
      )
      const geometry = await page.eval<{
        again: { top: number; height: number }
        title: { top: number; bottom: number }
        actions: { top: number }
        rowRight: number
        againRight: number
      }>(`(() => {
        const row = document.querySelector('#screen .hm-row:has(.hm-c-note)')
        const box = (e) => e.getBoundingClientRect()
        const again = box(row.querySelector('.hm-c-note .tag'))
        const ttl = box(row.querySelector('.row-title'))
        return {
          again: { top: again.top, height: again.height },
          title: { top: ttl.top, bottom: ttl.bottom },
          actions: { top: box(row.querySelector('summary')).top },
          rowRight: box(row).right,
          againRight: again.right,
        }
      })()`)
      assert.ok(geometry.again.top >= geometry.title.bottom - 1, 'the tag sits under the title')
      assert.ok(geometry.actions.top < geometry.again.top, 'Actions stays on the title line')
      assert.ok(geometry.again.height < 30, `the tag is on one line (${geometry.again.height} px)`)
      assert.ok(geometry.againRight <= geometry.rowRight, 'the tag stays inside the row')
      await page.shot(`size-${width}-home-queued-again`)
      const side = await page.eval<{
        lastBottom: number
        barTop: number
        legend: number
        firstRepo: number
      }>(`(() => {
        const lists = document.getElementById('side-lists')
        lists.scrollTop = lists.scrollHeight
        const last = lists.lastElementChild.getBoundingClientRect()
        const legend = lists.querySelector('.side-legend').getBoundingClientRect()
        const repo = lists.querySelector('[data-key^="side-repo-"]').getBoundingClientRect()
        return { lastBottom: last.bottom, barTop: document.getElementById('statusbar').getBoundingClientRect().top, legend: legend.top, firstRepo: repo.top }
      })()`)
      assert.ok(
        side.lastBottom <= side.barTop + 0.5,
        `the sidebar's last line is under the status bar (${side.lastBottom} > ${side.barTop})`,
      )
      assert.ok(side.legend < side.firstRepo, 'the legend is above the repository rows')
      await page.shotOf(`size-${width}-sidebar`, '#side')
    })
  }
  await step('reviews resume', async () => {
    await page.viewport(1280)
    await go(page, '#/', title('Home'))
    await page.clickText('#top-actions button', 'Resume')
    await confirmAndWait(page)
    await page.waitFor(
      'document.getElementById("owl").dataset.state !== "paused"',
      'the owl to wake',
    )
  })
})

flow('the Backlog list and a long repository name', async ({ page }, step) => {
  type Cell = { left: number; right: number }
  for (const width of [1280, 1440, 1920]) {
    await step(
      `${width}: each Backlog heading sits over its cells, and the reason shows whole`,
      async () => {
        await page.viewport(width, 800)
        await go(page, '#/backlog', title('Backlog'))
        const grid = await page.eval<{
          head: Cell[]
          rows: Cell[][]
          clipped: string[]
          outside: string[]
          barred: number
          titles: string[]
        }>(`(() => {
        const box = (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right } }
        const head = [...document.querySelector('#screen tr.lhead.brow').children].map(box)
        const rows = [...document.querySelectorAll('#screen tr.lrow.brow')].map((r) => [...r.children].map(box))
        const clipped = [...document.querySelectorAll('#screen tr.lrow.brow .bwhy')].filter((w) => w.scrollHeight > w.clientHeight + 1).map((w) => w.title)
        const outside = [...document.querySelectorAll('#screen tr.lrow.brow')].filter((r) => r.querySelector('.c-go > :last-child').getBoundingClientRect().right > r.getBoundingClientRect().right - 8).map((r) => r.innerText)
        const barred = [...document.querySelectorAll('#screen tr.lrow.brow .bwhy')].filter((w) => parseFloat(getComputedStyle(w).borderLeftWidth) > 0).length
        const titles = [...document.querySelectorAll('#screen tr.lrow.brow .ttl')].filter((w) => w.scrollHeight > w.clientHeight + 1 || w.scrollWidth > w.clientWidth + 1).map((w) => w.title)
        return { head, rows, clipped, outside, barred, titles }
      })()`)
        assert.equal(grid.head.length, 4)
        for (const [i, cell] of grid.head.entries())
          for (const row of grid.rows)
            assert.ok(
              Math.abs((row[i]?.left ?? -99) - cell.left) <= 1,
              `heading ${i} is at ${cell.left} and its cell at ${row[i]?.left}`,
            )
        assert.deepEqual(grid.clipped, [], `a reason is cut at ${width}`)
        assert.deepEqual(grid.titles, [], `a title is cut at ${width}`)
        assert.deepEqual(grid.outside, [], `a row's buttons leave it at ${width}`)
        assert.equal(grid.barred, 0, 'a reason carries the Needs you reason bar')
        await page.shot(`backlog-${width}`)
      },
    )
  }
  await step(
    'at 1280 by 800 the sidebar legend is in view, above the fold, unscrolled',
    async () => {
      await page.viewport(1280, 800)
      await go(page, '#/', title('Home'))
      const at = await page.eval<{
        top: number
        bottom: number
        barTop: number
        scroll: number
      }>(`(() => {
      const side = document.getElementById('side')
      side.scrollTop = 0
      const r = document.querySelector('#side .side-legend').getBoundingClientRect()
      return { top: r.top, bottom: r.bottom, barTop: document.getElementById('statusbar').getBoundingClientRect().top, scroll: side.scrollTop }
    })()`)
      assert.equal(at.scroll, 0, 'the sidebar starts unscrolled')
      assert.ok(
        at.bottom <= at.barTop,
        `the legend ends at ${at.bottom}, under the bar at ${at.barTop}`,
      )
      await page.shot('sidebar-legend-1280x800')
    },
  )
  for (const width of [1280, 1440]) {
    await step(
      `${width}: a Commented row with three severities keeps its title, and Queued again has its own line`,
      async () => {
        await page.viewport(width, 800)
        await go(page, '#/', title('Home'))
        await page.click('button[data-key="list-changes"]')
        await page.waitFor(
          `document.querySelector('#screen .hm-row .fmark') !== null`,
          'the Commented rows',
        )
        const rows = await page.eval<{ pull: string; kinds: number; chars: number }[]>(`(() => {
        const probe = document.createElement('span')
        probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre'
        probe.textContent = '0'.repeat(100)
        const rows = [...document.querySelectorAll('#screen .hm-row')]
        return rows.map((r) => {
          const t = r.querySelector('.row-title')
          t.appendChild(probe)
          const ch = probe.getBoundingClientRect().width / 100
          t.removeChild(probe)
          return {
            pull: r.querySelector('.repo').title,
            kinds: r.querySelectorAll('.fbar').length,
            chars: Math.floor(t.getBoundingClientRect().width / ch),
          }
        })
      })()`)
        const three = rows.find((r) => r.pull.includes('#124'))
        assert.ok(three && three.kinds >= 3, `the row of #124 has ${three?.kinds} kind parts`)
        for (const r of rows)
          assert.ok(
            r.chars >= 24,
            `${r.pull}: the title has room for ${r.chars} characters at ${width}`,
          )
        await page.shot(`round3-home-commented-${width}`)
      },
    )
  }
  await step('at 1024 a Backlog row says Review now, and names its cells', async () => {
    await page.viewport(1024, 900)
    await go(page, '#/backlog', title('Backlog'))
    const words = await page.eval<string[]>(
      `[...document.querySelectorAll('#screen tr.lrow.brow button[data-action="review-again"]')].map((s) => s.childNodes[0].textContent.trim())`,
    )
    assert.ok(words.length > 0, 'the Backlog has rows')
    for (const w of words) assert.equal(w, 'Review now', `the button shows "${w}"`)
    const labelled = await page.eval<string>(
      `document.querySelector('#screen tr.lrow.brow .bwhy').innerText`,
    )
    assert.match(labelled, /^Why: /, 'the stacked row labels its cells')
  })
  for (const width of [1024, 1280, 1440, 1920]) {
    await step(
      `${width}: a long repository name is cut in the middle, with its end and the full name in the title`,
      async () => {
        await page.viewport(width, 900)
        const names = (): Promise<
          { where: string; cut: boolean; tailCut: boolean; title: string; text: string }[]
        > =>
          page.eval(`[...document.querySelectorAll('#side .rlabel, #screen .repo, #screen .label')].filter((e) => e.title.includes(${JSON.stringify(LONG_REPO)})).map((e) => {
          const head = e.querySelector('.rhead')
          const tail = e.querySelector('.rtail')
          return { where: e.closest('#side') ? 'sidebar' : 'list', cut: head.scrollWidth > head.clientWidth, tailCut: tail.scrollWidth > tail.clientWidth, title: e.title, text: e.innerText.replace(/\\s+/g, ' ') }
        })`)
        for (const [hash, heading] of [
          ['#/backlog', 'Backlog'],
          ['#/needs-you', 'Needs you'],
          ['#/', 'Home'],
        ] as [string, string][]) {
          await go(page, hash, title(heading))
          if (hash === '#/') {
            await page.click('button[data-key="list-approved"]')
            await page.waitFor(
              `document.querySelector('#screen .hm-row .repo[title*="${LONG_REPO}"]') !== null`,
              'the finished row of the long name',
            )
          }
          const found = await names()
          assert.ok(
            found.some((n) => n.where === 'sidebar'),
            `${hash}: the sidebar lacks the long name`,
          )
          assert.ok(
            found.some((n) => n.where === 'list'),
            `${hash}: no list shows the long name`,
          )
          for (const n of found) {
            assert.equal(
              n.tailCut,
              false,
              `${hash} ${n.where}: the end of the name is cut at ${width}`,
            )
            assert.ok(n.title.includes(LONG_REPO), `${hash}: the full name is not in the title`)
          }
        }
        await go(page, '#/', title('Home'))
        const sidebar = (await names()).find((n) => n.where === 'sidebar')
        assert.ok(sidebar?.cut, `the sidebar does not cut the long name's middle at ${width}`)
        const ellipsis = await page.eval<string>(
          `getComputedStyle(document.querySelector('#side .rlabel[title="${LONG_REPO}"] .rhead')).textOverflow`,
        )
        assert.equal(ellipsis, 'ellipsis')
        await page.eval(
          `document.getElementById('side').scrollTop = document.getElementById('side').scrollHeight`,
        )
        await sleep(100)
        await page.shotOf(`long-name-${width}-sidebar`, '#side')
        await page.eval(`document.getElementById('side').scrollTop = 0`)
        await go(page, '#/backlog', title('Backlog'))
        // the ellipsis sits against the kept end: nothing stands between the start's box and the end's
        const gaps = await page.eval<{ where: string; gap: number }[]>(`(() => {
        const out = []
        for (const e of document.querySelectorAll('#side .rlabel, #screen .repo')) {
          if (!e.title.includes(${JSON.stringify(LONG_REPO)})) continue
          const head = e.querySelector('.rhead')
          if (head.scrollWidth <= head.clientWidth) continue
          const tail = e.querySelector('.rtail')
          out.push({ where: e.closest('#side') ? 'sidebar' : 'list', gap: tail.getBoundingClientRect().left - head.getBoundingClientRect().right })
        }
        return out
      })()`)
        assert.ok(gaps.length > 0, 'a long name is cut on the Backlog or in the sidebar')
        for (const g of gaps)
          assert.ok(
            g.gap < 1,
            `${g.where}: a gap of ${g.gap.toFixed(1)}px after the ellipsis at ${width}`,
          )
        if (width === 1280 || width === 1440)
          await page.shotOf(`round3-ellipsis-${width}`, `#screen .repo[title*="${LONG_REPO}"]`, 4)
        await page.shot(`long-name-${width}-backlog`)
        await go(page, '#/', title('Home'))
        await page.shot(`long-name-${width}-home`)
      },
    )
  }
  for (const width of [1024, 1440]) {
    await step(
      `${width}: a tab of a long repository name keeps the pull number whole and cuts the name first`,
      async () => {
        await page.viewport(width, 800)
        const repo = 'acme-payments-platform/settlement-reconciliation'
        const number = 12345
        await page.eval(`location.hash = ${JSON.stringify(`#/pull/${repo}/${number}`)}`)
        await page.waitFor(
          `document.querySelector('#tabbar a[data-key="tab-${repo}#${number}"]') !== null`,
          'the tab of the long name',
        )
        const tab = await page.eval<{
          found: boolean
          cut: boolean
          numberCut: boolean
          tabWidth: number
        }>(`(() => {
        const a = document.querySelector('#tabbar a[data-key="tab-${repo}#${number}"]')
        if (!a) return { found: false, cut: false, numberCut: true, tabWidth: 0 }
        const head = a.querySelector('.tab-repo')
        const num = a.querySelector('.rnum')
        const room = a.getBoundingClientRect()
        const n = num.getBoundingClientRect()
        return { found: true, cut: head.scrollWidth > head.clientWidth, numberCut: n.right > room.right + 0.5 || a.scrollWidth > a.clientWidth + 1, tabWidth: a.parentElement.getBoundingClientRect().width }
      })()`)
        assert.ok(tab.found, 'the long-name pull request has a tab')
        assert.equal(tab.numberCut, false, `the pull number is cut at ${width}`)
        // the row across a narrow window is wider than the side menu's, and may show the whole name
        if (width >= 900) assert.equal(tab.cut, true, `the name is not cut first at ${width}`)
        await page.shotOf(`round3-tab-${width}`, '#tabbar')
      },
    )
  }
  await step(
    'in a repository view the kind chips count that repository, as the All chip does',
    async () => {
      await page.viewport(1024, 900)
      await go(page, '#/needs-you/repo/acme/api', title('Needs you'))
      const read = await page.eval<{
        heading: string
        all: string
        kinds: number
        rows: number
      }>(`(() => {
      const chip = (k) => document.querySelector('button[data-key="chip-' + k + '"] .chip-n')?.innerText
      const kinds = ['group:draft', 'group:call'].reduce((sum, k) => sum + Number(chip(k).replace('+', '')), 0)
      return {
        heading: document.getElementById('title').innerText.replace(/\\s+/g, ' '),
        all: chip('group:all'),
        kinds,
        rows: document.querySelectorAll('#screen a.repo').length,
      }
    })()`)
      assert.equal(read.heading, 'Needs you')
      assert.equal(Number(read.all), read.rows, 'the All chip counts the rows shown')
      assert.equal(read.kinds, read.rows, 'Drafts ready and Your call add up to the rows')
      await page.shot('repository-view-1024')
    },
  )
})

flow(
  'the service is unreachable',
  async ({ page, server }, step) => {
    await go(page, '#/', title('Home'))
    const stale = "/Stale: last read/.test(document.getElementById('statusbar').innerText)"
    await step(
      'the status bar says stale, with how long ago the last read was, within a few seconds',
      async () => {
        await server.stopListening()
        await page.waitFor(stale, 'the stale words')
        assert.match(await page.text('#statusbar'), /Stale: last read (just now|\d+ s ago)/)
      },
    )
    await step(
      'at 1024 the stale age is whole and in view, and the bar does not scroll',
      async () => {
        const shot = async (name: string): Promise<void> => {
          await page.shot(name)
        }
        for (const width of [1024, 900, 1440]) {
          await page.viewport(width)
          await sleep(300)
          const r = await page.eval<{
            right: number
            barRight: number
            clip: boolean
            text: string
          }>(
            `(() => { const bar = document.getElementById('statusbar'); const f = bar.querySelector('.sb-fresh'); const b = bar.getBoundingClientRect(); const r = f.getBoundingClientRect(); return { right: r.right, barRight: b.right, clip: f.scrollWidth > f.clientWidth || bar.scrollWidth > bar.clientWidth + 1, text: f.innerText } })()`,
          )
          assert.match(r.text, /^Stale: last read /, `at ${width}: ${r.text}`)
          assert.ok(
            r.right <= r.barRight + 1,
            `at ${width} the freshness ends at ${r.right}, the bar at ${r.barRight}`,
          )
          assert.equal(r.clip, false, `at ${width} the status bar is cut`)
          if (width === 1024) await shot('status-bar-stale-1024')
        }
        await page.viewport(1280)
      },
    )
    await step('the words go once the service answers again', async () => {
      await server.startListening()
      await page.waitFor(`!(${stale})`, 'the stale words to clear')
      assert.match(await page.text('#statusbar'), /Updated /)
    })
  },
  true,
)

// Runs after every flow but the one that ends the session: it adds its own pull requests, which no other flow's counts or tabs expect, and a session that has ended cannot draw its pages.
flow('requests for changes', async ({ page, server }, step) => {
  const commentedTab = (): Promise<string> =>
    page.eval<string>(`document.querySelector('[data-list="changes"]')?.innerText ?? ''`)
  let commentedBefore = ''
  await step('before any request, Home has no Changes asked tab', async () => {
    await page.viewport(1400, 900)
    await go(page, '#/', title('Home'))
    commentedBefore = await commentedTab()
    assert.ok(commentedBefore.includes('Commented'), commentedBefore)
    assert.equal(
      await page.eval<boolean>(`document.querySelector('[data-list="requested"]') === null`),
      true,
    )
    await hasNot(page, 'Changes asked')
  })
  await step('two requests are seeded', async () => {
    seedRequests(server.store, Date.now())
    await page.eval('location.reload()')
    await page.waitFor(
      title('Home') + ' && document.querySelector(\'[data-list="requested"]\') !== null',
      'the Changes asked tab',
    )
  })
  for (const width of [1400, 420]) {
    await step(
      `${width}: Home shows the tab apart from Commented, and the sidebar the row`,
      async () => {
        await page.viewport(width, 900)
        await go(page, '#/', title('Home'))
        assert.equal(await commentedTab(), commentedBefore, 'a request was counted as a Comment')
        const tab = await page.eval<string>(
          `document.querySelector('[data-list="requested"]').innerText`,
        )
        assert.match(tab.replace(/\s+/g, ''), /Changesasked2/)
        await page.click('button[data-key="list-requested"]')
        await page.waitFor(
          `document.querySelector('#screen .hm-row') !== null && document.querySelector('#screen').innerText.includes('Guard the token refresh')`,
          'the requested rows',
        )
        await has(page, 'Changes asked')
        await hasNot(page, 'Comment posted')
      },
    )
    await step(`${width}: the list says which request stands`, async () => {
      await page.viewport(width, 900)
      await go(page, '#/posted/requested', title('Changes asked'))
      await page.waitFor(
        `document.querySelector('#screen').innerText.includes('Request stands')`,
        'the ledger words',
      )
      await has(page, 'Request stands')
      await has(page, 'Request taken back')
      await has(page, 'Guard the token refresh')
      await hasNot(page, 'Comment posted')
      assert.equal(
        await page.eval<number>(
          `[...document.querySelectorAll('#screen li')].filter((r) => r.scrollWidth > r.clientWidth + 1).length`,
        ),
        0,
        'a row overflows',
      )
    })
    await step(
      `${width}: the pull request's page says the request stands and marks its finding`,
      async () => {
        await page.viewport(width, 900)
        await go(
          page,
          `#/pull/acme/api/${REQUEST_PULLS.standing}`,
          title('Guard the token refresh'),
        )
        await page.waitFor(
          `document.body.innerText.includes('The request for changes stands.')`,
          'the request line',
        )
        await has(page, 'Changes asked')
        assert.equal(
          await page.eval<number>(
            `[...document.querySelectorAll('#screen .finding-note')].filter((n) => n.innerText.includes('request for changes on this pull request rests on this finding')).length`,
          ),
          1,
          'exactly the blocker is marked',
        )
        assert.ok(
          await page.eval<boolean>(
            `[...document.querySelectorAll('#screen .finding-note')].some((n) => n.innerText.includes('rests on this finding') && n.closest('li, article, section, div')?.innerText.includes('checked and confirmed'))`,
          ),
          'the blocker reads checked and confirmed beside the note',
        )
      },
    )
  }
  await step('a request taken back says so, and why', async () => {
    await page.viewport(1400, 900)
    await go(page, `#/pull/acme/api/${REQUEST_PULLS.takenBack}`, title('Tighten the retry loop'))
    await page.waitFor(
      `document.body.innerText.includes('Request taken back')`,
      'the taken-back line',
    )
    await has(page, 'no longer in the pull request')
    assert.equal(
      await page.eval<number>(
        `[...document.querySelectorAll('#screen .finding-note')].filter((n) => n.innerText.includes('request for changes on this pull request rests on this finding')).length`,
      ),
      0,
    )
  })
})

// What is wrong with the screen on show at this size, one line each; empty when nothing is.
/** What scrolls a list's rows: the card's own scroller, or the screen itself where the window is narrow. */
const ROWS_SCROLLER = `[...document.querySelectorAll('#screen [data-scroll]'), document.getElementById('screen')].find((e) => e.scrollHeight > e.clientHeight)`

const LAYOUT_PROBLEMS = `(() => {
  const out = []
  const doc = document.documentElement
  if (doc.scrollHeight > innerHeight) out.push('the page scrolls down: ' + doc.scrollHeight + ' in ' + innerHeight)
  if (doc.scrollWidth > innerWidth) out.push('the page scrolls sideways: ' + doc.scrollWidth + ' in ' + innerWidth)
  const screen = document.getElementById('screen')
  if (screen.scrollWidth > screen.clientWidth) out.push('the screen scrolls sideways: ' + screen.scrollWidth + ' in ' + screen.clientWidth)
  const toggle = document.getElementById('lists-toggle').getClientRects().length > 0
  if (toggle !== innerWidth < 900) out.push('the Lists button is ' + (toggle ? 'shown' : 'missing'))
  for (const t of document.querySelectorAll('#screen :is(.lrow .ttl, .hm-row .row-title)')) {
    const w = t.getBoundingClientRect().width
    if (t.getClientRects().length > 0 && w < 120) out.push('a title has ' + Math.round(w) + ' px: ' + t.textContent)
  }
  const bar = document.getElementById('tabbar').getBoundingClientRect()
  const tabs = [...document.querySelectorAll('#tabbar .tab')]
  for (const tab of tabs.filter((t) => !t.hidden)) {
    const num = tab.querySelector('.rnum')
    const edge = num ? num.getBoundingClientRect().right : tab.getBoundingClientRect().right
    const label = num ? num.closest('a').getBoundingClientRect().right : bar.right
    if (edge > bar.right + 1 || edge > label + 1) out.push('a tab is cut: ' + tab.textContent)
  }
  const hidden = tabs.filter((t) => t.hidden).length
  const more = document.querySelector('#tabbar .tab-more')
  if ((more ? more.textContent : '') !== (hidden === 0 ? '' : hidden + ' more')) out.push('hidden tabs are not counted')
  if (more && more.getBoundingClientRect().right > bar.right + 1) out.push('the more button is cut')
  for (const a of document.querySelectorAll('#side nav[aria-label="Screens"] a')) {
    const r = a.getBoundingClientRect()
    if (r.height === 0 || r.top < 0 || r.bottom > innerHeight || r.right > innerWidth) out.push('out of view: ' + a.textContent)
  }
  return out
})()`

flow('window layout', async ({ page, server }, step) => {
  for (let i = 0; i < 6; i++)
    storedTurn(server.store, 113, {
      question: `Question ${i + 1}: which caller still reads the dropped column, and what happens to it?`,
      answer:
        'The export job reads it every night, so the migration has to wait until that job is changed.',
      askedAt: Date.now() - (6 - i) * 3_600_000,
    })
  const LONG_PULL = `#/pull/${LONG_REPO}/151`
  const screens = [
    '#/',
    '#/needs-you',
    '#/needs-you/blockers',
    '#/backlog',
    '#/people',
    '#/bots',
    '#/posted/approved',
    '#/pull/acme/api/101',
    '#/activity',
    '#/usage',
    '#/memory',
    '#/settings',
  ]
  // waits for the screen's own heading, not the one the screen before left, so a slow read is never measured early
  const show = async (to: string): Promise<void> => {
    if ((await hash(page)) === to) return
    await page.eval("document.getElementById('title')?.setAttribute('data-stale', '')")
    await go(page, to, "!!document.querySelector('#title:not([data-stale])')")
  }
  for (const n of ['#/pull/acme/api/102', '#/pull/acme/api/104', LONG_PULL]) await show(n)
  for (const width of [420, 560, 700, 860, 1024, 1200, 1280, 1366, 1440, 1920]) {
    await step(`${width}: every screen fits, titles and tabs stay readable`, async () => {
      const problems: string[] = []
      for (const height of [600, 800]) {
        await page.viewport(width, height)
        for (const to of [LONG_PULL, ...screens]) {
          await show(to)
          const found = await page.eval<string[]>(LAYOUT_PROBLEMS)
          problems.push(...found.map((p) => `${height} ${to}: ${p}`))
          if (width === 420 && to === '#/settings') await page.shot(`layout-420-${height}-settings`)
        }
        await show('#/')
        await page.click('button[data-key="list-changes"]')
        const found = await page.eval<string[]>(LAYOUT_PROBLEMS)
        problems.push(...found.map((p) => `${height} Commented: ${p}`))
        await page.click('#screen button[data-list]')
      }
      assert.deepEqual(problems.slice(0, 6), [])
    })
  }

  await step(
    'at 200% zoom, in a short window and at the usual size nothing spills, is cut or turns faint',
    async () => {
      const problems: string[] = []
      const look = async (where: string): Promise<void> => {
        problems.push(...(await page.eval<string[]>(PROBLEMS)).map((p) => `${where}: ${p}`))
      }
      const every = [
        ...screens,
        LONG_PULL,
        '#/posted/comments',
        '#/posted/requested',
        '#/posted/no-findings',
        '#/posted/failed',
        '#/memory/acme/api',
      ]
      // 1280 by 800 at 200% zoom, the narrowest window at its least height, and the usual window
      for (const [width, height, zoom] of [
        [640, 400, 2],
        [420, 600, 1],
        [1280, 800, 1],
      ] as const) {
        await page.viewport(width, height, zoom)
        for (const to of every) {
          await show(to)
          await look(`${width}x${height} ${to}`)
        }
        await page.shot(`layout-zoom-${width}-memory`)
        await show('#/')
        await page.press('k', { meta: true })
        await look(`${width}x${height} the palette`)
        await page.press('Escape')
        await show('#/pull/acme/api/101')
        await page.click('button[data-action="review-again"]')
        await page.waitFor("document.getElementById('confirm').open", 'the question')
        await look(`${width}x${height} a question`)
        await page.press('Escape')
        await show('#/pull/acme/api/113')
        await page.click('#tab-ask')
        await page.waitFor("document.querySelectorAll('.ask-turn').length === 6", 'the questions')
        await look(`${width}x${height} Ask`)
      }
      assert.deepEqual(problems.slice(0, 8), [])
    },
  )

  for (const width of [420, 700, 899, 900, 1280, 1920]) {
    await step(
      `${width}: the Ask tab keeps the title, the tabs and the input in view`,
      async () => {
        await page.viewport(width, 600)
        await show('#/pull/acme/api/113')
        await page.click('#tab-ask')
        await page.waitFor("document.querySelectorAll('.ask-turn').length === 6", 'the questions')
        await page.shot(`layout-ask-${width}`)
        assert.deepEqual(
          [
            ...(await page.eval<string[]>(LAYOUT_PROBLEMS)),
            ...(await page.eval<string[]>(ASK_PROBLEMS)),
          ],
          [],
        )
        await page.click('#tab-detail')
      },
    )
  }

  const listsOpen = (): Promise<boolean> =>
    page.eval<boolean>("document.getElementById('side-lists').getClientRects().length > 0")
  const focusedOn = (): Promise<string> =>
    page.eval<string>(
      "document.activeElement.id || (document.getElementById('side-lists').contains(document.activeElement) ? 'in-lists' : document.activeElement.tagName)",
    )
  await step('a narrow window has one row of screens and the lists behind a button', async () => {
    await page.viewport(420, 600)
    await show('#/')
    const row = await page.eval<{ tops: number; side: number }>(
      `({ tops: new Set([...document.querySelectorAll('#side nav[aria-label=Screens] a, #lists-toggle')].map((e) => Math.round(e.getBoundingClientRect().top))).size, side: document.getElementById('side').getBoundingClientRect().height - document.getElementById('tabbar').getBoundingClientRect().height })`,
    )
    assert.deepEqual(row.tops, 1, 'the screens and the button are not on one row')
    // the open pull requests have a row of their own under it
    assert.ok(row.side < 56, `the row is ${row.side} px high`)
    assert.equal(await listsOpen(), false)
    const needs = await page.eval<string>(
      'document.querySelector(\'#side-lists [data-key="side-needs"] .n\').textContent',
    )
    assert.equal(await page.text('#lists-count'), needs)
    assert.ok(
      (await page.eval<string>("document.getElementById('lists-toggle').textContent")).includes(
        `${needs} need you`,
      ),
    )
  })
  await step('the button says "1 needs you" for one pull request', async () => {
    await page.eval(`(() => {
      window.realFetch = window.fetch
      window.fetch = async (...args) => {
        const reply = await window.realFetch(...args)
        if (!String(args[0]).includes('/inbox')) return reply
        const inbox = await reply.json()
        return new Response(JSON.stringify({ ...inbox, truncated: false, needsYou: inbox.needsYou.slice(0, 1) }), reply)
      }
    })()`)
    await page.click('#refresh')
    await page.waitFor(
      "document.getElementById('lists-count').textContent === '1'",
      'one to need you',
    )
    assert.equal(
      await page.eval("document.getElementById('lists-count-words').textContent"),
      ', 1 needs you',
    )
    await page.eval('window.fetch = window.realFetch')
    await page.click('#refresh')
    await page.waitFor(
      "document.getElementById('lists-count').textContent !== '1'",
      'the real count',
    )
  })
  await step('the search button keeps its name when only the shortcut shows', async () => {
    assert.equal(
      await page.eval("document.querySelector('#search span').getClientRects().length"),
      0,
    )
    assert.equal(
      await page.eval("document.getElementById('search').getAttribute('aria-label')"),
      'Jump to a pull request or run a command',
    )
  })
  await step('on a narrow window the reference of a Home row sits under its title', async () => {
    await page.viewport(700, 800)
    await show('#/')
    const off = await page.eval<number>(
      `(() => { const row = document.querySelector('#screen .hm-row:has(.hm-who)'); return Math.round(row.querySelector('.row-sub').getBoundingClientRect().left - row.querySelector('.row-title').getBoundingClientRect().left) })()`,
    )
    assert.equal(off, 0)
    await page.viewport(420, 600)
  })
  await step('the button opens the lists and focus goes in; Escape gives it back', async () => {
    await page.eval("document.getElementById('lists-toggle').focus()")
    await page.press('Enter')
    assert.equal(await listsOpen(), true)
    assert.equal(await focusedOn(), 'in-lists')
    assert.equal(
      await page.eval("document.getElementById('lists-toggle').getAttribute('aria-expanded')"),
      'true',
    )
    assert.ok(
      await page.eval<boolean>(
        "document.getElementById('side-lists').getBoundingClientRect().bottom <= innerHeight",
      ),
      'the lists run past the window',
    )
    await page.shot('layout-420-lists-open')
    await page.press('Escape')
    assert.equal(await listsOpen(), false)
    assert.equal(await focusedOn(), 'lists-toggle')
  })
  await step('a click outside closes them, and a choice closes them', async () => {
    await page.click('#lists-toggle')
    await page.click('#statusbar')
    assert.equal(await listsOpen(), false)
    assert.equal(await focusedOn(), 'lists-toggle')
    await page.click('#lists-toggle')
    await page.click('#side-lists [data-key="side-backlog"]')
    await page.waitFor(title('Backlog'), 'the Backlog')
    assert.equal(await listsOpen(), false)
    assert.equal(await focusedOn(), 'title')
    await page.click('#lists-toggle')
    await page.click('#side-lists [data-key="side-backlog"]')
    assert.equal(await listsOpen(), false)
    assert.equal(await focusedOn(), 'lists-toggle')
  })
  // open or shut as the button says it, since a wide window shows the lists either way
  const expanded = (): Promise<string> =>
    page.eval<string>("document.getElementById('lists-toggle').getAttribute('aria-expanded')")
  const openLists = async (): Promise<void> => {
    await page.viewport(420, 600)
    await show('#/')
    await page.click('#lists-toggle')
    assert.equal(await listsOpen(), true)
  }
  await step('tabbing past the last link closes the lists', async () => {
    await openLists()
    await page.eval("[...document.querySelectorAll('#side-lists a')].at(-1).focus()")
    assert.equal(await listsOpen(), true)
    await page.press('Tab')
    assert.equal(await listsOpen(), false)
  })
  await step('going back while the lists are open closes them', async () => {
    await show('#/backlog')
    await openLists()
    // focus is nowhere, as after a press on the row itself, so only the change of address can close them
    await page.eval('document.activeElement.blur()')
    assert.equal(await listsOpen(), true)
    await page.eval('history.back()')
    await page.waitFor(title('Backlog'), 'the Backlog')
    assert.equal(await listsOpen(), false)
  })
  await step(
    'widening the window shuts the lists, so they are shut when it narrows again',
    async () => {
      await openLists()
      await page.viewport(1280, 800)
      assert.equal(await expanded(), 'false')
      await page.viewport(420, 600)
      assert.equal(await listsOpen(), false)
    },
  )
  await step('narrowing while a list link has focus leaves focus on the button', async () => {
    await page.viewport(1280, 800)
    await show('#/')
    await page.eval("document.querySelector('#side-lists a').focus()")
    await page.viewport(420, 600)
    assert.equal(await focusedOn(), 'lists-toggle')
  })
  await step('under a banner and a notice the open lists end above the status bar', async () => {
    await openLists()
    await page.eval(`(() => {
      for (const [id, words] of [['banner', 'Could not reach PRowlet. What is shown was read a while ago.'], ['notice', 'Refreshed.']]) {
        const el = document.getElementById(id)
        el.textContent = words
        el.hidden = false
      }
    })()`)
    const box = await page.eval<{ under: number; over: number }>(`(() => {
      const lists = document.getElementById('side-lists').getBoundingClientRect()
      return {
        under: Math.round(lists.top - document.getElementById('side').getBoundingClientRect().bottom),
        over: Math.round(lists.bottom - document.getElementById('statusbar').getBoundingClientRect().top),
      }
    })()`)
    await page.shot('layout-420-lists-banner')
    assert.ok(Math.abs(box.under) <= 1, `the lists start ${box.under} px from the row`)
    assert.ok(box.over <= 0, `the lists cover ${box.over} px of the status bar`)
    await page.eval(
      "for (const id of ['banner', 'notice']) document.getElementById(id).hidden = true",
    )
    await page.press('Escape')
  })
  await step('a short sidebar keeps the screens in view and scrolls only the lists', async () => {
    await page.viewport(1280, 600)
    await show('#/pull/acme/api/101')
    await page.eval("document.getElementById('side-lists').scrollTop = 9999")
    const seen = await page.eval<{ scrolled: number; home: number; page: number }>(
      `({ scrolled: document.getElementById('side-lists').scrollTop, home: document.querySelector('#side nav[aria-label="Screens"] a').getBoundingClientRect().top, page: document.documentElement.scrollTop })`,
    )
    assert.ok(seen.scrolled > 0, 'the lists do not scroll')
    assert.ok(seen.home >= 0 && seen.page === 0, `Home is at ${seen.home}`)
  })
  await step(
    'a group row is the reference line, the title, the counts with the author, and the finding',
    async () => {
      await page.viewport(1280, 800)
      await show('#/needs-you/blockers')
      const lines = await page.eval<Record<string, number>>(`(() => {
      const row = document.querySelector('#screen .lrow.grow-row')
      const box = (s) => row.querySelector(s).getBoundingClientRect()
      const mid = (s) => Math.round(box(s).top + box(s).height / 2)
      return { ref: mid('.repo'), when: mid('.when'), menu: mid('summary'), title: mid('.ttl'), counts: mid('.sevs'), who: mid('.who'), height: Math.round(row.getBoundingClientRect().height) }
    })()`)
      const near = (a: number, b: number): boolean => Math.abs(a - b) <= 2
      assert.ok(
        near(lines['ref']!, lines['when']!) && near(lines['ref']!, lines['menu']!),
        JSON.stringify(lines),
      )
      assert.ok(near(lines['counts']!, lines['who']!), JSON.stringify(lines))
      assert.ok(
        lines['title']! > lines['ref']! && lines['counts']! > lines['title']!,
        JSON.stringify(lines),
      )
      assert.ok(lines['height']! <= 130, `a row is ${lines['height']} px high`)
    },
  )
  await step('View all stays on the first line of the list tabs, five tabs or six', async () => {
    for (const width of [1200, 1280, 1366, 1440, 1920]) {
      await page.viewport(width, 800)
      await show('#/')
      await page.click('button[data-key="list-needs"]')
      for (const six of [false, true]) {
        const seen = await page.eval<{ lines: number; off: number; right: number }>(`(() => {
          const strip = document.querySelector('.hm-tabs .track-tabs')
          const own = strip.querySelector('[data-list="requested"]')
          const counts = [...strip.querySelectorAll('.count')]
          const before = counts.map((c) => c.textContent)
          let added = null
          if (${six} && !own) {
            added = strip.lastElementChild.cloneNode(true)
            added.firstChild.textContent = 'Changes asked'
            strip.append(added)
          }
          if (!${six} && own) own.style.display = 'none'
          const tabs = [...strip.querySelectorAll('.track-tab')].filter((t) => t.getClientRects().length > 0)
          for (const t of tabs) { const c = t.querySelector('.count'); if (c) c.textContent = '88' }
          const tops = tabs.map((t) => Math.round(t.getBoundingClientRect().top))
          const link = document.querySelector('.hm-view-all').getBoundingClientRect()
          const first = tabs[0].getBoundingClientRect()
          const panel = strip.parentElement.getBoundingClientRect()
          const out = {
            lines: new Set(tops).size,
            off: link.top < first.bottom && link.bottom > first.top ? 0 : Math.round(link.top - first.top),
            right: Math.round(panel.right - link.right),
          }
          added?.remove()
          if (own) own.style.display = ''
          counts.forEach((c, i) => (c.textContent = before[i]))
          return out
        })()`)
        const at = `${width}, ${six ? 'six' : 'five'} tabs: ${JSON.stringify(seen)}`
        assert.equal(seen.off, 0, at)
        assert.ok(seen.right <= 17, at)
        assert.ok(seen.lines <= (six && width < 1920 ? 2 : 1), at)
      }
    }
  })
  await step('a severity heading has room above the line under it', async () => {
    await show('#/pull/acme/api/101')
    const pad = await page.eval<{ top: string; bottom: string }>(
      `(() => { const s = getComputedStyle(document.querySelector('.sev-group > .group-head')); return { top: s.paddingTop, bottom: s.paddingBottom } })()`,
    )
    assert.deepEqual(pad, { top: '10px', bottom: '10px' })
    await page.eval("document.querySelector('.sev-group').scrollIntoView({ block: 'center' })")
  })
  await step('the palette tells its pull requests apart at 420', async () => {
    await page.viewport(420, 800)
    await show('#/')
    await page.click('#search')
    await page.waitFor('document.getElementById("palette").open', 'the palette')
    const bad = await page.eval<string[]>(
      `[...document.querySelectorAll('#palette-list .palette-item .mono ~ .palette-title')].filter((t) => t.getBoundingClientRect().width < 120 || t.scrollWidth > t.clientWidth + 1).map((t) => t.textContent)`,
    )
    assert.deepEqual(bad, [])
  })
  await step('the state words beside the owl show whole', async () => {
    await page.press('Escape')
    const words = [
      // the words a narrow window shows beside the owl, longest first
      'PRowlet cannot be reached',
      'Waits for Claude',
      'Trying again',
    ]
    const bad: string[] = []
    for (const width of [420, 560, 700, 1024, 1440]) {
      await page.viewport(width, 800)
      for (const word of words) {
        const fits = await page.eval<boolean>(`(() => {
          const el = document.getElementById('owl-word')
          const before = el.textContent
          el.textContent = ${JSON.stringify(word)}
          // a narrow window shows the word only in a state that is not all in order
          document.getElementById('owl').dataset.state = 'unknown'
          const bar = document.querySelector('.brand').getBoundingClientRect()
          const r = el.getBoundingClientRect()
          const ok = el.scrollWidth <= el.clientWidth + 1 && r.top >= bar.top && r.bottom <= bar.bottom && document.getElementById('refresh').getBoundingClientRect().right <= innerWidth
          if (!${width === 420 && word === words[0]}) el.textContent = before
          return ok
        })()`)
        if (!fits) bad.push(`${width}: ${word}`)
        if (width === 420 && word === words[0]) {
          await page.shot('layout-420-owl-words')
          await page.eval("document.getElementById('owl-word').textContent = ''")
        }
      }
    }
    assert.deepEqual(bad, [])
    await page.viewport(1280)
  })
})

// The last flows before the session ends: they add rows of their own and leave the store changed.

flow('bots', async ({ page, server }, step) => {
  await step('opens from the sidebar, and says so when no bot has asked', async () => {
    await go(page, '#/', title('Home'))
    await page.clickText('#side-lists a', 'Bots')
    await page.waitFor(title('Bots'), 'the Bots screen')
    assert.equal(await hash(page), '#/bots')
    await has(page, 'No pull request from a bot in the repositories PRowlet watches')
  })
  await step('lists the pull requests from bots with their links', async () => {
    const now = Date.now()
    const skipped = (repo: string, number: number, age: number): void => {
      server.store.saveCheck({
        repo,
        number,
        seenUpdatedAt: new Date(now - age).toISOString(),
        verdict: 'skipped',
        reason: 'bot_author',
        baseline: false,
        checkedAt: now - age,
        fingerprint: null,
        detail: null,
      })
    }
    skipped('acme/api', 901, 5 * MIN)
    skipped('acme/web', 902, 90 * MIN)
    skipped(LONG_REPO, 903, 3000 * MIN)
    await page.click('#refresh')
    await page.waitFor(
      'document.querySelectorAll("#screen tr.lrow.botrow").length === 3',
      'the rows',
    )
    await has(page, 'PRowlet does not review these')
    await has(page, 'a bot opened it')
    assert.equal(
      await page.eval('document.querySelector("#screen tr.lrow.botrow a").href'),
      'https://github.com/acme/api/pull/901',
    )
  })
  for (const width of [700, 1024, 1440, 1920]) {
    await step(`${width}: the list fits`, async () => {
      await page.viewport(width, 900)
      await sleep(150)
      await fits(page)
    })
  }
})

flow('people', async ({ page, server }, step) => {
  const groups = (): Promise<string[]> =>
    page.eval<string[]>(
      '[...document.querySelectorAll("#screen .agroup .lgroup-name")].map((e) => e.textContent)',
    )
  await step('opens from the sidebar with a group per author, the old address too', async () => {
    await go(page, '#/', title('Home'))
    await page.clickText('#side-lists a', 'People')
    await page.waitFor(title('People'), 'the People screen')
    assert.equal(await hash(page), '#/people')
    assert.ok((await groups()).includes('sam-r'))
    await go(page, '#/next/people', title('People'))
    await page.waitFor('document.querySelector("#screen .agroup") !== null', 'the groups')
    assert.equal(
      await page.eval('document.querySelector("#side-lists [data-key=side-people]").ariaCurrent'),
      'page',
    )
  })
  await step('a chip shows one author', async () => {
    await page.click('button[data-key="chip-author:sam-r"]')
    assert.deepEqual(await groups(), ['sam-r'])
    await page.click('button[data-key="show-all"]')
    assert.ok((await groups()).length > 1)
    assert.equal(await page.eval('document.activeElement.id'), 'title', 'focus is not lost')
    await go(page, '#/needs-you', title('Needs you'))
    await page.click('button[data-key="chip-repo:acme/web"]')
    await page.click('button[data-key="show-all"]')
    assert.equal(await page.eval('document.activeElement.id'), 'title', 'focus is not lost')
    await go(page, '#/people', title('People'))
  })
  await step('a row menu dismisses its pull request after asking', async () => {
    const rows = (): Promise<number> => page.count('#screen .agroup tr.lrow')
    const before = await rows()
    await page.click('#screen .agroup tr.lrow details.row-menu summary')
    await page.click('#screen .agroup tr.lrow details[open] button[data-action="dismiss"]')
    await confirmAndWait(page)
    await page.waitFor(
      `document.querySelectorAll('#screen .agroup tr.lrow').length === ${before - 1}`,
      'the row to leave',
    )
  })

  await step('a long name, 100 pull requests of one author and 100 authors', async () => {
    const now = Date.now()
    const waiting = (number: number, author: string, title: string): void => {
      server.store.saveCheck(
        {
          repo: 'acme/api',
          number,
          seenUpdatedAt: null,
          verdict: 'accepted',
          reason: null,
          baseline: false,
          checkedAt: now - 60 * MIN,
          fingerprint: null,
          detail: null,
        },
        {
          repo: 'acme/api',
          number,
          headSha: headOf(number),
          baseSha: headOf(1),
          baseRef: 'main',
          title,
          author,
          via: 'user',
          state: 'backlog',
          source: 'notification',
        },
      )
      const id = server.store.raiseNotification({
        kind: 'needs_you',
        jobId: null,
        repo: 'acme/api',
        number,
        headSha: headOf(number),
        title,
        summary: null,
        counts: null,
        reviewId: null,
        condition: null,
        episode: null,
        dry: false,
        createdAt: now - number * MIN,
      })
      assert.notEqual(id, null)
      server.store.markSent(id as number, now - number * MIN)
    }
    for (let i = 0; i < 100; i++) waiting(2000 + i, 'prolific-dev', `Change number ${i}`)
    for (let i = 0; i < 100; i++) waiting(3000 + i, `dev-${i}`, `One change by author ${i}`)
    const long = 'an-author-with-a-very-long-login-name-of-39'
    for (let i = 0; i < 101; i++)
      waiting(4000 + i, long, i === 0 ? '' : `Long ${'word '.repeat(30)}`)
    await page.click('#refresh')
    await page.waitFor('document.querySelectorAll("#screen .agroup").length > 100', 'the groups')
    assert.deepEqual((await groups()).slice(0, 2), [long, 'prolific-dev'])
  })
  for (const width of [700, 1024, 1440, 1920]) {
    await step(`${width}: the list fits`, async () => {
      await page.viewport(width, 900)
      await page.eval('document.querySelector("main").scrollTo(0, 0); window.scrollTo(0, 0)')
      await sleep(200)
      await fits(page)
    })
  }
  await step('a list cut at 1000 says so', async () => {
    const now = Date.now()
    for (let i = 0; i < 1000; i++) {
      const id = server.store.raiseNotification({
        kind: 'needs_you',
        jobId: null,
        repo: 'acme/web',
        number: 5000 + i,
        headSha: headOf(5000 + i),
        title: `Older change ${i}`,
        summary: null,
        counts: null,
        reviewId: null,
        condition: null,
        episode: null,
        dry: false,
        createdAt: now - 60 * MIN,
      })
      server.store.markSent(id as number, now - 60 * MIN)
    }
    await page.viewport(1440, 900)
    await page.click('#refresh')
    await page.waitFor(
      'document.getElementById("screen").innerText.includes("only the newest 1000")',
      'the cut notice',
    )
    await has(page, 'Only the 500 that have waited longest are listed')
    await fits(page)
  })
  await step('nothing waiting says so, and leads to Bots', async () => {
    const now = Date.now()
    for (let pass = 0; pass < 5; pass++)
      for (const n of server.store.listInboxCandidates(1000)) {
        if (n.notifiedAt === null) server.store.markHandled(n.id, now)
        server.store.markTouched(n.id, now)
      }
    await page.viewport(1280)
    await page.click('#refresh')
    await page.waitFor(
      'document.getElementById("screen").innerText.includes("Nothing needs you right now")',
      'the empty list',
    )
    await page.shot('people-empty')
    await page.click('#screen a[data-key="to-bots"]')
    await page.waitFor(title('Bots'), 'the Bots screen')
  })
})

flow('several reviews at once', async ({ page, server }, step) => {
  const now = Date.now()
  const long = 'Keep the retry budget of the upload client across restarts of the whole worker'
  server.atOnce(2)
  for (const n of [901, 902, 903])
    server.store.saveCheck(checkFor(n, now), jobFor(n, 'queued', long))
  await step('at the narrowest width, what runs and why the next one waits', async () => {
    while (server.store.listJobs(['reviewing']).length < 2) server.store.claimNext(now)
    await page.viewport(700)
    await go(page, '#/', title('Home'))
    await page.click('#refresh')
    await page.waitFor(
      "document.getElementById('screen').innerText.includes('waits for a free place')",
      'the reason a queued review waits',
    )
    await has(page, 'the passes in progress are not shown')
    await has(page, 'up to 2 at once')
    await fits(page)
    await page.shot('at-once-home-700')
    // a narrow status bar drops the queue, so the count is read at full width
    await page.viewport(1280)
    await page.waitFor(
      "document.getElementById('statusbar').innerText.includes('2 of 2 reviewing')",
      'the count of the places',
    )
    await page.viewport(700)
  })
  await step('Settings has the number', async () => {
    await go(page, '#/settings', title('Settings'))
    await has(page, 'Reviews at once')
    await fits(page)
  })
  server.atOnce(1)
})

/** A check and a job for a pull request a flow adds by itself. */
const checkFor = (n: number, now: number): Parameters<WatchStore['saveCheck']>[0] => ({
  repo: 'acme/api',
  number: n,
  seenUpdatedAt: null,
  verdict: 'accepted',
  reason: null,
  baseline: false,
  checkedAt: now,
  fingerprint: null,
  detail: null,
})
const jobFor = (
  n: number,
  state: 'queued' | 'backlog',
  title: string,
): NonNullable<Parameters<WatchStore['saveCheck']>[1]> => ({
  repo: 'acme/api',
  number: n,
  headSha: headOf(n),
  baseSha: headOf(1),
  baseRef: 'main',
  title,
  author: 'sam-r',
  via: 'user',
  state,
  source: 'notification',
})

// Runs late: it adds a long Backlog and a failed job, which no other flow's counts expect.
flow(
  'window truth',
  async ({ page, server }, step) => {
    const bar = (): Promise<string> => page.text('#statusbar')
    const banner = (): Promise<string> =>
      page.eval<string>(
        "document.getElementById('banner').hidden ? '' : document.getElementById('banner').innerText",
      )
    const screenSays = async (words: string): Promise<void> => {
      await page.waitFor(
        `document.getElementById('screen').innerText.toLowerCase().includes(${JSON.stringify(words.toLowerCase())})`,
        `the screen to say ${words}`,
        20_000,
      )
    }
    const dialogShut = (): Promise<boolean> =>
      page.eval<boolean>(
        "!document.getElementById('confirm').open && !document.getElementById('palette').open",
      )
    // each step starts from a service that answers and a page freshly loaded, so one that fails leaves the next alone
    const fresh = async (): Promise<void> => {
      server.failWith(null)
      server.stopService(false)
      await server.stopListening()
      await server.startListening()
      await page.goto('about:blank')
      await page.goto(`${server.url}/`)
      await page.waitFor(title('Home'), 'Home')
    }
    /** A pull request left to the owner because it was too big: a fixed cause, so a new review ends the same way. */
    const tooBig = (n: number, name: string): void => {
      const now = Date.now()
      server.store.saveCheck(checkFor(n, now), jobFor(n, 'queued', name))
      const others: number[] = []
      let claimed = server.store.claimNext(now)
      while (claimed !== undefined && claimed.number !== n) {
        others.push(claimed.id)
        claimed = server.store.claimNext(now)
      }
      assert.ok(claimed, 'the job was not claimed')
      server.store.releaseClaim(
        claimed.id,
        now,
        engineReason('too-big'),
        1,
        tooBigNotification({ ...claimed, jobId: claimed.id }, now, false),
      )
      for (const id of others) server.store.requeue(id, now)
    }
    await go(page, '#/', title('Home'))

    await step('a stopped service: nothing is said to be reviewing', async () => {
      server.stopService(true)
      await page.waitFor(
        "document.getElementById('statusbar').innerText.includes('Stopped')",
        'the stopped word',
        20_000,
      )
      await page.click('#refresh')
      await screenSays('PRowlet is not running')
      // however many reviews the flows before left running: all of them are said to be cut off
      const cut = server.store.listJobs(['reviewing']).length
      assert.ok(cut > 0)
      assert.match(await bar(), new RegExp(`0 reviewing, ${cut} interrupted`))
      assert.doesNotMatch(await bar(), /reviewing since/)
      await page.waitFor(
        `document.getElementById('now-h')?.innerText.toLowerCase() === 'interrupted'`,
        'the Interrupted panel',
      )
      // the job PRowlet was stopped in has no running time; only the queued rows below say how long ago
      assert.equal(await page.count('section[aria-labelledby="now-h"] > ul .when'), 0)
      await screenSays('Next in line. PRowlet is not running.')
      await screenSays('If it does not come back, run prowlet status in a terminal')
      assert.doesNotMatch(await page.text('#screen'), /prowlet start/)
      await page.shot('truth-stopped-home')
      await page.click('button[data-key="copy-status"]')
      await page.waitFor(
        "/copied|could not copy/i.test(document.getElementById('notice').innerText)",
        'the answer of the copy button',
      )
      await go(page, '#/pull/acme/web/131', title('Add a dark theme'))
      await screenSays('Interrupted')
      assert.doesNotMatch(await page.text('#screen'), /reviewing now/i)
      await page.shot('truth-stopped-pull')
      await go(page, '#/backlog', title('Backlog'))
      await screenSays('nothing starts until')
      server.stopService(false)
      await page.waitFor(
        "/Running|Needs you/.test(document.getElementById('statusbar').innerText)",
        'the running word',
        20_000,
      )
    })

    await step('a service that stops answering: nothing is said to be under way now', async () => {
      await fresh()
      const gone = async (): Promise<void> => {
        await server.stopListening()
        await page.waitFor(
          "!document.getElementById('banner').hidden",
          'the banner of a lost service',
          30_000,
        )
      }
      const sentence = 'If it does not come back, run prowlet status in a terminal.'
      await gone()
      assert.match(await bar(), /Not reachable/)
      assert.match(
        await bar(),
        new RegExp(`${server.store.listJobs(['reviewing']).length} reviewing when last read`),
      )
      assert.doesNotMatch(await bar(), /reviewing since/)
      assert.equal(
        (await page.text('#now-h')).toLowerCase(),
        'reviewing when last read',
        'the panel still says now',
      )
      assert.equal(await page.count('section[aria-labelledby="now-h"] > ul .when'), 0)
      assert.match(await banner(), /figures shown are from before that, read at \d/)
      assert.ok((await banner()).includes(sentence), await banner())
      await page.shot('truth-unreachable-home')
      await page.click('#banner button[data-copy="status"]')
      await page.waitFor(
        "/copied|could not copy/i.test(document.getElementById('notice').innerText)",
        'the answer of the copy button',
      )
      await server.startListening()
      await page.waitFor("document.getElementById('banner').hidden", 'contact again', 30_000)
      await page.waitFor(
        "document.getElementById('now-h')?.innerText.toLowerCase() === 'reviewing now'",
        'the panel after contact',
        20_000,
      )
      await go(page, '#/pull/acme/web/131', title('Add a dark theme'))
      await gone()
      await screenSays('Reviewing when last read')
      assert.doesNotMatch(await page.text('#screen'), /reviewing now/i)
      await page.shot('truth-unreachable-pull')
      await server.startListening()
    })

    await step('a typed reason is kept when the address changes', async () => {
      await fresh()
      await go(page, '#/', title('Home'))
      await go(page, '#/pull/acme/api/101', title('Add retry to the uploader'))
      const reason = 'a long typed reason'
      for (const action of ['dismiss-finding', 'remember']) {
        const button =
          action === 'remember'
            ? 'button[data-remember]'
            : 'button[data-action="dismiss-finding"]:not([data-remember])'
        await page.click(button)
        await page.waitFor("document.getElementById('confirm').open", 'the reason dialog')
        await page.eval(`document.getElementById('confirm-reason').value = '${reason} ${action}'`)
        await page.eval('history.back()')
        await page.waitFor(title('Home'), 'Home')
        await page.eval('history.forward()')
        await page.waitFor(title('Add retry to the uploader'), 'the pull request again')
        await page.click(button)
        await page.waitFor("document.getElementById('confirm').open", 'the reason dialog again')
        assert.equal(
          await page.eval("document.getElementById('confirm-reason').value"),
          `${reason} ${action}`,
        )
        await page.shot(`truth-kept-reason-${action}`)
        await page.click('#confirm-no')
      }
    })

    await step('at 700 wide, Back keeps the place in a long list', async () => {
      await fresh()
      const now = Date.now()
      for (let n = 1000; n < 1150; n++)
        server.store.saveCheck(checkFor(n, now), jobFor(n, 'backlog', `Backlog entry number ${n}`))
      await page.viewport(700)
      try {
        const where =
          'Math.round(document.scrollingElement.scrollTop + document.getElementById("screen").scrollTop)'
        await go(page, '#/backlog', title('Backlog'))
        await page.click('#refresh')
        await page.waitFor(
          "document.querySelectorAll('#screen .lrow').length > 150",
          'the long list',
        )
        await page.eval(
          "document.getElementById('screen').scrollTop = 1500; document.scrollingElement.scrollTop = 1500",
        )
        const left = await page.eval<number>(where)
        assert.ok(left > 1000, `the list did not scroll: ${left}`)
        // whichever pull request is there: other flows leave rows of their own in the Backlog
        await page.eval(`document.querySelectorAll('#screen .lrow a[href^="#/pull/"]')[40].click()`)
        await page.waitFor("location.hash.startsWith('#/pull/')", 'the pull request')
        await page.waitFor(ON_A_PULL, 'the pull request page')
        await sleep(300)
        await page.eval('history.back()')
        await page.waitFor(title('Backlog'), 'the Backlog again')
        await sleep(300)
        assert.equal(await page.eval(where), left)
        await page.shot('truth-narrow-back')
      } finally {
        await page.viewport(1280)
      }
    })

    await step('"N more in this group" is a link to the group', async () => {
      await fresh()
      // up to ten waiting items are all listed, so a group leaves some out only above that
      for (let n = 1600; n < 1612; n++) tooBig(n, `Rewrite every module, part ${n}`)
      await page.click('#refresh')
      await page.click('button[data-key="list-needs"]')
      await screenSays('too big to review in full')
      const groups = await page.eval<string[]>(
        `[...document.querySelectorAll('button[data-group]')].map((b) => b.dataset.group)`,
      )
      let href: string | null = null
      for (const key of groups) {
        const open = await page.eval<boolean>(
          `document.querySelector('button[data-group="${key}"]').getAttribute('aria-expanded') === 'true'`,
        )
        if (!open) await page.click(`button[data-group="${key}"]`)
        href = await page.eval<string | null>(
          `document.querySelector('#grp-${key} .grp-more a')?.getAttribute('href') ?? null`,
        )
        if (href !== null) {
          assert.equal(href, `#/needs-you/${key}`)
          await page.shot('truth-more-in-group')
          await page.click(`#grp-${key} .grp-more a`)
          break
        }
      }
      assert.ok(href, 'no group has a link for the rows it does not show')
      await page.waitFor(`location.hash === ${JSON.stringify(href)}`, 'the group page')
    })

    await step(
      'a click while unreachable says what could not be read, and Retry reads it',
      async () => {
        await fresh()
        await go(page, '#/', title('Home'))
        await server.stopListening()
        await page.click('a[data-key="nav-usage"]')
        await page.waitFor(title('Cannot read Usage'), 'the cannot-read screen')
        assert.equal(await page.eval('document.title'), 'Usage - PRowlet')
        assert.equal(
          await page.eval(
            'document.querySelector("#side nav[aria-label=Screens] a[aria-current=page]").dataset.screen',
          ),
          'usage',
        )
        await screenSays('could not be reached')
        assert.match(await banner(), /Could not reach PRowlet since \d{1,2}:\d\d\s?[AP]M\./)
        await page.shot('truth-unreachable-usage')
        await go(page, '#/pull/acme/api/101', title('Cannot read acme/api #101'))
        await server.startListening()
        await page.click('button[data-key="retry"]')
        await page.waitFor(title('Add retry to the uploader'), 'the pull request after Retry')
      },
    )

    await step('an error on the first load does not stay on Loading', async () => {
      await fresh()
      await go(page, '#/', title('Home'))
      server.failWith(500)
      await page.eval('location.reload()')
      await page.waitFor(title('Cannot read Home'), 'the cannot-read screen on first load')
      assert.match(await banner(), /answered with an error/)
      assert.doesNotMatch(await banner(), /figures/)
      await screenSays('If this stays, run prowlet status in the terminal.')
      assert.doesNotMatch(await page.text('#screen'), /Loading/)
      await page.shot('truth-first-load-error')
      server.failWith(null)
      await page.click('button[data-key="retry"]')
      await page.waitFor(title('Home'), 'Home after Retry')
      await screenSays('Ended today')
    })

    await step('Back from a pull request keeps the place in a 150-row list', async () => {
      await fresh()
      const now = Date.now()
      for (let n = 1000; n < 1150; n++)
        server.store.saveCheck(checkFor(n, now), jobFor(n, 'backlog', `Backlog entry number ${n}`))
      await go(page, '#/backlog', title('Backlog'))
      await page.click('#refresh')
      await page.waitFor("document.querySelectorAll('#screen .lrow').length > 150", 'the long list')
      await page.eval(`${ROWS_SCROLLER}.scrollTop = 1500`)
      await page.eval(
        `[...document.querySelectorAll('#screen a.repo, #screen .lrow a[href^="#/pull/"]')].find((a) => a.getBoundingClientRect().top > 200).click()`,
      )
      await page.waitFor("location.hash.startsWith('#/pull/')", 'the pull request')
      await page.waitFor(ON_A_PULL, 'the pull request page')
      await sleep(300)
      await page.eval('history.back()')
      await page.waitFor(title('Backlog'), 'the Backlog again')
      await sleep(300)
      assert.equal(await page.eval(`${ROWS_SCROLLER}.scrollTop`), 1500)
    })

    await step('a click opens a list at the top, though it was left further down', async () => {
      await fresh()
      await go(page, '#/backlog', title('Backlog'))
      await page.waitFor("document.querySelectorAll('#screen .lrow').length > 150", 'the long list')
      await page.eval(`${ROWS_SCROLLER}.scrollTop = 1500`)
      await page.click('a[data-key="nav-home"]')
      await page.waitFor(title('Home'), 'Home')
      await page.eval(`document.querySelector('a[href="#/backlog"]').click()`)
      await page.waitFor(title('Backlog'), 'the Backlog again')
      await sleep(300)
      assert.equal(await page.eval(`${ROWS_SCROLLER}.scrollTop`), 0)
      // and Back then Forward bring back where each was
      await page.eval(`${ROWS_SCROLLER}.scrollTop = 700`)
      await page.eval('history.back()')
      await page.waitFor(title('Home'), 'Home by Back')
      await page.eval('history.forward()')
      await page.waitFor(title('Backlog'), 'the Backlog by Forward')
      await sleep(300)
      assert.equal(await page.eval(`${ROWS_SCROLLER}.scrollTop`), 700)
    })

    await step('a dialog or the palette closes when the address changes', async () => {
      await fresh()
      await go(page, '#/', title('Home'))
      await go(page, '#/pull/acme/api/101', title('Add retry to the uploader'))
      await page.click('button[data-key="review-pull"]')
      await page.waitFor("document.getElementById('confirm').open", 'the confirmation')
      await page.eval('history.back()')
      await page.waitFor(title('Home'), 'Home')
      assert.ok(await dialogShut(), 'the confirmation stayed over another page')
      await page.click('#search')
      await page.eval("location.hash = '#/usage'")
      await page.waitFor(title('Usage'), 'Usage')
      assert.ok(await dialogShut(), 'the palette stayed over another page')
    })

    await step(
      'Review again after a stop with a fixed cause says to expect the same stop',
      async () => {
        await fresh()
        const n = 1510
        tooBig(n, 'Rewrite every module')
        await go(page, `#/pull/acme/api/${n}`, title('Rewrite every module'))
        await screenSays('expect the same stop')
        assert.doesNotMatch(await page.text('#screen'), /tries it again/)
        await page.click('button[data-key="review-pull"]')
        await page.waitFor("document.getElementById('confirm').open", 'the confirmation')
        assert.match(await page.text('#confirm'), /expect the same stop, unless/)
        await page.shot('truth-review-again-same-stop')
        await page.click('#confirm-no')
      },
    )

    await step('localhost answers a page that says to run prowlet open', async () => {
      await fresh()
      const home = `${server.url}/`
      await page.goto(`http://localhost:${server.port}/`)
      await page.waitFor("document.body.innerText.includes('prowlet open')", 'the words', 8000)
      assert.equal(await page.count('script'), 0)
      assert.ok(!(await page.text('body')).includes('{'), 'bare JSON')
      await page.shot('truth-localhost')
      await page.goto(home)
      await page.waitFor("document.getElementById('statusbar')?.innerText.length > 5", 'the window')
    })
  },
  true,
)

flow(
  'connection and session',
  async ({ page, server }, step) => {
    await go(page, '#/', title('Home'))
    const banner = (): Promise<string> =>
      page.eval<string>(
        "document.getElementById('banner').hidden ? '' : document.getElementById('banner').innerText",
      )
    await step(
      'a lost connection shows the banner, and it clears when the service returns',
      async () => {
        await server.stopListening()
        await page.click('#refresh')
        await page.waitFor("!document.getElementById('banner').hidden", 'the banner')
        assert.match(await banner(), /reach/i)
        assert.equal(await page.text('#owl-word'), 'PRowlet cannot be reached')
        await server.startListening()
        await page.click('#refresh')
        await page.waitFor("document.getElementById('banner').hidden", 'the banner to clear')
        await page.waitFor(
          "document.getElementById('owl-word').innerText.trim() !== 'PRowlet cannot be reached'",
          'the owl',
        )
      },
    )
    await step('an error reply says the service answered with an error', async () => {
      server.failWith(500)
      await page.click('#refresh')
      await page.waitFor("!document.getElementById('banner').hidden", 'the banner')
      assert.match(await banner(), /answered with an error/)
      server.failWith(null)
      await page.click('#refresh')
      await page.waitFor("document.getElementById('banner').hidden", 'the banner to clear')
    })
    const signedOut = "document.body.dataset.signedOut === 'true'"
    const shownAgain = 'document.dispatchEvent(new Event("visibilitychange"))'
    await step('a session unused for 3 days still works when the window is shown', async () => {
      await go(page, '#/', title('Home'))
      const aged = server.agedSession(3 * 24 * 60 * MIN)
      await page.send('Network.setCookie', {
        name: SESSION_COOKIE,
        value: aged,
        url: server.url,
        httpOnly: true,
        sameSite: 'Strict',
      })
      await page.eval(shownAgain)
      const session = async (): Promise<string> => {
        const { cookies } = (await page.send('Network.getCookies', { urls: [server.url] })) as {
          cookies: { name: string; value: string }[]
        }
        return cookies.find((c) => c.name === SESSION_COOKIE)?.value ?? ''
      }
      for (let n = 0; n < 50 && (await session()) === aged; n++) await sleep(100)
      assert.notEqual(await session(), aged, 'the cookie was not renewed')
      assert.equal(await page.eval(signedOut), false)
    })
    const openTabs = async (): Promise<unknown> =>
      page.eval(
        "[...document.querySelectorAll('#tabbar a[href]')].map((a) => a.getAttribute('href'))",
      )
    const sameMark = 'window.__same = true'
    const question = "document.getElementById('ask-input')"
    await step(
      'a new version reloads the page once, not while a question is typed, and brings it along',
      async () => {
        await go(page, '#/pull/acme/api/101', title('Add retry to the uploader'))
        await page.click('button[data-tab="ask"]')
        await page.waitFor(`!!${question}`, 'the question box')
        await page.click('#ask-input')
        await page.type('why does this')
        const before = (await openTabs()) as string[]
        assert.ok(before.length > 0, 'no pull request is open in a tab')
        await page.eval('window.sessionStorage.clear()')
        await page.eval(sameMark)
        server.upgrade()
        await sleep(3 * PULSE_MS)
        assert.equal(await page.eval('window.__same'), true, 'reloaded while typing')
        await page.eval(`${question}.blur()`)
        await page.waitFor('window.__same === undefined', 'the reload', 4 * PULSE_MS)
        await page.waitFor(`${question}?.value === 'why does this'`, 'the question in its box')
        assert.equal(await hash(page), '#/pull/acme/api/101')
        assert.deepEqual(await openTabs(), before, 'the open tabs did not come along')
        await page.eval(sameMark)
        await sleep(3 * PULSE_MS)
        assert.equal(await page.eval('window.__same'), true, 'reloaded a second time')
      },
    )
    await step(
      'a window shown after an upgrade takes the new page at once, and a question left elsewhere stays',
      async () => {
        await page.eval('window.sessionStorage.clear()')
        await go(page, '#/', title('Home'))
        await page.eval(sameMark)
        server.upgrade()
        await page.eval(shownAgain)
        // well before the poll's own tick, which would reload it too
        await page.waitFor('window.__same === undefined', 'the reload', PULSE_MS / 2)
        await page.waitFor(title('Home'), 'Home again')
        await page.click('a[href="#/pull/acme/api/101"]')
        await page.waitFor(title('Add retry to the uploader'), 'the pull request')
        await page.click('button[data-tab="ask"]')
        await page.waitFor(`${question}?.value === 'why does this'`, 'the question left there')
      },
    )
    await step('the session ending shows "Open PRowlet again" under the owl', async () => {
      await go(page, '#/pull/acme/api/101', title('Add retry to the uploader'))
      await page.click('button[data-key="review-pull"]')
      await page.waitFor("document.getElementById('confirm').open", 'the confirmation')
      await server.signOut()
      await page.waitFor(
        "document.body.innerText.includes('Open PRowlet again')",
        'the signed-out message',
      )
      await has(page, 'prowlet open')
      const heading = await page.eval<number>(
        `parseFloat(getComputedStyle(document.querySelector('#title')).fontSize)`,
      )
      assert.ok(heading >= 17, `the heading of the signed-out screen is ${heading}px`)
      assert.equal(await page.count('#screen .message-mark .owl-stage'), 1)
      assert.equal(await page.eval("document.getElementById('confirm').open"), false)
      assert.notEqual((await page.text('#owl-word')).trim(), 'PRowlet cannot be reached')
      await page.shot('truth-signed-out')
      await page.click('button[data-key="copy-command"]')
      await page.waitFor(
        "/copied|could not copy/i.test(document.getElementById('notice').innerText)",
        'the answer of the copy button',
      )
    })
    await step('the signed-out screen comes back once the browser is signed in again', async () => {
      await has(page, 'From the menu bar')
      await page.eval('window.__same = true')
      const focused =
        'window.dispatchEvent(new Event("blur")); window.dispatchEvent(new Event("focus"))'
      await page.eval(focused)
      await sleep(500)
      assert.equal(await page.eval(signedOut), true, 'came back without a session')
      const other = await page.newTab()
      try {
        await other.goto(`${server.url}/#c=${await server.mintCode()}`)
        await other.waitFor(
          "document.getElementById('statusbar')?.innerText.length > 5",
          'its draw',
        )
      } finally {
        await other.close()
      }
      await page.eval(focused)
      await page.waitFor(`!(${signedOut})`, 'the window to carry on')
      await page.waitFor(title('Add retry to the uploader'), 'the same address again')
      assert.equal(await hash(page), '#/pull/acme/api/101')
      assert.equal(await page.eval('window.__same'), true, 'it took a reload')
      await page.waitFor(
        "/Running|Needs you/.test(document.getElementById('statusbar').innerText)",
        'the poll',
      )
    })
  },
  true,
)

// ---------------------------------------------------------------------------------------------------------------------

askFlows(flow)

async function main(): Promise<number> {
  await mkdir(SHOTS_ROOT, { recursive: true })
  await pruneRuns(SHOTS_ROOT, KEEP_RUNS - 1)
  const SHOTS = await mkdtemp(join(SHOTS_ROOT, 'run-'))
  // The copy check needs a listing from before Chrome starts; a listing that fails is reported at the end, never fatal.
  let copies: CopyFolder | null = null
  let copiesBefore: string[] = []
  let copyCheckFailed = ''
  try {
    copies = await nodeCopyFolder()
    copiesBefore = copies.folder === null ? [] : await copies.list(copies.folder)
  } catch (error) {
    copyCheckFailed = (error as Error).message
  }
  let server: Server
  let chrome: Chrome
  // The starts in flight, so a stop that comes during one still ends what it started.
  let serverStart: Promise<Server> | null = null
  let chromeStart: Promise<Chrome> | null = null
  let steps = 0
  const failures: string[] = []
  let stopping: Promise<void> | null = null
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      const startedChrome = await (chromeStart ?? Promise.resolve(null)).catch(() => null)
      await startedChrome?.close().catch(() => undefined)
      const startedServer = await (serverStart ?? Promise.resolve(null)).catch(() => null)
      await startedServer?.close().catch(() => undefined)
    })()
    return stopping
  }
  // Every Ctrl-C after the first waits for the same stop, so a second one cannot end node with Chrome still running.
  const onSignal = (): void => {
    void stop().then(() => process.exit(130))
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  // An error thrown outside the flow (a late event from Chrome, a rejected promise nobody awaited) must not leave
  // Chrome or the server running.
  const onCrash = (error: unknown): void => {
    console.log(`crashed: ${error instanceof Error ? error.message : String(error)}`)
    void stop().then(() => process.exit(1))
  }
  process.on('uncaughtException', onCrash)
  process.on('unhandledRejection', onCrash)
  try {
    serverStart = startServer()
    server = await serverStart
    if (stopping !== null) throw new Error('stopped before Chrome started')
    chromeStart = startChrome()
    chrome = await chromeStart
    const page = await Page.open(chrome.cdp, SHOTS)
    await page.goto(`${server.url}/#c=${await server.mintCode()}`)
    await page.waitFor(
      "document.getElementById('statusbar')?.innerText.length > 5",
      'the first draw',
    )
    let index = 0
    for (const f of flows) {
      index++
      if (ONLY !== '' && !f.name.includes(ONLY)) continue
      page.console.length = 0
      let n = 0
      const step = async (name: string, body: () => Promise<void>): Promise<void> => {
        n++
        steps++
        const label = `${String(index).padStart(2, '0')}-${slug(f.name)}-${String(n).padStart(2, '0')}-${slug(name).slice(0, 40)}`
        try {
          await body()
          await page.shot(label)
          console.log(`  ok    ${f.name}: ${name}`)
        } catch (error) {
          await page.shot(`${label}-FAILED`).catch(() => undefined)
          failures.push(
            `${f.name}: ${name}: ${(error as Error).message.split('\n').slice(0, 5).join(' ').slice(0, 400)}`,
          )
          console.log(
            `  FAIL  ${f.name}: ${name}\n        ${(error as Error).message.split('\n')[0]}`,
          )
          throw error
        }
      }
      const before = failures.length
      try {
        await page.viewport(1280)
        await page.reducedMotion(false)
        await f.run({ page, server }, step)
      } catch (error) {
        // A failed step is already recorded; anything else (the set-up of the flow) is recorded here.
        if (failures.length === before) {
          failures.push(`${f.name}: ${(error as Error).message.split('\n')[0]}`)
          console.log(`  FAIL  ${f.name}\n        ${(error as Error).message.split('\n')[0]}`)
        }
      }
      const bad = page.console.filter(
        (c) =>
          ['exception', 'error', 'log-error', 'log-warning', 'warning'].includes(c.level) &&
          !(
            f.expectNetworkErrors === true &&
            /Failed to load resource|ERR_|Failed to fetch|fetch/i.test(c.text)
          ) &&
          !(f.expectLines !== undefined && f.expectLines.test(c.text)),
      )
      steps++
      if (bad.length > 0) {
        failures.push(
          `${f.name}: the console held ${bad.length} problem(s): ${bad.map((b) => b.text.slice(0, 120)).join(' ; ')}`,
        )
        console.log(
          `  FAIL  ${f.name}: console is clean\n        ${bad.map((b) => b.text.slice(0, 120)).join(' ; ')}`,
        )
      } else {
        console.log(`  ok    ${f.name}: console is clean`)
      }
    }
  } finally {
    await stop()
  }
  steps++
  try {
    if (copyCheckFailed !== '') throw new Error(copyCheckFailed)
    const left = copies === null ? [] : await leftCopies(copies, copiesBefore)
    if (left.length > 0) {
      failures.push(`the run left a copy of Chrome behind: ${left.join(', ')}`)
      console.log(`  FAIL  the run left no copy of Chrome\n        ${left.join(', ')}`)
    } else {
      console.log('  ok    the run left no copy of Chrome')
    }
  } catch (error) {
    failures.push(`could not check for a copy of Chrome: ${(error as Error).message}`)
    console.log(
      `  FAIL  the run left no copy of Chrome\n        could not check: ${(error as Error).message}`,
    )
  }
  console.log(`\nflows ${flows.length}, steps ${steps}, failures ${failures.length}`)
  console.log(`screenshots: ${SHOTS}`)
  for (const f of failures) console.log(` - ${f}`)
  return failures.length === 0 ? 0 : 1
}

process.exitCode = await main()
