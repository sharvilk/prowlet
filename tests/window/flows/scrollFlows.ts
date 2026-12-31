// The scroll rule, measured in the browser on every screen and state at five window sizes, over a day with more of
// everything than fits: `main` is the only thing that scrolls up and down, no scroller sits in another, and nothing is
// cut off with no way to reach it.

import assert from 'node:assert/strict'

import type { Page } from './page.js'
import { SCROLL_DRAFTS, SCROLL_PULLS, seedScroll } from './scrollSeed.js'
import { startServer } from './server.js'
import type { Server } from './server.js'

type Step = (name: string, body: () => Promise<void>) => Promise<void>
type Register = (
  name: string,
  run: (ctx: { page: Page; server: Server }, step: Step) => Promise<void>,
  /** The banner's step stops the server, which the browser logs as failed requests. */
  expectNetworkErrors?: boolean,
) => void

export const SCROLL_SIZES = [
  [1440, 900],
  [1280, 800],
  [1024, 700],
  [840, 600],
  [420, 800],
] as const

const pull = ({ repo, number }: { repo: string; number: number }): string =>
  `#/pull/${repo}/${number}`

/**
 * What breaks the rule on the page as it stands. A scroller of its own is allowed only for the side menu as a whole, an
 * open dialog, menu or the owl's panel, and a text field; a box that only scrolls sideways is not counted.
 */
export const PROBLEMS_OF_SCROLL = `(() => {
  const name = (e) => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') +
    [...e.classList].slice(0, 3).map((c) => '.' + c).join('')
  const free = (e) => e.matches('textarea, input, .side, dialog, dialog *, .menu-pop, .menu-pop *, .owl-panel, .side.lists-open #side-lists')
  const shown = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden' &&
    e.closest('.sr, .skip') === null && e.clientWidth !== 1 && getComputedStyle(e).clipPath === 'none'
  const scrolls = (e) => /auto|scroll/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 1
  const out = new Set()
  const root = document.scrollingElement
  if (root.scrollHeight > innerHeight + 1) out.add('the page itself scrolls: ' + root.scrollHeight + ' > ' + innerHeight)
  if (root.scrollWidth > innerWidth + 1) out.add('the page is wider than the window')
  const main = document.getElementById('screen')
  if (main.scrollWidth > main.clientWidth + 1) out.add('main scrolls sideways: ' + main.scrollWidth + ' > ' + main.clientWidth)
  for (const e of document.querySelectorAll('body *')) {
    if (e.ownerSVGElement || !shown(e)) continue
    const style = getComputedStyle(e)
    if (scrolls(e) && e !== main && !free(e)) out.add('scrolls by itself: ' + name(e))
    if (scrolls(e) && !e.matches('textarea, input')) {
      for (let p = e.parentElement; p !== null; p = p.parentElement)
        if (scrolls(p) && !e.matches('dialog, .menu-pop, .owl-panel')) out.add('a scroller in a scroller: ' + name(e) + ' in ' + name(p))
    }
    const ellipsis = style.textOverflow === 'ellipsis' && style.whiteSpace.startsWith('nowrap')
    // a box that clips and holds more than it shows, where nothing scrolls it
    if (/hidden|clip/.test(style.overflowY) && e.scrollHeight > e.clientHeight + 1 && !ellipsis)
      out.add('cut off below: ' + name(e) + ' ' + e.scrollHeight + ' > ' + e.clientHeight)
    if (/hidden|clip/.test(style.overflowX) && e.scrollWidth > e.clientWidth + 1 && !ellipsis &&
        !e.matches('.edge, .rhead, .tabbar'))
      out.add('cut off at the side: ' + name(e) + ' ' + e.scrollWidth + ' > ' + e.clientWidth)
    // a box squeezed lower than what it holds: what runs out of it is drawn over what follows
    if (e.matches('.card, .strip, .columns, .column-main, .column-side') && style.overflowY === 'visible' &&
        e.scrollHeight > e.clientHeight + 2)
      out.add('spills out of its box: ' + name(e) + ' ' + e.scrollHeight + ' > ' + e.clientHeight)
  }
  return [...out]
})()`

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

async function show(page: Page, to: string): Promise<void> {
  await page.eval(`location.hash = ${JSON.stringify(to)}`)
  await page.waitFor(
    `location.hash === ${JSON.stringify(to)} && !!document.querySelector('#title') && !/\\bLoading\\b/.test(document.getElementById('screen').innerText)`,
    `${to} to draw`,
  )
  await sleep(250)
}

