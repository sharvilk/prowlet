import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { factsOf, useThisComputer, NO_FACTS } from '../../src/core/localFacts.js'
import { LAST_LOOK_REFUSED, lastLook } from '../../src/core/lastLook.js'
import { redactionClause } from '../../src/core/publishStep.js'
import type { RedactionKinds } from '../../src/core/redact.js'
import { githubWriter } from '../../src/ports/githubWriter.js'

const HEAD = 'a'.repeat(40)
// one planted fact of each kind, with the part of it that must never be sent
const PLANTED = [
  ['/Users/riley/work/x.ts', 'riley'],
  ['/private/var/folders/j_/abc123/T/x', 'abc123'],
  ['/Volumes/AcmeDisk/x', 'AcmeDisk'],
  ['/Users/riley/.prowlet/state.db', '.prowlet'],
  ['-Users-riley-work-shop-api', 'shop-api'],
  ['Rileys-MacBook-Pro', 'MacBook'],
  ['uid=501(morgan)', 'morgan'],
  [`ghp_${'Ab1'.repeat(12)}`, 'Ab1Ab1'],
] as const
const ALL = PLANTED.map(([text]) => text).join(' and ')

describe('the last look before a GitHub write', () => {
  afterEach(() => useThisComputer(NO_FACTS))

  const rig = () => {
    useThisComputer(
      factsOf({
        home: '/Users/riley',
        user: 'riley',
        hostName: 'Rileys-MacBook-Pro',
        temp: '/var/folders/j_/abc123/T',
        stateFolder: '/Users/riley/.prowlet',
      }),
    )
    const sent: string[] = []
    const found: RedactionKinds[] = []
    const writer = lastLook(
      githubWriter({
        tokens: { get: () => Promise.resolve('t'), invalidate: () => undefined },
        fetchImpl: (url: string | URL | Request, init?: RequestInit) => {
          sent.push(`${String(url)} ${String(init?.body ?? '')}`)
          const state = /dismissals/.test(String(url)) ? 'DISMISSED' : 'PENDING'
          return Promise.resolve(
            new Response(JSON.stringify({ id: 7, state, commit_id: HEAD }), { status: 200 }),
          )
        },
      }),
      (_target, kinds) => found.push(kinds),
    )
    return { writer, sent, found }
  }

  const clean = (sent: string[]): void => {
    for (const [, part] of PLANTED) assert.ok(!sent.join('\n').includes(part), part)
  }

  for (const call of [
    'createPendingReview',
    'createCommentReview',
    'createApprovalReview',
    'createChangesReview',
  ] as const) {
    it(`${call} sends the body and every comment without a planted fact`, async () => {
      const { writer, sent, found } = rig()
      await writer[call]({
        repo: 'acme/shop_api',
        number: 1,
        commitId: HEAD,
        body: `Body ${ALL}`,
        comments: [{ path: 'src/refund.ts', line: 1, side: 'RIGHT', body: `Line ${ALL}` }],
      })
      assert.equal(sent.length, 1)
      clean(sent)
      assert.equal(found.length, 1)
      assert.ok(!JSON.stringify(found).includes('riley'))
    })

    it(`${call} refuses a comment whose path holds a local fact, and sends nothing`, async () => {
      const { writer, sent } = rig()
      for (const [planted] of PLANTED) {
        const done = await writer[call]({
          repo: 'acme/shop_api',
          number: 1,
          commitId: HEAD,
          body: 'ok',
          comments: [{ path: `${planted}/refund.ts`, line: 1, side: 'RIGHT', body: 'ok' }],
        })
        assert.equal(!done.ok && done.message, LAST_LOOK_REFUSED, planted)
      }
      assert.deepEqual(sent, [])
    })
  }

  it('dismissReview sends the message without a planted fact', async () => {
    const { writer, sent } = rig()
    await writer.dismissReview({
      repo: 'acme/shop_api',
      number: 1,
      reviewId: 7,
      message: `Gone ${ALL}`,
    })
    assert.equal(sent.length, 1)
    clean(sent)
  })

  it('leaves a clean review exactly as it is and says nothing', async () => {
    const { writer, sent, found } = rig()
    const body =
      'Fine: see src/refund.ts and `/api/users/42`.\n<!-- prowlet:reviewed-head=' + HEAD + ' -->'
    await writer.createPendingReview({
      repo: 'acme/shop_api',
      number: 1,
      commitId: HEAD,
      body,
      comments: [],
    })
    assert.ok(sent[0]!.includes(JSON.stringify(body)))
    assert.deepEqual(found, [])
  })
})

describe('what the owner is told about the kinds', () => {
  it('calls every local kind a local detail, and only home paths local paths', () => {
    assert.match(redactionClause(2, { 'home-path': 2 }), /^2 local paths were/)
    assert.match(
      redactionClause(2, { 'computer-name': 1, 'home-path': 1 }),
      /^2 local details were/,
    )
    assert.match(
      redactionClause(2, { 'computer-name': 1, secret: 1 }),
      /secrets or local paths were/,
    )
  })
})
