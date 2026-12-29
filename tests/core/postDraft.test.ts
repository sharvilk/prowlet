// The window's "Post the draft", against a real in-memory state database, a scripted GitHub for the reads and a fake
// writer: every refusal writes nothing, and the one success submits the recorded pending review as a Comment, records
// the outcome and touches the waiting notices. No real GitHub write is possible: the only writer is the fake.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { windowActions } from '../../src/core/command-window.js'
import { markerFor } from '../../src/core/marker.js'
import {
  POST_REFUSALS,
  POSTED_SENTENCE,
  RECORD_LAG,
  postDraftCommand,
} from '../../src/core/postDraft.js'
import type { DraftRef } from '../../src/core/postDraft.js'
import type { Ports } from '../../src/core/ports.js'
import type { WriteFailure } from '../../src/core/review-writer-types.js'
import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { FakeGithub, json } from '../fake-github.js'
import { fakePorts, fixedClock } from '../fakes.js'
import { fakeWriter } from '../fakeWriter.js'
import type { FakeWriter } from '../fakeWriter.js'
import { pullJson, sha } from '../fixtures/github.js'

const T0 = Date.parse('2026-11-25T21:00:00Z')
const MIN = 60_000
const ME = 'octo-owner'
const HEAD = sha(0xa1)
const DRAFT_ID = 5150

let store: WatchStore
let gh: FakeGithub
let writer: FakeWriter
let config: string
let storeOver: Partial<WatchStore>
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  gh = new FakeGithub()
  writer = fakeWriter()
  storeOver = {}
  config = `[github]\naccount = "${ME}"\n[watch]\nallow = "all"\n`
})
afterEach(() => store.close())

const ports = (): Ports => {
  const base = fakePorts({ clock: fixedClock(T0) })
  return {
    ...base,
    app: {
      ...base.app,
      readConfig: () => Promise.resolve({ kind: 'text' as const, text: config }),
      openStore: () => Promise.resolve({ ...store, ...storeOver, close: () => undefined }),
      github: () => gh,
      submitWriter: () => writer.writer,
    },
  }
}
const post = () =>
  windowActions({
    args: [],
    io: { out: () => undefined, err: () => undefined },
    ports: ports(),
  }).postDraft('acme/api', 412)

const job = (): NewJob => ({
  repo: 'acme/api',
  number: 412,
  headSha: HEAD,
  baseSha: sha(0xb1),
  baseRef: 'main',
  title: 'Add retry to the uploader',
  author: 'sam',
  via: 'user',
  state: 'queued',
  source: 'notification',
})

/** A finished job with the given outcome, and a sent draft-ready notice for it. */
function reviewed(
  kind: 'draft' | 'needs_you' | 'posted' | 'approved' = 'draft',
  reviewId: number | null = DRAFT_ID,
) {
  store.saveCheck(
    {
      repo: 'acme/api',
      number: 412,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0 - 5 * MIN,
      fingerprint: null,
      detail: null,
    },
    job(),
  )
  const claimed = store.claimNext(T0 - 10 * MIN)
  assert.ok(claimed)
  store.finish(
    claimed.id,
    'done',
    T0 - 9 * MIN,
    1,
    false,
    {
      kind: 'draft_ready',
      jobId: claimed.id,
      repo: 'acme/api',
      number: 412,
      headSha: HEAD,
      title: 'Add retry to the uploader',
      summary: null,
      counts: { major: 1 },
      reviewId: reviewId === null ? null : String(reviewId),
      condition: null,
      episode: null,
      dry: false,
      createdAt: T0 - 9 * MIN,
    },
    { kind, reviewId, postedHead: HEAD, repositoryId: '5001' },
  )
  const rows = store.listInboxCandidates(10)
  assert.equal(rows.length, 1)
  store.markSent(rows[0]!.id, T0 - 8 * MIN)
  store.patchState({ login: ME })
  return claimed.id
}

/** GitHub as it answers when the draft is there and nothing moved. */
function github(
  over: { pull?: Parameters<typeof pullJson>[0]; reviews?: unknown[] | 'fail' } = {},
): void {
  gh.on(
    '/repos/acme/api/pulls/412$',
    json(200, pullJson({ repo: 'acme/api', number: 412, head: HEAD, ...over.pull })),
  )
  gh.on(
    '/repos/acme/api/pulls/412/reviews',
    over.reviews === 'fail'
      ? json(500, {})
      : json(
          200,
          over.reviews ?? [
            {
              id: DRAFT_ID,
              user: { login: ME },
              state: 'PENDING',
              body: `Findings.\n\n${markerFor(HEAD)}`,
            },
          ],
        ),
  )
}