const OPEN_FOLDS = `document.querySelectorAll('#screen details').forEach((d) => { if (!d.querySelector('.menu-pop')) d.open = true }), true`
/** Clicks by script, which needs no room on screen; a click that finds nothing fails the step. */
const click = async (page: Page, selector: string): Promise<void> => {
  const found = await page.eval<boolean>(
    `(() => { const e = document.querySelector(${JSON.stringify(selector)}); e?.click(); return !!e })()`,
  )
  assert.ok(found, `nothing to click: ${selector}`)
}

/** Screens a reader stays on, and on each the tab, chip or fold that is clicked and so holds the focus. */
const LIVE: [name: string, hash: string, clicks: string[]][] = [
  [
    'Home',
    '#/',
    [
      'button[data-key="list-today"]',
      'button[data-key="list-needs"]',
      'button[data-key="group-majors"]',
    ],
  ],
  ['Activity', '#/activity', ['button[data-chip="kind:reviews"]', 'button[data-chip="kind:all"]']],
  ['Needs you', '#/needs-you', ['button[data-chip="group:all"]']],
  ['the drafts list', '#/needs-you/drafts', ['button[data-chip="repo:"]']],
  ['the backlog', '#/backlog', ['button[data-chip="repo:"]']],
  [
    'a long pull request',
    pull(SCROLL_PULLS.asked),
    ['[role=tab][data-tab="detail"]', '[data-section] > summary'],
  ],
]

/** One Tab press without the pause `press` takes, for walks of hundreds of them. */
async function tab(page: Page, back: boolean): Promise<void> {
  const base = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: back ? 8 : 0 }
  await page.send('Input.dispatchKeyEvent', { ...base, type: 'rawKeyDown' })
  await page.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' })
}

/**
 * What the focus is on in `main`, how much of it lies under something stuck to the page's top or foot, and whether it
 * is itself part of one of those.
 */
const UNDER = `(() => {
  const main = document.getElementById('screen')
  const e = document.activeElement
  if (!main.contains(e) || e === main) return null
  const r = e.getBoundingClientRect()
  const stuck = [...main.querySelectorAll('.pr-tabrow, thead, thead th, .ask-foot')].filter((s) => getComputedStyle(s).position === 'sticky' &&
    // a table head kept for screen readers only is clipped away and covers nothing
    getComputedStyle(s.closest('thead') ?? s).clip === 'auto')
  const inside = stuck.some((s) => s.contains(e))
  let under = 0
  if (!inside && r.height < main.clientHeight / 2)
    for (const s of stuck) {
      const b = s.getBoundingClientRect()
      if (r.right > b.left && r.left < b.right) under = Math.max(under, Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top))
    }
  return { name: (e.dataset.key ?? e.tagName) + ' "' + (e.innerText ?? '').slice(0, 30) + '"', under: Math.round(under), inside, top: Math.round(main.scrollTop) }
})()`

type Focused = { name: string; under: number; inside: boolean; top: number } | null

type State = {
  name: string
  open(page: Page, width: number): Promise<void>
  close?(page: Page): Promise<void>
}

const at = (name: string, hash: string, then?: (page: Page) => Promise<void>): State => ({
  name,
  async open(page) {
    await show(page, hash)
    await then?.(page)
    await sleep(100)
  },
})

const folds = async (page: Page): Promise<void> => {
  await page.eval(OPEN_FOLDS)
}

