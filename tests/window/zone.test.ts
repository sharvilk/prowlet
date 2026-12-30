// Every time in the window is shown in one zone: the one PRowlet counts its days in. This file runs in its own
// process because the zone is page-wide state set once the service has named it.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')

type Node = { tag: string; attrs: Record<string, unknown>; children: (Node | string)[] }
type Render = {
  setShownZone(zone: unknown): boolean
  getShownZone(): string | undefined
  absoluteTime(iso: unknown, options?: { zone?: string; withZoneName?: boolean }): string
  clockWithZone(ms: number): string
  clockWords(ms: number, zone?: string): string
  statusBarView(health: unknown): Node[]
}
let render: Render

before(async () => {
  render = (await import(pathToFileURL(join(FOLDER, 'render.js')).href)) as Render
})

const ISO = '2026-12-09T17:00:00.000Z'
const texts = (nodes: (Node | string)[]): string[] =>
  nodes.flatMap((n) => (typeof n === 'string' ? [n] : texts(n.children)))
const health = {
  service: { running: true, pid: 4 },
  paused: null,
  adminSwitchedOff: false,
  breaker: null,
  usageLimit: null,
  reserve: null,
  queue: { reviewing: 0, queued: 0, backlog: 0, failed: 0 },
  today: { costUsd: null, partial: false },
}

describe('the zone times are shown in', () => {
  it('moves every time to the configured zone, whatever zone the computer is in', () => {
    assert.equal(render.setShownZone('Asia/Kolkata'), true)
    assert.equal(render.getShownZone(), 'Asia/Kolkata')
    assert.match(render.absoluteTime(ISO, { withZoneName: true }), /10:30.PM GMT\+5:30$/)
    assert.match(render.absoluteTime(ISO), /10:30.PM$/)
    assert.match(render.clockWords(Date.parse(ISO)), /^10:30.PM$/)
    assert.match(render.clockWithZone(Date.parse(ISO)), /^10:30.PM GMT\+5:30$/)
    assert.equal(render.setShownZone('America/Los_Angeles'), true)
    assert.match(render.absoluteTime(ISO), /9:00.AM$/)
  })

  it('names the zone once, in the status bar, only when it is not the zone of this computer', () => {
    const own = new Intl.DateTimeFormat().resolvedOptions().timeZone
    const other = own === 'Asia/Kolkata' ? 'America/Los_Angeles' : 'Asia/Kolkata'
    render.setShownZone(other)
    const said = texts(render.statusBarView(health))
    assert.equal(said.filter((words) => words === `Times in ${other}`).length, 1)
    render.setShownZone(own)
    assert.doesNotMatch(texts(render.statusBarView(health)).join('|'), /Times in/)
  })

  it('keeps the zone it has when told one the browser does not know', () => {
    render.setShownZone('UTC')
    assert.equal(render.setShownZone('Not/AZone'), false)
    assert.equal(render.setShownZone(''), false)
    assert.equal(render.setShownZone(undefined), false)
    assert.equal(render.getShownZone(), 'UTC')
  })
})