const refusedWith = async (sentence: string): Promise<void> => {
  const result = await post()
  assert.equal(result.exit, 1)
  assert.ok(result.message.startsWith(sentence), result.message)
  assert.deepEqual(writer.calls, [], 'nothing was written')
}

describe('Post the draft: every refusal writes nothing', () => {
  it('refuses when no review was kept, or the newest outcome is not a draft with a review id', async () => {
    github()
    await refusedWith(POST_REFUSALS.noDraft)
    reviewed('posted')
    await refusedWith(POST_REFUSALS.noDraft)
  })

  it('refuses a needs-you outcome that left no draft', async () => {
    reviewed('needs_you', null)
    github()
    await refusedWith(POST_REFUSALS.noDraft)
  })

  it('refuses a repository that is not on the allow-list', async () => {
    reviewed()
    github()
    config = `[github]\naccount = "${ME}"\n[watch]\nallow = "list"\n`
    await refusedWith(POST_REFUSALS.notListed)
  })

  it("refuses while an administrator's switch-off of Claude holds PRowlet", async () => {
    reviewed()
    github()
    store.patchState({ adminPause: { at: T0 } })
    await refusedWith(POST_REFUSALS.adminOff)
  })

  it('does not ask for an approval to be on: a Comment is not an approval', async () => {
    reviewed()
    github()
    store.patchState({ approvalsOff: true })
    config = `[github]\naccount = "${ME}"\n[watch]\nallow = "all"\n[repos."acme/api"]\napprove = false\npublish = "draft"\n`
    assert.equal((await post()).exit, 0)
    assert.equal(writer.submitted().length, 1)
  })

  it('refuses while PRowlet is paused', async () => {
    reviewed()
    github()
    store.patchState({ paused: true, pausedAt: T0 })
    await refusedWith(POST_REFUSALS.paused)
  })

  it('refuses when GitHub answers as another account than the pinned one', async () => {
    reviewed()
    github()
    store.patchState({ login: 'someone-else' })
    await refusedWith(POST_REFUSALS.wrongAccount)
  })

  it('refuses before the service has signed in', async () => {
    reviewed()
    github()
    store.patchState({ login: null })
    await refusedWith(POST_REFUSALS.noLogin)
  })

  it('refuses when the head moved since the draft', async () => {
    reviewed()
    github({ pull: { head: sha(0xc3) } })
    await refusedWith(POST_REFUSALS.headMoved)
  })

  it('refuses a pull request that is closed or merged', async () => {
    reviewed()
    github({ pull: { state: 'closed' } })
    await refusedWith(POST_REFUSALS.closed)
    github({ pull: { state: 'closed', merged: true } })
    await refusedWith(POST_REFUSALS.closed)
  })

  it('refuses a pull request GitHub no longer has, and one it cannot read', async () => {
    reviewed()
    gh.on('/repos/acme/api/pulls/412$', json(404, {}))
    await refusedWith(POST_REFUSALS.gone)
    gh.on('/repos/acme/api/pulls/412$', json(500, {}))
    await refusedWith(POST_REFUSALS.unreadable)
  })

  it('refuses when the draft is no longer pending on GitHub', async () => {
    reviewed()
    github({ reviews: [] })
    await refusedWith(POST_REFUSALS.draftGone)
    github({
      reviews: [
        { id: DRAFT_ID, user: { login: ME }, state: 'COMMENTED', body: `x\n\n${markerFor(HEAD)}` },
      ],
    })
    await refusedWith(POST_REFUSALS.draftGone)
  })

  it("refuses a pending review that is not PRowlet's: no marker, another head, another author or another id", async () => {
    reviewed()
    for (const review of [
      { id: DRAFT_ID, user: { login: ME }, state: 'PENDING', body: 'a review written by hand' },
      { id: DRAFT_ID, user: { login: ME }, state: 'PENDING', body: `x\n\n${markerFor(sha(0xee))}` },
      { id: DRAFT_ID + 1, user: { login: ME }, state: 'PENDING', body: `x\n\n${markerFor(HEAD)}` },
    ]) {
      github({ reviews: [review] })
      await refusedWith(POST_REFUSALS.notOurs)
    }
    github({
      reviews: [
        {
          id: DRAFT_ID,
          user: { login: 'other-person' },
          state: 'PENDING',
          body: `x\n\n${markerFor(HEAD)}`,
        },
      ],
    })
    await refusedWith(POST_REFUSALS.draftGone)
  })

  it('refuses to send a draft whose text holds something local or a secret', async () => {
    reviewed()
    for (const text of ['see /Users/riley/work/x.ts', `key ghp_${'Ab1'.repeat(12)}`]) {
      github({
        reviews: [
          {
            id: DRAFT_ID,
            user: { login: ME },
            state: 'PENDING',
            body: `${text}\n\n${markerFor(HEAD)}`,
          },
        ],
      })
      await refusedWith(POST_REFUSALS.local)
    }
  })

  it('refuses when the reviews cannot be read', async () => {
    reviewed()
    github({ reviews: 'fail' })
    await refusedWith(POST_REFUSALS.unreadable)
  })

  it('leaves the outcome and the waiting notice alone after a refusal', async () => {
    reviewed()
    github({ pull: { head: sha(0xc3) } })
    await post()
    assert.equal(store.listOutcomes('acme/api', 412)[0]?.kind, 'draft')
    assert.equal(store.listInboxCandidates(10).length, 1)
    assert.equal(store.listEvents(10).filter((e) => e.kind === 'posted_draft').length, 0)
  })
})

