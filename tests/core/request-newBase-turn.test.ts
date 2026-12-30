// A request for changes of PRowlet's own while the pull request is given another base branch, through whole turns of
// `prowlet start`: a real state database, a scripted GitHub that keeps the reviews it is sent, and the head-move pass
// between the reviews. GitHub changes the base by itself when the parent of a stacked pull request merges.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { HEAD2, MIN, REQUESTS, T0, boot, enqueue, newFolder, world } from '../crashRig.js'
import type { Boot, World } from '../crashRig.js'
import { finding } from '../findingFixtures.js'
import { panelReview } from '../panelFixtures.js'

let folder: string
let w: World
/** The base branch GitHub shows. */
let base: string

beforeEach(() => {
  folder = newFolder()
  w = world(folder)
  base = 'main'
  const get = w.http.get.bind(w.http)
  w.http.get = async (path, options) => {
    const reply = await get(path, options)
    if (!/\/pulls\/1$/.test(path)) return reply
    const pull = reply.body as { base: { ref: string } }
    return { ...reply, body: { ...pull, base: { ...pull.base, ref: base } } }
  }
  w.gh.on('/repos/acme/api/rules/branches/release', { status: 200, headers: {}, body: '[]' })
})
afterEach(() => {
  for (const store of w.opened) store.close()
  rmSync(folder, { recursive: true, force: true })
})

const bad = () =>
  panelReview({ kept: [finding('f1', { severity: 'blocker', path: 'src/a.ts', line: 11 })] })
const fixed = (key: string) =>
  panelReview({
    earlier: {
      entries: [
        {
          key,
          title: 'title f1',
          path: 'src/a.ts',
          severity: 'blocker',
          status: 'fixed',
          cited: 'src/a.ts:11',
        },
      ],
    },
    lenses: ['correctness', 'intent', 'followup'],
  })

/** A pull request whose first review asked for changes; its finding's key. */
async function requested(): Promise<string> {
  const seed = await boot(w, { reviewer: bad })
  seed.store.pinRepository('acme/api', '5001', T0)
  enqueue(seed.store)
  const first = await boot(w, { reviewer: bad })
  await first.start(REQUESTS, 2)
  assert.deepEqual(states(), ['CHANGES_REQUESTED'])
  return first.store.liveChangeRequest('acme/api', 1)?.findingKeys[0] ?? ''
}

const states = (): string[] => w.reviews.map((review) => review.state)
const requestNotices = (b: Boot): number =>
  b.store.listRecent(50).filter((n) => /Requested changes/.test(n.summary ?? '')).length

describe('a request for changes and another base branch, turn by turn', () => {
  it('ends when the author fixed everything and the base changed while the fix was being read', async () => {
    const key = await requested()
    w.state.head = HEAD2
    w.clock.set(w.clock.now() + 30 * MIN)
    let reviews = 0
    const b = await boot(w, {
      reviewer: () => {
        reviews++
        base = 'release'
        return fixed(key)
      },
      advance: () => 6 * MIN,
    })
    await b.start(REQUESTS, 60)
    assert.equal(states()[0], 'DISMISSED')
    assert.equal(b.store.liveChangeRequest('acme/api', 1), null)
    assert.equal(reviews, 2, 'the fix once for each base')
    assert.equal(states().length, 2, 'the second reading posts no second review')
  })

  it('ends when only the base changed and the problem is not there against the new one', async () => {
    const key = await requested()
    base = 'release'
    w.clock.set(w.clock.now() + 30 * MIN)
    let reviews = 0
    const reviewer = () => {
      reviews++
      return fixed(key)
    }
    const b = await boot(w, { reviewer, advance: () => 60 * MIN })
    await b.start(REQUESTS, 100)
    assert.equal(states()[0], 'DISMISSED')
    assert.equal(reviews, 1)
    base = 'main'
    await b.start(REQUESTS, 100)
    assert.equal(reviews, 1, 'with no request left there is nothing to read again')
  })

  it('stands when the problem is there against the new base too, and says nothing a second time', async () => {
    await requested()
    base = 'release'
    w.clock.set(w.clock.now() + 30 * MIN)
    let reviews = 0
    const reviewer = () => {
      reviews++
      return bad()
    }
    const b = await boot(w, { reviewer, advance: () => 60 * MIN })
    await b.start(REQUESTS, 100)
    assert.deepEqual(states(), ['CHANGES_REQUESTED'], 'no second request, and no Comment')
    assert.equal(reviews, 1, 'once for the change, not at every pass')
    assert.equal(requestNotices(b), 1)
    assert.ok(
      b.store
        .listEvents(100)
        .some((e) => /request for changes on this commit still stands/.test(e.detail)),
    )
  })
})
