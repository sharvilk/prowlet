// Takes the pictures of the window that the public documents show: the real page in headless Chrome over the real local
// API, seeded with one invented good day (picturesSeed.ts). See README.md here.
//
//   pnpm window:pictures [folder]     writes JPEG files into docs/images/, or into the folder given

import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { startChrome } from './chrome.js'
import type { Chrome } from './chrome.js'
import { Page } from './page.js'
import { DRAFTS, PICTURED, seedPictures } from './picturesSeed.js'
import { startServer } from './server.js'
import type { Server } from './server.js'

const OUT = resolve(
  process.argv[2] ?? fileURLToPath(new URL('../../../../docs/images/', import.meta.url)),
)
const LIMIT_BYTES = 450 * 1024
const QUALITY = 82

type Picture = {
  name: string
  hash: string
  /** True in the page once the screen is drawn. */
  ready: string
  width?: number
  /** 800 when absent; a screen whose side column would be cut mid-word gets a taller window. */
  height?: number
  /** Opens what the picture shows, after the screen is drawn. */
  open?(page: Page): Promise<void>
}

const pull = ({ repo, number }: { repo: string; number: number }): string =>
  `#/pull/${repo}/${number}`
const says = (text: string): string =>
  `document.querySelector('#screen').innerText.includes(${JSON.stringify(text)})`

const PICTURES: Picture[] = [
  { name: 'home', hash: '#/', ready: says('Add a dark theme'), height: 990 },
  { name: 'narrow', hash: '#/', ready: says('Add a dark theme'), width: 420 },
  { name: 'needs-you', hash: '#/needs-you', ready: says('Number invoices by year') },
  {
    name: 'pull-request',
    hash: pull(PICTURED.needsYou),
    ready: says('A refund that timed out can be paid twice'),
  },
  {
    name: 'approved-pull-request',
    hash: pull(PICTURED.approved),
    ready: says('Cache the price list for a minute'),
  },
  {
    name: 'ask',
    hash: pull(PICTURED.needsYou),
    ready: "!!document.querySelector('#screen [role=tablist]')",
    open: async (page) => {
      await page.clickText('#screen [role=tab]', 'Ask')
      await page.waitFor(says('Do the tests cover a timeout?'), 'the answered questions')
    },
  },
  { name: 'usage', hash: '#/usage', ready: says('Today so far'), height: 815 },
  { name: 'memory', hash: '#/memory/acme/shop_api', ready: says('whole cents') },
]

/** What a good day never shows: a banner, a notice, an open dialog, a screen still loading, an error in the console. */
async function assertClean(page: Page, name: string): Promise<void> {
  const wrong = await page.eval<string[]>(`[
    ...['banner', 'notice'].filter((id) => !document.getElementById(id).hidden),
    ...(document.getElementById('confirm').open ? ['confirm'] : []),
    ...(/\\bLoading\\b|could not/i.test(document.getElementById('screen').innerText) ? ['screen'] : []),
  ].map((id) => id + ': ' + document.getElementById(id).innerText.slice(0, 200))`)
  const logged = page.console.filter((line) => /error|warn|exception/.test(line.level))
  if (wrong.length > 0 || logged.length > 0)
    throw new Error(
      `${name} shows a problem: ${[...wrong, ...logged.map((l) => l.text)].join('; ')}`,
    )
}

async function save(page: Page, name: string): Promise<void> {
  const reply = (await page.send('Page.captureScreenshot', {
    format: 'jpeg',
    quality: QUALITY,
  })) as { data: string }
  const bytes = Buffer.from(reply.data, 'base64')
  if (bytes.length > LIMIT_BYTES)
    throw new Error(`${name}.jpg is ${Math.round(bytes.length / 1024)} KB, over the limit`)
  await writeFile(join(OUT, `${name}.jpg`), bytes)
  console.log(`${name}.jpg  ${Math.round(bytes.length / 1024)} KB`)
}

/** Every state of the owl in one row, drawn by the window's own owl.js and style sheets. */
const OWL_ROW = `(async () => {
  const { OWL_STATES, owl } = await import('/owl.js')
  const { toDom } = await import('/render.js')
  const row = document.createElement('div')
  Object.assign(row.style, { display: 'flex', justifyContent: 'center', alignItems: 'flex-start', gap: '8px', padding: '40px 12px', background: 'var(--bg)', position: 'fixed', inset: '0' })
  for (const [state, [word]] of Object.entries(OWL_STATES)) {
    const cell = document.createElement('figure')
    Object.assign(cell.style, { width: '112px', margin: '0', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '14px', textAlign: 'center', color: 'var(--text)' })
    const caption = document.createElement('figcaption')
    caption.textContent = word
    cell.append(toDom(document, owl(state, { size: 'side' })), caption)
    row.append(cell)
  }
  document.body.replaceChildren(row)
  await document.fonts.ready
  return row.childElementCount
})()`

async function take(page: Page, server: Server): Promise<void> {
  await page.reducedMotion(true)
  await page.goto(`${server.url}/#c=${await server.mintCode()}`)
  await page.waitFor("document.getElementById('statusbar')?.innerText.length > 5", 'the first draw')
  for (const picture of PICTURES) {
    await page.viewport(picture.width ?? 1280, picture.height ?? 800, 2)
    await page.eval(`location.hash = ${JSON.stringify(picture.hash)}`)
    await page.waitFor(picture.ready, picture.name)
    await picture.open?.(page)
    await page.eval('document.activeElement?.blur(), document.fonts.ready.then(() => true)')
    // the pointer rests out of the way, so nothing is drawn hovered
    await page.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: 1,
      y: (picture.height ?? 800) - 1,
    })
    await new Promise((done) => setTimeout(done, 700))
    await assertClean(page, picture.name)
    await save(page, picture.name)
  }
  await page.viewport(1280, 220, 2)
  await page.eval(OWL_ROW)
  await save(page, 'owl')
}

async function main(): Promise<void> {
  await mkdir(OUT, { recursive: true })
  let server: Server | null = null
  let chrome: Chrome | null = null
  let stopping: Promise<void> | null = null
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      await chrome?.close().catch(() => undefined)
      await server?.close().catch(() => undefined)
    })()
    return stopping
  }
  // A signal during a start is answered when that start has returned, so nothing it made is left behind.
  let signalled = false
  const onSignal = (): void => {
    signalled = true
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  const goOn = (): void => {
    if (signalled) throw new Error('stopped')
  }
  try {
    server = await startServer({
      day: {
        seed: (store, profile, now) => seedPictures(store, profile, now),
        drafts: DRAFTS,
        budgetUsd: 8,
      },
    })
    goOn()
    chrome = await startChrome()
    goOn()
    await take(await Page.open(chrome.cdp, OUT), server)
  } finally {
    await stop()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