export const SCROLL_STATES: State[] = [
  at('home', '#/'),
  at('home, needs you with the groups open', '#/', async (page) => {
    await click(page, '#screen [data-key="list-needs"]')
    await sleep(200)
    const opened = await page.eval<number>(
      `[...document.querySelectorAll('#screen button[aria-expanded="false"]')].map((b) => b.click()).length`,
    )
    assert.ok(opened > 0, 'no group to open')
  }),
  at('home, approved', '#/', async (page) => {
    await click(page, '#screen [data-key="list-approved"]')
  }),
  at('home, no findings', '#/', async (page) => {
    await click(page, '#screen [data-key="list-none"]')
  }),
  at('needs you', '#/needs-you'),
  at('drafts', '#/needs-you/drafts'),
  at('your call', '#/needs-you/your-call'),
  at('blockers', '#/needs-you/blockers'),
  at('majors', '#/needs-you/majors'),
  at('one repository', '#/needs-you/repo/acme/api'),
  at('backlog', '#/backlog'),
  at('commented', '#/posted/comments'),
  at('approved', '#/posted/approved'),
  at('changes asked', '#/posted/requested'),
  at('no findings', '#/posted/no-findings'),
  at('failed', '#/posted/failed'),
  at('activity', '#/activity', folds),
  at('usage', '#/usage'),
  at('memory', '#/memory'),
  at('memory of a repository', '#/memory/acme/api'),
  at('settings', '#/settings'),
  at('a long review', pull(SCROLL_PULLS.asked), folds),
  at('a long draft', pull(SCROLL_PULLS.draft), folds),
  at('an approved pull request', '#/pull/acme/api/121', folds),
  at('a failed review', '#/pull/acme/api/126', folds),
  at('under review', '#/pull/acme/web/131'),
  at('in line', '#/pull/acme/api/132'),
  at('a long conversation', pull(SCROLL_PULLS.asked), async (page) => {
    await page.clickText('#screen [role=tab]', 'Ask')
    await page.waitFor(
      "document.getElementById('screen').innerText.includes('12. Why can')",
      'the conversation',
    )
  }),
  at('no conversation yet', pull(SCROLL_PULLS.draft), async (page) => {
    await page.clickText('#screen [role=tab]', 'Ask')
    await sleep(300)
  }),
  {
    name: 'a row menu',
    async open(page) {
      await show(page, '#/needs-you')
      await click(page, '#screen details summary')
    },
    async close(page) {
      await page.press('Escape')
    },
  },
  {
    name: 'the palette',
    async open(page) {
      await show(page, '#/activity')
      await page.press('k', { meta: true })
      await page.waitFor("document.getElementById('palette').open", 'the search')
    },
    async close(page) {
      await page.press('Escape')
    },
  },
  {
    name: 'a question',
    async open(page) {
      await show(page, '#/memory/acme/api')
      await click(page, '#screen button[data-action="remove-note"]')
      await page.waitFor("document.getElementById('confirm').open", 'the question')
    },
    async close(page) {
      await page.press('Escape')
    },
  },
  {
    name: "the owl's states",
    async open(page) {
      await show(page, '#/')
      await click(page, '#owl summary')
    },
    async close(page) {
      await page.press('Escape')
    },
  },
  {
    name: 'the lists of a narrow window',
    async open(page, width) {
      await show(page, '#/')
      if (width < 900) await click(page, '.lists-toggle')
    },
    async close(page) {
      await page.press('Escape')
    },
  },
]

/**
 * The side column of a page scrolled to its end: one that fits under what sticks at the top is still there, whole; one
 * that does not fit goes with the page. Null when the screen has no side column beside its main one, or does not scroll.
 */
const SIDE_AT_END = `(() => {
  const main = document.getElementById('screen')
  const side = main.querySelector('.column-side')
  const column = main.querySelector('.column-main')
  if (!side || !column || side.getClientRects().length === 0 || side.offsetLeft <= column.offsetLeft) return null
  if (main.scrollHeight <= main.clientHeight + 1) return null
  const was = main.scrollTop
  main.scrollTop = main.scrollHeight
  const stuck = main.querySelector('.pr-tabrow')?.offsetHeight ?? 0
  const top = main.getBoundingClientRect().top
  // what the column holds, whether or not the column itself is stretched beside the main one
  const box = side.firstElementChild.getBoundingClientRect()
  const height = side.lastElementChild.getBoundingClientRect().bottom - box.top
  const fits = height + stuck <= main.clientHeight - 8
  main.scrollTop = was
  return { fits, above: Math.round(top + stuck - box.top) }
})()`

export async function sideProblems(page: Page): Promise<{ fits: boolean; above: number } | null> {
  return page.eval(SIDE_AT_END)
}

export async function problemsAt(
  page: Page,
  width: number,
  height: number,
  stayed: Set<string>,
): Promise<string[]> {
  await page.viewport(width, height)
  const out: string[] = []
  for (const state of SCROLL_STATES) {
    await state.open(page, width)
    await sleep(100)
    for (const problem of await page.eval<string[]>(PROBLEMS_OF_SCROLL))
      out.push(`${state.name}: ${problem}`)
    const side = await sideProblems(page)
    if (side?.fits === true) {
      stayed.add(state.name)
      if (side.above > 1)
        out.push(`${state.name}: the side column fits, yet ${side.above} px of it scrolled away`)
    }
    await state.close?.(page)
  }
  return out
}

export async function scrollServer(): Promise<Server> {
  return startServer({ day: { seed: seedScroll, drafts: SCROLL_DRAFTS, budgetUsd: 3 } })
}

async function signIn(page: Page, server: Server): Promise<void> {
  await page.goto('about:blank')
  await page.goto(`${server.url}/#c=${await server.mintCode()}`)
  await page.waitFor("document.getElementById('statusbar')?.innerText.length > 5", 'the page')
}

