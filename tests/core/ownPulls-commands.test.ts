// `prowlet usage` and `prowlet log` say which reviews were of the owner's own pull requests.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { NO_USAGE } from '../../src/core/usage.js'
import { CONFIG, rig } from '../setup-rig.js'

const CONFIG_TEXT =
  '[watch]\nallow = "list"\n[github]\naccount = "riley-owner"\n[repos."acme/api"]\n'
const MARK = '(your own)'

/** Pull request 1 is a colleague's and 2 the owner's; each has one recorded attempt and one history row. */
async function machine() {
  const r = await rig({ files: { [CONFIG]: CONFIG_TEXT } })
  const now = r.clock.now()
  for (const [number, author] of [
    [1, 'someone'],
    [2, 'Riley-Owner'],
  ] as const) {
    r.store.saveCheck(
      {
        repo: 'acme/api',
        number,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: now,
        fingerprint: null,
        detail: null,
      },
      {
        repo: 'acme/api',
        number,
        headSha: 'a'.repeat(40),
        baseSha: 'b'.repeat(40),
        baseRef: 'main',
        title: 't',
        author,
        via: 'user',
        state: 'queued',
        source: 'notification',
      },
    )
    const job = r.store.listJobs().find((j) => j.number === number)
    assert.ok(job)
    r.store.recordUsage(
      { jobId: job.id, repo: 'acme/api', number, outcome: 'done' },
      [{ pass: 'correctness', usage: NO_USAGE }],
      now,
    )
    r.store.addEvent(
      {
        kind: 'review_done',
        repo: 'acme/api',
        number,
        headSha: 'a'.repeat(40),
        detail: 'review done: 0 findings',
      },
      now,
    )
  }
  return r
}

const lineOf = (out: string, pull: string): string =>
  out.split('\n').find((line) => line.includes(pull)) ?? ''

describe("usage and log: the owner's own pull requests", () => {
  it('usage marks them in the table and in --json', async () => {
    const r = await machine()
    const { out, code } = await r.prowlet('usage')
    assert.equal(code, 0)
    assert.ok(lineOf(out, 'acme/api#2').includes(`acme/api#2 ${MARK}`), out)
    assert.equal(lineOf(out, 'acme/api#1').includes(MARK), false)
    const json = JSON.parse((await r.prowlet('usage', '--json')).out) as {
      attempts: { number: number; own: boolean }[]
    }
    assert.deepEqual(json.attempts.map((a) => [a.number, a.own]).sort(), [
      [1, false],
      [2, true],
    ])
  })

  it('log marks them', async () => {
    const r = await machine()
    const { out, code } = await r.prowlet('log')
    assert.equal(code, 0)
    assert.match(lineOf(out, 'acme/api#2'), /acme\/api#2 {2}a{7} {2}\(your own\) {2}review done/)
    assert.equal(lineOf(out, 'acme/api#1').includes(MARK), false)
  })
})
