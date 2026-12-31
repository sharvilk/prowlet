// The frame every screen stands in, measured in the browser: the strip of figures, the main card and the side column
// start at the same place and are as wide on every screen, with a day's rows and with none, so nothing jumps between
// screens.

import assert from 'node:assert/strict'

import type { Page } from './page.js'
import { startServer } from './server.js'
import type { Server } from './server.js'

type Step = (name: string, body: () => Promise<void>) => Promise<void>
type Register = (
  name: string,
  run: (ctx: { page: Page; server: Server }, step: Step) => Promise<void>,
) => void

/** Home comes last, so that the others are compared with each other and not with its two rows of figures. */
const FRAME_SCREENS = [
  '#/activity',
  '#/usage',
  '#/memory',
  '#/memory/acme/api',
  '#/needs-you',
  '#/needs-you/blockers',
  '#/backlog',
  '#/posted/comments',
  '#/posted/approved',
  '#/posted/requested',
  '#/posted/no-findings',
  '#/posted/failed',
  '#/',
]

/** The window sizes at which the two columns stand beside each other. */
const WIDE = [
  [1512, 822],
  [1280, 800],
  [1000, 700],
] as const
/** Below 900 px the side column goes under the main one. */
const NARROW = [860, 700] as const

type Box = { x: number; y: number; w: number; bottom: number }
type Frame = {
  strip: (Box & { h: number }) | null
  main: Box | null
  side: Box | null
  /** Home says something is off over its two columns, which the flows before this one may leave it doing. */
  banner: boolean
  /** The screen holds more than the window shows, so its card ends below the foot. */
  scrolls: boolean
}

/**
 * The three parts as they are drawn. The main column may hold more cards than one: it starts where its first starts,
 * and its foot is where its last ends, or where the column does when the cards go on below it.
 */
const MEASURE = `(() => {
  const box = (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, bottom: r.bottom } }
  const strip = document.querySelector('#screen .strip')
  const column = document.querySelector('#screen .column-main')
  const side = document.querySelector('#screen .column-side')
  let main = null
  if (column && column.firstElementChild) {
    main = box(column.firstElementChild)
    main.bottom = Math.min(column.lastElementChild.getBoundingClientRect().bottom, column.getBoundingClientRect().bottom)
  }
  const page = document.getElementById('screen')
  const scrolls = page.scrollHeight > page.clientHeight + 1
  const banner = document.querySelector('#screen .hm-banner') !== null
  return { strip: strip && box(strip), main, side: side && box(side), banner, scrolls }
})()`

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

async function show(page: Page, to: string): Promise<void> {
  if ((await page.eval<string>('location.hash')) !== to) {
    await page.eval("document.getElementById('title')?.setAttribute('data-stale', '')")
    await page.eval(`location.hash = ${JSON.stringify(to)}`)
    await page.waitFor("!!document.querySelector('#title:not([data-stale])')", `${to} to draw`)
  }
  await sleep(150)
}

async function signIn(page: Page, server: Server): Promise<void> {
  await page.goto('about:blank')
  await page.goto(`${server.url}/#c=${await server.mintCode()}`)
  await page.waitFor("document.getElementById('statusbar')?.innerText.length > 5", 'the page')
  await page.waitFor("!!document.querySelector('#title')", 'the first screen')
}

const near = (a: number, b: number): boolean => Math.abs(a - b) <= 1

/** What moves between screens at the size the page has now; one line for each difference. */
async function moved(page: Page, width: number): Promise<string[]> {
  const out: string[] = []
  let first: Frame | null = null
  let foot: number | null = null
  for (const to of FRAME_SCREENS) {
    await show(page, to)
    const frame = await page.eval<Frame>(MEASURE)
    if (frame.strip === null || frame.main === null || frame.side === null) {
      const gone = (['strip', 'main', 'side'] as const).filter((part) => frame[part] === null)
      out.push(`${to}: no ${gone.join(', no ')}`)
      continue
    }
    if (width < 900) {
      if (frame.side.y < frame.main.bottom - 1)
        out.push(`${to}: the side column starts at ${frame.side.y}, over the card`)
      continue
    }
    if (!frame.scrolls) {
      foot ??= frame.main.bottom
      if (!near(frame.main.bottom, foot))
        out.push(`${to}: the card ends at ${frame.main.bottom}, not ${foot}`)
    }
    if (first === null) {
      first = frame
      continue
    }
    // at 1000 wide Home's strip may be two rows high, and its banner stands over the columns: either moves what stands
    // under it down
    const lower = to === '#/' && (width <= 1000 || frame.banner)
    for (const part of ['strip', 'main', 'side'] as const) {
      const places = lower && part !== 'strip' ? (['x', 'w'] as const) : (['x', 'y', 'w'] as const)
      const want = first[part] as Box
      const got = frame[part] as Box
      for (const of of places)
        if (!near(got[of], want[of]))
          out.push(`${to}: ${part} ${of} is ${got[of]}, not ${want[of]}`)
    }
  }
  return out
}

export function frameFlows(flow: Register): void {
  flow('the frame stands still', async ({ page, server }, step) => {
    const measure = async (day: string): Promise<void> => {
      for (const [width, height] of [...WIDE, NARROW]) {
        await step(
          `${day}, ${width}x${height}: every screen stands in the same place`,
          async () => {
            await page.viewport(width, height)
            const found = await moved(page, width)
            assert.equal(found.length, 0, found.join('; '))
          },
        )
      }
    }
    await signIn(page, server)
    await measure('a day with rows')
    const empty = await startServer({ empty: true })
    try {
      await page.viewport(1280)
      await signIn(page, empty)
      await measure('an empty store')
    } finally {
      // the session cookie is one for every port: sign in to the flows' own server again
      await page.viewport(1280)
      await signIn(page, server)
      await empty.close()
    }
  })
}