describe('Post the draft: the local refusals come first and ask GitHub nothing', () => {
  // Each case sets its own fault and every later one, plus a moved head that only a GitHub read would find.
  const order = ['noDraft', 'notListed', 'adminOff', 'paused', 'noLogin', 'wrongAccount'] as const
  for (const [at, name] of order.entries()) {
    it(`says ${name} before any later fault, and makes no GitHub request`, async () => {
      reviewed(at === 0 ? 'posted' : 'draft')
      github({ pull: { head: sha(0xc3) } })
      if (at <= 1) config = `[github]\naccount = "${ME}"\n[watch]\nallow = "list"\n`
      if (at <= 2) store.patchState({ adminPause: { at: T0 } })
      if (at <= 3) store.patchState({ paused: true, pausedAt: T0 })
      if (at <= 4) store.patchState({ login: null })
      if (at === 5) store.patchState({ login: 'someone-else' })
      await refusedWith(POST_REFUSALS[name])
      assert.deepEqual(gh.calls, [], 'GitHub was not asked')
    })
  }
})

describe('Post the draft: the argument', () => {
  it('reads a pull request link as the same pull request, and refuses an issue link', async () => {
    const say = async (arg: string): Promise<{ code: number; err: string }> => {
      const err: string[] = []
      const code = await postDraftCommand(
        {
          args: [arg],
          io: { out: () => undefined, err: (t: string) => err.push(t) },
          ports: ports(),
        },
        { where: 'window' },
      )
      return { code, err: err.join('') }
    }
    const named = await say('acme/api#412')
    const linked = await say('https://github.com/acme/api/pull/412/files')
    assert.deepEqual(linked, named)
    assert.deepEqual(await say('https://github.com/acme/api/issues/412'), {
      code: 2,
      err: 'prowlet: that is a link to an issue, not a pull request\n',
    })
  })
})

describe('Post the draft: from the terminal', () => {
  const DRAFT = { head: HEAD, reviewId: DRAFT_ID }
  const fromTerminal = async (draft: DraftRef): Promise<{ code: number; out: string }> => {
    const out: string[] = []
    const say = (text: string): void => void out.push(text)
    const code = await postDraftCommand(
      { args: ['acme/api#412'], io: { out: say, err: say }, ports: ports() },
      { where: 'terminal', draft },
    )
    return { code, out: out.join('') }
  }

  it('posts the draft the question named, and the history says where from', async () => {
    reviewed()
    github()
    assert.equal((await fromTerminal(DRAFT)).code, 0)
    assert.equal(writer.submitted().length, 1)
    assert.equal(
      store.listEvents(10).find((e) => e.kind === 'posted_draft')?.detail,
      'you posted the draft as a Comment review from the terminal',
    )
  })

  it('posts nothing, and asks GitHub nothing, when another draft took its place since the question', async () => {
    reviewed()
    github()
    // another commit, or another review of the same commit
    for (const other of [
      { ...DRAFT, head: sha(0xa2) },
      { ...DRAFT, reviewId: DRAFT_ID - 1 },
    ]) {
      assert.deepEqual(await fromTerminal(other), {
        code: 1,
        out: `prowlet: ${POST_REFUSALS.changed}\n`,
      })
    }
    assert.deepEqual(writer.calls, [])
    assert.deepEqual(gh.calls, [])
    assert.equal(store.listOutcomes('acme/api', 412)[0]?.kind, 'draft')
  })
})

