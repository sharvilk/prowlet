// A request GitHub made although it answered with a refusal, and whose review the list did not show for two reads (the
// crash rig: a real SQLite file and a scripted GitHub that remembers its reviews). The owner is told it was not made; the
// next pass finds it on the pull request and tracks it, and whatever follows, there is one request in every ending: never a
// second one beside it, and the one that stands is taken back like any other when the problems are gone.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { REQUEST_NOTICES } from '../../src/core/changeRequests.js'
import { notificationText } from '../../src/core/notifyEvent.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { HEAD2, MIN, REQUESTS, T0, boot, enqueue, newFolder, world } from '../crashRig.js'
import type { Boot, World } from '../crashRig.js'
import { OWNER } from '../fixtures/github.js'
import { finding } from '../findingFixtures.js'
import { panelReview } from '../panelFixtures.js'

const APPROVES = `${REQUESTS}approve = true\naccept_stale_approval = true\n`
const f1 = finding('f1', { severity: 'blocker', path: 'src/a.ts', line: 11 })
const bad = () => panelReview({ kept: [f1] })
const fixedNow = (key: string) => () =>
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
    lenses: ['correctness', 'intent', 'followup' as never],
  })

let folder: string
let worlds: World[]
beforeEach(() => {
  folder = newFolder()
  worlds = []
})
afterEach(() => {
  for (const store of worlds.flatMap((w) => w.opened) as WatchStore[]) {
    try {
      store.close()
    } catch {
      // already closed
    }
  }
  rmSync(folder, { recursive: true, force: true })
})

/** The first request is answered 422 but lands, and the next two reads of the reviews list do not show it. */
function landedButRefused(): World {
  const w = world(folder)
  worlds.push(w)
  let hide = 0
  let hidden = -1
  let used = false
  w.writer.createChangesReview = (input): Promise<never> => {
    w.writes.createChangesReview++
    w.reviews.push({
      id: w.state.nextId++,
      state: 'CHANGES_REQUESTED',
      user: { login: OWNER },
      body: input.body,
      commit_id: input.commitId,
    })
    const id = w.reviews.at(-1)?.id ?? 0
    if (used) return Promise.resolve({ ok: true, reviewId: id } as never)
    used = true
    hidden = id
    hide = 2
    return Promise.resolve({ ok: false, kind: 'rejected', message: 'x', status: 422 } as never)
  }
  const get = w.http.get.bind(w.http)
  w.http.get = async (path, options) => {
    const res = await get(path, options)
    if (path.includes('/pulls/1/reviews?') && hide > 0 && Array.isArray(res.body)) {
      hide--
      return { ...res, body: (res.body as { id: number }[]).filter((r) => r.id !== hidden) }
    }
    return res
  }
  return w
}

async function firstReview(w: World, config: string): Promise<Boot> {
  const seed = await boot(w, { reviewer: bad })
  seed.store.pinRepository('acme/api', '5001', T0)
  enqueue(seed.store)
  const first = await boot(w, { reviewer: bad })
  await first.start(config, 2)
  return first
}

const standing = (w: World) => w.reviews.filter((r) => r.state === 'CHANGES_REQUESTED')
const told = (w: World) => w.sent.map((e) => e.summary)

describe('a request that landed although GitHub refused it', () => {
  for (const [name, config, fixed] of [
    ['the next commit still has the problem', REQUESTS, false],
    ['the next commit fixed it (requests only)', REQUESTS, true],
    ['the next commit fixed it (requests and approves)', APPROVES, true],
  ] as const) {
    it(`${name}: one request in the end, the owner told it did land`, async () => {
      const w = landedButRefused()
      const first = await firstReview(w, config)
      assert.equal(first.store.liveChangeRequest('acme/api', 1), null, 'told it was not made')
      assert.equal(standing(w).length, 1, 'but it is on GitHub')
      w.clock.set(w.clock.now() + 30 * MIN)
      const pass = await boot(w, { reviewer: bad, advance: () => 6 * MIN })
      await pass.start(config, 4)
      assert.ok(told(w).includes(REQUEST_NOTICES.adopted), JSON.stringify(told(w)))
      const adopted = w.sent.filter((e) => e.summary === REQUEST_NOTICES.adopted)
      assert.equal(adopted.length, 1)
      assert.equal(
        notificationText(adopted[0]!).title,
        'PRowlet: Your own review needed',
        'not a "Review posted" notification',
      )
      const since = w.clock.now() - 24 * 60 * MIN
      const comments = pass.store.listNotificationsOfKindSince('posted', since, 50)
      assert.ok(
        comments.every((n) => n.summary !== REQUEST_NOTICES.adopted),
        'no Commented row for it',
      )
      assert.equal(pass.store.countNotificationsSince(since).posted, comments.length)
      const key = pass.store.liveChangeRequest('acme/api', 1)?.findingKeys[0]
      assert.ok(key, 'it is tracked, with the findings it rests on')
      const next = fixed ? fixedNow(key) : bad
      w.state.head = HEAD2
      w.clock.set(w.clock.now() + 60 * MIN)
      const later = await boot(w, { reviewer: next, advance: () => 6 * MIN })
      await later.start(config, 12)
      const last = await boot(w, { reviewer: next, advance: () => 60 * MIN })
      await last.start(config, 72)
      assert.equal(w.writes.createChangesReview, 1, 'no second request is ever made')
      assert.equal(standing(w).length, fixed ? 0 : 1)
    })
  }
})
