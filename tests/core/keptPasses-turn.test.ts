// Kept passes through whole turns of `prowlet start`: the real loop, claim and database, with a fake review that
// keeps a pass as the big panel does.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { parseEnvelope } from '../../src/core/envelope.js'
import type { PanelReviewResult } from '../../src/core/panel.js'
import { POST, boot, enqueue, newFolder, world } from '../crashRig.js'
import type { BootOptions, World } from '../crashRig.js'
import { json } from '../fake-github.js'
import { OWNER, pullJson, sha } from '../fixtures/github.js'
import { SESSION_LIMIT, ranWith } from '../fixtures/usageLimit.js'
import { panelReview } from '../panelFixtures.js'

let folder: string
let w: World
beforeEach(() => {
  folder = newFolder()
  w = world(folder)
})
afterEach(() => {
  for (const store of w.opened) {
    try {
      store.close()
    } catch {
      // closed already
    }
  }
  rmSync(folder, { recursive: true, force: true })
})

const row = (createdAt: number) => ({
  hash: 'h1',
  pass: 'correctness',
  commit: sha(1),
  body: '{}',
  createdAt,
  usedAt: createdAt,
})

async function reviewed(end: () => PanelReviewResult) {
  const versions: string[] = []
  const reviewer: BootOptions['reviewer'] = (given) => {
    const kept = given.keptPasses
    assert.ok(kept)
    versions.push(kept.version)
    kept.save(row(kept.now()))
    assert.ok(kept.find('h1'))
    return end()
  }
  const booted = await boot(w, { reviewer })
  w.gh.on('/repos/acme/api/pulls/2', (path) => {
    if (path.includes('/commits')) return json(200, [{ commit: { message: 'a change' } }])
    if (path.includes('/reviews')) return json(200, [])
    return json(200, {
      ...(pullJson({ number: 2, head: sha(2), users: [OWNER] }) as object),
      mergeable: true,
      mergeable_state: 'clean',
    })
  })
  w.gh.on('/repos/acme/api/issues/2/timeline', json(200, []))
  enqueue(w.opened.at(-1)!, 2, sha(2))
  await booted.start(`${POST}first_review_wait_minutes = 0\n`, 1)
  assert.equal(versions.length, 1)
  // the running PRowlet's own version is part of every hash
  assert.ok(versions[0])
  return booted.store.findKeptPass('acme/api', 2, 'h1')
}

describe('a turn and the passes a review keeps', () => {
  it('removes them once the review is finished', async () => {
    assert.equal(await reviewed(() => panelReview({})), null)
  })

  for (const [name, merged] of [
    ['closed without merging', false],
    ['merged', true],
  ] as const) {
    it(`${merged ? 'keeps' : 'removes'} them for a waiting pull request that was ${name}`, async () => {
      const booted = await boot(w, { reviewer: () => panelReview({}) })
      w.gh.on('/repos/acme/api/pulls/2', () =>
        json(200, {
          ...(pullJson({ number: 2, head: sha(2), users: [OWNER] }) as object),
          state: 'closed',
          merged,
        }),
      )
      enqueue(w.opened.at(-1)!, 2, sha(2))
      w.opened.at(-1)!.saveKeptPass('acme/api', 2, row(Date.now()))
      await booted.start(`${POST}first_review_wait_minutes = 0\n`, 1)
      const [job] = booted.store.listPullJobs('acme/api', 2, 5)
      assert.equal(job?.state, 'dropped')
      assert.equal(booted.store.findKeptPass('acme/api', 2, 'h1') !== null, merged)
    })
  }

  it('keeps them for the next try when a usage limit ends the review', async () => {
    const limited = (): PanelReviewResult => {
      const parsed = parseEnvelope(ranWith({ code: 1, stdout: `${SESSION_LIMIT}\n` }))
      assert.ok(!parsed.ok)
      return { ok: false, stage: 'correctness', failure: parsed.failure }
    }
    assert.ok(await reviewed(limited))
  })

  it('keeps them when the head had moved by the time of publishing', async () => {
    const moved = (): PanelReviewResult => {
      w.gh.on('/repos/acme/api/pulls/2', (path) => {
        if (path.includes('/commits')) return json(200, [])
        if (path.includes('/reviews')) return json(200, [])
        return json(200, pullJson({ number: 2, head: sha(3), users: [OWNER] }) as object)
      })
      return panelReview({})
    }
    assert.ok(await reviewed(moved))
    const [job] = w.opened.at(-1)!.listPullJobs('acme/api', 2, 5).slice(-1)
    assert.equal(job?.state, 'done')
  })

  it('removes them when a merged pull request’s head had moved', async () => {
    const merged = (): PanelReviewResult => {
      w.gh.on('/repos/acme/api/pulls/2', (path) => {
        if (path.includes('/commits')) return json(200, [])
        if (path.includes('/reviews')) return json(200, [])
        return json(200, {
          ...(pullJson({ number: 2, head: sha(3), users: [OWNER] }) as object),
          state: 'closed',
          merged: true,
        })
      })
      return panelReview({})
    }
    assert.equal(await reviewed(merged), null)
  })

  it('says in the history and the record how many passes were taken', async () => {
    const big = (): PanelReviewResult => {
      const result = panelReview({})
      assert.ok(result.ok)
      return {
        ...result,
        panel: {
          ...result.panel,
          big: {
            shape: 'parts',
            byFolder: false,
            lines: [],
            hold: null,
            partial: null,
            nothingLooked: false,
            inPart: [],
            unread: [],
            outOfMoney: false,
            groups: 2,
            notReached: [],
            skimmed: [],
            reused: 9,
          },
        },
      }
    }
    await reviewed(big)
    const store = w.opened.at(-1)!
    const lines = store.listPullEvents('acme/api', 2, 100).map((event) => event.detail)
    assert.ok(
      lines.some((line) => line.includes('; 9 readings were reused from an earlier review of it')),
      lines.join('\n'),
    )
    assert.equal(store.getLatestReviewRecord('acme/api', 2)?.coverage.big?.reused, 9)
  })
})