describe('Post the draft: the success path', () => {
  it('submits the recorded review as a Comment, records the outcome, touches the notice and logs it', async () => {
    const jobId = reviewed()
    github()
    const result = await post()
    assert.equal(result.exit, 0)
    assert.equal(
      result.message,
      `posted the draft on acme/api#412 as a Comment review (commit ${HEAD.slice(0, 7)})`,
    )
    assert.deepEqual(writer.submitted(), [
      { repo: 'acme/api', number: 412, reviewId: DRAFT_ID, commitId: HEAD },
    ])
    // the writer's only calls: one submit, nothing that approves, creates or deletes
    assert.deepEqual(
      writer.calls.map((c) => c.method),
      ['submitPendingReview'],
    )
    const outcome = store.listOutcomes('acme/api', 412)[0]
    assert.equal(outcome?.kind, 'posted')
    assert.equal(outcome?.jobId, jobId)
    assert.equal(outcome?.outcomeAt, T0)
    assert.equal(store.listInboxCandidates(10).length, 0, 'the item left Needs you')
    const event = store.listEvents(10).find((e) => e.kind === 'posted_draft')
    assert.equal(event?.number, 412)
    assert.equal(event?.detail, 'you posted the draft as a Comment review from the window')
    assert.equal(event?.headSha, HEAD)
  })

  it('still says it posted when the local record cannot be updated, and says the record lagged', async () => {
    const expected = `${POSTED_SENTENCE('acme/api', 412, HEAD)}${RECORD_LAG}`
    for (const broken of [
      () => {
        throw new Error('database is locked')
      },
      () => false,
    ]) {
      store.close()
      store = await openWatchStore(':memory:')
      reviewed()
      github()
      writer = fakeWriter()
      storeOver = { markDraftPosted: broken }
      const result = await post()
      assert.equal(result.exit, 0)
      assert.equal(result.message, expected)
      assert.equal(writer.submitted().length, 1)
    }
  })

  it('treats a reply PRowlet cannot understand as ambiguous: look on GitHub first', async () => {
    reviewed()
    github()
    writer.submitWith(
      () =>
        ({
          ok: false,
          kind: 'bad_response',
          message: 'GitHub sent a reply that was not what was expected',
        }) as WriteFailure,
    )
    const result = await post()
    assert.equal(result.exit, 1)
    assert.equal(
      result.message,
      'GitHub sent a reply that was not what was expected; look at the pull request on GitHub before trying again',
    )
    assert.equal(store.listOutcomes('acme/api', 412)[0]?.kind, 'draft')
  })

  it('also posts a needs-you item that left a draft', async () => {
    reviewed('needs_you')
    github()
    assert.equal((await post()).exit, 0)
    assert.equal(writer.submitted().length, 1)
  })

  it('says to look at GitHub first when the write may have gone through, and records nothing', async () => {
    reviewed()
    github()
    writer.submitWith(
      () =>
        ({
          ok: false,
          kind: 'network',
          message: 'could not reach GitHub; will try again',
        }) as WriteFailure,
    )
    const result = await post()
    assert.equal(result.exit, 1)
    assert.match(
      result.message,
      /could not reach GitHub; will try again; look at the pull request on GitHub before trying again/,
    )
    assert.equal(store.listOutcomes('acme/api', 412)[0]?.kind, 'draft')
  })

  it("shows a plain refusal of the write as GitHub's fixed sentence", async () => {
    reviewed()
    github()
    writer.submitWith(
      () =>
        ({
          ok: false,
          kind: 'not_found',
          message: 'GitHub could not find the pull request or the review (404)',
        }) as WriteFailure,
    )
    const result = await post()
    assert.equal(result.message, 'GitHub could not find the pull request or the review (404)')
    assert.equal(store.listOutcomes('acme/api', 412)[0]?.kind, 'draft')
  })

  it('posts a second time never: after a success the outcome is posted, so the next ask finds no draft', async () => {
    reviewed()
    github()
    assert.equal((await post()).exit, 0)
    await refusedWithAfterPost()
  })
})

async function refusedWithAfterPost(): Promise<void> {
  const before = writer.calls.length
  const result = await post()
  assert.equal(result.exit, 1)
  assert.ok(result.message.startsWith(POST_REFUSALS.noDraft))
  assert.equal(writer.calls.length, before)
}