export function scrollFlows(flow: Register): void {
  flow(
    'one scroll for the whole page',
    async ({ page, server }, step) => {
      const full = await scrollServer()
      try {
        await signIn(page, full)
        await step("only the page's main part scrolls, at five window sizes", async () => {
          const found: string[] = []
          const stayed = new Set<string>()
          for (const [width, height] of SCROLL_SIZES)
            for (const problem of await problemsAt(page, width, height, stayed))
              found.push(`${width}x${height} ${problem}`)
          if (found.length > 0) console.log(found.map((f) => `      ${f}`).join('\n'))
          assert.equal(found.length, 0, `${found.length} problems, the first: ${found[0]}`)
          // and the check of the side column had long pages of every kind to look at
          assert.ok(stayed.size >= 6, `side columns that stayed in view: ${[...stayed].join(', ')}`)
        })
        await step(
          'a fold opened or closed in the side column stays under the pointer',
          async () => {
            const wrong: string[] = []
            let checked = 0
            for (const [width, height] of SCROLL_SIZES.filter(([w]) => w >= 1024)) {
              await page.viewport(width, height)
              for (const [files, at_] of [
                ['3 files', SCROLL_PULLS.asked],
                ['45 files', SCROLL_PULLS.files],
              ] as const) {
                for (const place of ['900', '1e6']) {
                  // another screen in between, so that the page is new and its folds are closed
                  await show(page, '#/usage')
                  await show(page, pull(at_))
                  await page.eval(`document.getElementById('screen').scrollTop = ${place}`)
                  await sleep(100)
                  const where = `(() => {
                const main = document.getElementById('screen').getBoundingClientRect()
                const top = document.querySelector('#screen [data-section="files"] > summary').getBoundingClientRect().top
                return [Math.round(top), top >= main.top && top < main.bottom - 10]
              })()`
                  const [before, inView] = await page.eval<[number, boolean]>(where)
                  if (!inView) continue
                  checked += 1
                  const name = `${width}x${height}, ${files}, scrolled to ${place}`
                  for (const what of ['opened', 'drawn again', 'closed']) {
                    if (what === 'drawn again') {
                      await page.eval(`(() => {
                    document.querySelector('#screen > *').dataset.drawnBefore = 'yes'
                    const real = Date.now.real ?? Date.now
                    const ahead = (Date.now.ahead ?? 0) + 60000
                    Date.now = Object.assign(() => real() + ahead, { real, ahead })
                    document.dispatchEvent(new Event('visibilitychange'))
                  })()`)
                      await page.waitFor(
                        `!document.querySelector('[data-drawn-before]')`,
                        'a redraw',
                      )
                    } else await click(page, '#screen [data-section="files"] > summary')
                    await sleep(200)
                    const [after] = await page.eval<[number, boolean]>(where)
                    if (Math.abs(after - before) > 4)
                      wrong.push(`${name}: ${what}, the summary went from ${before} to ${after}`)
                    if (what !== 'drawn again') continue
                    // and the end of the open column can be reached
                    const under = await page.eval<number>(`(() => {
                  const main = document.getElementById('screen')
                  const was = main.scrollTop
                  main.scrollTop = main.scrollHeight
                  const side = main.querySelector('.column-side')
                  const by = side.lastElementChild.getBoundingClientRect().bottom - main.getBoundingClientRect().bottom
                  main.scrollTop = was
                  return Math.round(by)
                })()`)
                    if (under > 1)
                      wrong.push(`${name}: ${under} px of the column cannot be reached`)
                  }
                }
              }
            }
            if (wrong.length > 0) console.log(wrong.map((w) => `      ${w}`).join('\n'))
            assert.equal(wrong.length, 0, `${wrong.length} problems, the first: ${wrong[0]}`)
            assert.ok(checked >= 8, `only ${checked} places had the summary in view`)
          },
        )
        await step('the keyboard never lands under what sticks', async () => {
          await page.send('Emulation.setFocusEmulationEnabled', { enabled: true })
          const hidden: string[] = []
          let stops = 0
          for (const [width, height] of [
            [1280, 800],
            [420, 800],
          ] as const) {
            await page.viewport(width, height)
            for (const [name, hash] of [
              ['memory of a repository', '#/memory/acme/api'],
              ['activity', '#/activity'],
              ['a long pull request', pull(SCROLL_PULLS.asked)],
              ['ask', pull(SCROLL_PULLS.asked)],
            ] as const) {
              await show(page, '#/usage')
              await show(page, hash)
              if (name === 'ask') {
                await page.clickText('#screen [role=tab]', 'Ask')
                await page.waitFor(
                  "document.getElementById('screen').innerText.includes('12. Why can')",
                  'the conversation',
                )
              }
              for (const back of [false, true]) {
                await page.eval(`((m) => {
                document.activeElement.blur()
                m.scrollTop = ${back ? 'm.scrollHeight' : '0'}
                m.focus({ preventScroll: true })
              })(document.getElementById('screen'))`)
                // from the screen itself, or from the end of the window, until the focus leaves the screen
                if (back)
                  await page.eval(
                    `document.querySelector('#statusbar').setAttribute('tabindex', '0'), document.querySelector('#statusbar').focus({ preventScroll: true })`,
                  )
                let entered = false
                for (let i = 0; i < 500; i++) {
                  await tab(page, back)
                  const at_ = await page.eval<Focused>(UNDER)
                  if (at_ === null) {
                    if (entered) break
                    continue
                  }
                  entered = true
                  stops += 1
                  if (at_.under > 3)
                    hidden.push(
                      `${width} ${name} ${back ? 'back' : 'on'}: ${at_.name}, ${at_.under} px`,
                    )
                }
                await page.eval(`document.querySelector('#statusbar').removeAttribute('tabindex')`)
              }
            }
          }
          if (hidden.length > 0)
            console.log(
              hidden
                .slice(0, 30)
                .map((h) => `      ${h}`)
                .join('\n'),
            )
          assert.equal(
            hidden.length,
            0,
            `${hidden.length} stops under a sticky part, the first: ${hidden[0]}`,
          )
          assert.ok(stops > 300, `${stops} stops`)
        })
        await step('what sticks can be used without the page moving', async () => {
          await page.viewport(1280, 800)
          await show(page, '#/usage')
          await show(page, pull(SCROLL_PULLS.asked))
          const top = `Math.round(document.getElementById('screen').scrollTop)`
          const to = async (): Promise<number> => {
            await page.eval(`document.getElementById('screen').scrollTop = 600`)
            await sleep(100)
            return page.eval<number>(top)
          }
          let before = await to()
          await page.eval(
            `document.querySelector('#screen [role=tab][aria-selected=true]').focus()`,
          )
          assert.equal(await page.eval<number>(top), before, 'focus on the stuck tabs')
          await page.clickText('#screen [role=tab]', 'Ask')
          await page.waitFor(
            "document.getElementById('screen').innerText.includes('12. Why can')",
            'the conversation',
          )
          before = await to()
          await page.eval(`document.querySelector('#ask-input').focus()`)
          assert.equal(await page.eval<number>(top), before, 'focus on the writing field')
          await page.type('why is that so')
          await sleep(200)
          assert.equal(await page.eval<number>(top), before, 'typing in the writing field')
          await page.send('Input.insertText', { text: '\nand a second line\nand a third' })
          await sleep(200)
          assert.equal(await page.eval<number>(top), before, 'a second line in the writing field')
          await page.eval(
            `((i) => { i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })) })(document.querySelector('#ask-input'))`,
          )
        })
        await step(
          'the page keys move the page from Refresh, the owl and the side menu',
          async () => {
            await page.viewport(1280, 700)
            const top = `Math.round(document.getElementById('screen').scrollTop)`
            for (const on of ['#refresh', '#owl summary', '#side nav a[data-screen="activity"]']) {
              await show(page, '#/usage')
              await show(page, '#/activity')
              await page.eval(`document.querySelector(${JSON.stringify(on)}).focus()`)
              for (const [key, code] of [
                ['PageDown', 34],
                ['ArrowDown', 40],
                ['End', 35],
              ] as const) {
                const before = await page.eval<number>(top)
                const base = { key, code: key, windowsVirtualKeyCode: code }
                await page.send('Input.dispatchKeyEvent', { ...base, type: 'rawKeyDown' })
                await page.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' })
                await sleep(400)
                assert.ok((await page.eval<number>(top)) > before, `${key} on ${on} moves the page`)
              }
              // space presses a button and the owl; on a link it moves the page
              await page.eval(`document.getElementById('screen').scrollTop = 0`)
              await page.press(' ')
              await sleep(300)
              const moved = (await page.eval<number>(top)) > 0
              assert.equal(moved, on.startsWith('#side'), `space on ${on}`)
              await page.eval(`document.getElementById('owl').open = false`)
            }
          },
        )
        await step(
          'the side menu keeps its width, and shows the row of the screen that opens',
          async () => {
            const rows = `(() => {
          const row = document.querySelector('#side nav a[data-screen="activity"]').getBoundingClientRect()
          return [Math.round(row.left), Math.round(row.width), Math.round(document.getElementById('screen').getBoundingClientRect().left)]
        })()`
            await page.viewport(1440, 2000)
            await show(page, '#/usage')
            await show(page, '#/')
            // scrollbars that take room, as on a Mac that always shows them; headless Chrome has none
            await page.eval(`(() => {
            const sheet = document.styleSheets[0]
            sheet.insertRule('.side { scrollbar-width: auto !important; scrollbar-color: auto !important }', sheet.cssRules.length)
            sheet.insertRule('.side::-webkit-scrollbar { width: 11px }', sheet.cssRules.length)
            window.dispatchEvent(new Event('resize'))
          })()`)
            await sleep(200)
            assert.ok(
              await page.eval<boolean>(
                `((s) => s.scrollHeight <= s.clientHeight)(document.getElementById('side'))`,
              ),
              'the menu fits a window this high',
            )
            const tall = await page.eval<number[]>(rows)
            await page.viewport(1440, 420)
            await sleep(200)
            assert.ok(
              await page.eval<boolean>(
                `((s) => s.scrollHeight > s.clientHeight)(document.getElementById('side'))`,
              ),
              'the menu scrolls',
            )
            assert.ok(
              (await page.eval<number>(
                `((s) => s.offsetWidth - s.clientWidth)(document.getElementById('side'))`,
              )) > 0,
              'the scrollbar takes room in this check',
            )
            assert.deepEqual(await page.eval<number[]>(rows), tall)
            for (const hash of ['#/posted/failed', '#/needs-you/repo/acme/api', '#/']) {
              await show(page, hash)
              const out = await page.eval<number>(`(() => {
            const side = document.getElementById('side').getBoundingClientRect()
            const row = document.querySelector('#side [aria-current="page"]').getBoundingClientRect()
            return Math.round(Math.max(side.top - row.top, row.bottom - side.bottom, 0))
          })()`)
              assert.equal(out, 0, `${hash}: ${out} px of its row are outside the menu`)
            }
          },
        )
        await step('at 200% of a small window nothing scrolls but the page part', async () => {
          await page.viewport(420, 300)
          await show(page, '#/activity')
          await page.press('k', { meta: true })
          await page.waitFor("document.getElementById('palette').open", 'the search')
          assert.deepEqual(await page.eval<string[]>(PROBLEMS_OF_SCROLL), [])
          await page.press('Escape')
          await full.stopListening()
          await page.click('#refresh')
          await page.waitFor("!document.getElementById('banner').hidden", 'the banner')
          await sleep(300)
          const sizes = `[document.scrollingElement.scrollHeight - innerHeight, document.getElementById('screen').clientHeight]`
          const [over, room] = await page.eval<number[]>(sizes)
          await page.shot('scroll-banner-200')
          await full.startListening()
          await page.click('#refresh')
          await page.waitFor("document.getElementById('banner').hidden", 'the page back')
          assert.ok(over! <= 0, `the window scrolls by ${over} px`)
          assert.ok(room! >= 80, `the page part has ${room} px`)
        })
        await step(
          'Back to a pull request left on Ask shows one tab at its own place',
          async () => {
            await page.viewport(1280, 700)
            await show(page, '#/')
            await show(page, pull(SCROLL_PULLS.asked))
            await page.clickText('#screen [role=tab]', 'Ask')
            await page.waitFor(
              "document.getElementById('screen').innerText.includes('12. Why can')",
              'the conversation',
            )
            await page.eval(`document.getElementById('screen').scrollTop = 700`)
            await show(page, '#/usage')
            await page.eval('history.back()')
            await page.waitFor(
              "!!document.querySelector('#screen [role=tablist]')",
              'the pull request',
            )
            await sleep(600)
            const [tab_, top] = await page.eval<[string, number]>(
              `[document.querySelector('#screen [role=tab][aria-selected=true]').dataset.tab, Math.round(document.getElementById('screen').scrollTop)]`,
            )
            assert.ok(tab_ === 'ask' ? top === 700 : top === 0, `the ${tab_} tab at ${top}`)
          },
        )
        await step('a live update moves neither the page nor the side column', async () => {
          let ahead = 0
          let rows = 0
          /** Makes the page read and draw again, and waits until it has. */
          const redrawn = async (change: () => Promise<void> | void): Promise<void> => {
            await page.eval(`document.querySelector('#screen > *').dataset.drawnBefore = 'yes'`)
            await change()
            await page.eval(`document.dispatchEvent(new Event('visibilitychange'))`)
            await page.waitFor(
              `!!document.querySelector('#screen > *') && !document.querySelector('[data-drawn-before]')`,
              'the screen to be drawn again',
            )
            await sleep(100)
          }
          const minute = async (): Promise<void> => {
            ahead += 60_000
            await page.eval(`(() => {
            const real = Date.now.real ?? Date.now
            Date.now = Object.assign(() => real() + ${ahead}, { real })
          })()`)
          }
          const row = (repo: string, number: number): void => {
            rows += 1
            full.store.addEvent(
              {
                kind: 'review_done',
                repo,
                number,
                headSha: 'a'.repeat(40),
                detail: `review done: row ${rows} added while the page is read`,
              },
              Date.now(),
            )
          }
          // At the top: the scroll itself. Further down: the row that is read, by its key, and where it stands.
          const where = (key: string | null): string => `(() => {
          const main = document.getElementById('screen')
          const side = main.querySelector('.column-side')
          const aside = side ? Math.round(side.getBoundingClientRect().top) : 0
          const view = main.getBoundingClientRect()
          const rows = [...main.querySelectorAll('tbody [data-key], article [data-key], .ask-turn')]
          const key = ${JSON.stringify(key)}
          const row = key !== null
            ? rows.find((r) => r.dataset.key === key)
            : main.scrollTop === 0 ? undefined : rows.find((r) => {
                const box = r.getBoundingClientRect()
                return box.height > 0 && box.top > view.top + 60 && box.top < view.bottom
              })
          if (row === undefined) return [key === null ? null : 'gone: ' + key, Math.round(main.scrollTop), aside]
          return [row.dataset.key, Math.round(row.getBoundingClientRect().top), aside]
        })()`
          const moved: string[] = []
          for (const [name, hash, clicks] of LIVE) {
            await page.viewport(1280, 600)
            await show(page, hash)
            for (const selector of clicks) {
              await page.click(`#screen ${selector}`)
              await sleep(200)
              for (const place of ['top', 'middle', 'end']) {
                const to = { top: '0', middle: 'm.scrollHeight / 3', end: 'm.scrollHeight' }[place]
                await page.eval(
                  `((m) => { m.scrollTop = ${to} })(document.getElementById('screen'))`,
                )
                await sleep(100)
                // the minute changes on every screen; a new row of history is news to some of them only
                const changes: [string, () => Promise<void> | void][] = [['minute', minute]]
                if (hash === '#/activity' || hash === '#/' || hash === pull(SCROLL_PULLS.asked))
                  changes.push(['new row', () => row('acme/api', 1001)])
                for (const [what, change] of changes) {
                  const before = await page.eval<[string | null, number, number]>(where(null))
                  await redrawn(change)
                  const after = await page.eval<[string | null, number, number]>(where(before[0]))
                  // a pixel is the rounding of a place that falls between two
                  if (
                    after[0] !== before[0] ||
                    Math.abs(after[1] - before[1]) > 1 ||
                    after[2] !== before[2]
                  )
                    moved.push(`${name}, ${selector}, ${place}, ${what}: ${before} -> ${after}`)
                }
              }
            }
          }
          // A group whose heading is the topmost thing in view: it stays under the pointer when its rows go or come.
          await page.viewport(1280, 600)
          await show(page, '#/')
          await page.click('#screen button[data-key="list-needs"]')
          await sleep(200)
          // one at a time: each click draws the list again
          for (let i = 0; i < 12; i++) {
            const opened = await page.eval<boolean>(
              `((b) => { b?.click(); return b !== null })(document.querySelector('#screen button[data-group][aria-expanded="false"]'))`,
            )
            if (!opened) break
            await sleep(100)
          }
          const groups = await page.eval<string[]>(
            `[...document.querySelectorAll('#screen button[data-group]')].map((b) => b.dataset.key)`,
          )
          const button = (key: string): string =>
            `document.querySelector('#screen button[data-key="${key}"]')`
          const topOf = (key: string): string =>
            `Math.round(${button(key)}.getBoundingClientRect().top)`
          /** Scrolls until the group's heading is the topmost thing in view; false when the page is too short for it. */
          const putAtTop = (key: string): Promise<boolean> =>
            page.eval<boolean>(`(() => {
            const main = document.getElementById('screen')
            const from = main.getBoundingClientRect().top + (parseFloat(getComputedStyle(main).scrollPaddingTop) || 0)
            main.scrollTop += ${button(key)}.getBoundingClientRect().top - from - 1
            return main.scrollTop > 0 && Math.abs(${button(key)}.getBoundingClientRect().top - from - 1) <= 1
          })()`)
          /** Clicks the group, and says where its heading went and how much page is left below the view. */
          const toggle = async (key: string, open: boolean): Promise<[number, number, number]> => {
            const before = await page.eval<number>(topOf(key))
            await page.eval(`${button(key)}.click()`)
            await sleep(150)
            assert.equal(
              await page.eval<string>(`${button(key)}.getAttribute('aria-expanded')`),
              String(open),
              `${key} was not ${open ? 'opened' : 'shut'}`,
            )
            return [before, ...(await page.eval<[number, number]>(`[${topOf(key)}, ${LEFT}]`))]
          }
          const LEFT = `((m) => Math.round(m.scrollHeight - m.clientHeight - m.scrollTop))(document.getElementById('screen'))`
          let toggled = 0
          for (const key of groups) {
            if (!(await putAtTop(key))) continue
            for (const open of [false, true]) {
              const [before, after, left] = await toggle(key, open)
              // a page that got too short to hold it there ends at its foot
              if (!open && left <= 1) {
                await toggle(key, true)
                break
              }
              toggled += 1
              if (Math.abs(after - before) > 1)
                moved.push(
                  `Home, ${key} ${open ? 'opened' : 'shut'} at the top of the view: ${before} -> ${after}`,
                )
            }
          }
          assert.ok(toggled >= 2, 'no group could be shut and opened at the top of the view')
          // With less page left below than the group is high, its heading comes down by what is missing and no more: the page
          // then ends at the foot of the view.
          const [first = ''] = groups
          assert.ok(await putAtTop(first))
          await page.viewport(1280, 600 + (await page.eval<number>(LEFT)) - 40)
          await sleep(100)
          assert.ok(await putAtTop(first))
          const [from, to, left] = await toggle(first, false)
          assert.ok(to > from + 1, `${first} was not high enough to make the page too short`)
          if (left > 1)
            moved.push(
              `Home, ${first} shut with too little page left: ${from} -> ${to}, ${left} too far`,
            )
          // A waiting pull request goes up to those under review: the rows after it keep their places on Home.
          await page.viewport(1280, 600)
          await show(page, '#/')
          // the clicks above left Home on another of its lists
          await page.click('#screen button[data-key="list-today"]')
          await sleep(200)
          const line = `[...document.querySelectorAll('#screen tbody [data-key^="title-line-"]')]`
          assert.ok((await page.eval<number>(`${line}.length`)) >= 3, 'too few in line to look at')
          await page.eval(`(() => {
          const main = document.getElementById('screen')
          main.scrollTop += ${line}[1].getBoundingClientRect().top - main.getBoundingClientRect().top - 60
        })()`)
          await sleep(100)
          assert.ok(
            await page.eval<boolean>(`document.getElementById('screen').scrollTop > 0`),
            'at the top of a page nothing is held',
          )
          // by the pull request each row leads to: its key is what is tested here
          const waiting = (pulls: string[] | null): string => `(() => {
          const rows = ${line}.map((r) => [r.closest('tr').querySelector('a[href]').getAttribute('href'), Math.round(r.getBoundingClientRect().top)])
          const pulls = ${JSON.stringify(pulls)} ?? rows.slice(1, 3).map(([href]) => href)
          return pulls.map((href) => rows.find(([one]) => one === href) ?? [href, -1])
        })()`
          const inLine = await page.eval<[string, number][]>(waiting(null))
          const leads = (
            await page.eval<string[]>(
              `${line}.map((r) => r.closest('tr').querySelector('a[href]').getAttribute('href'))`,
            )
          )[0]
          let started = ''
          await redrawn(() => {
            const job = full.store.claimNext(Date.now())
            assert.ok(job !== undefined, 'nothing was in line')
            started = pull(job)
          })
          assert.equal(started, leads, 'the first row in line is the one that started')
          const later = await page.eval<[string, number][]>(waiting(inLine.map(([key]) => key)))
          later.forEach(([key, top], i) => {
            if (Math.abs(top - inLine[i]![1]) > 1)
              moved.push(`Home, a review starts: ${key} ${inLine[i]![1]} -> ${top}`)
          })
          if (moved.length > 0) console.log(moved.map((m) => `      ${m}`).join('\n'))
          assert.equal(moved.length, 0, `${moved.length} moves, the first: ${moved[0]}`)
        })
      } finally {
        // the session cookie is one for every port: sign in to the flows' own server again
        await page.viewport(1280)
        await signIn(page, server)
        await full.close()
      }
    },
    true,
  )
}
