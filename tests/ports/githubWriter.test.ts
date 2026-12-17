// Synthetic fixtures written from GitHub's public REST documentation for pull request reviews
// (https://docs.github.com/en/rest/pulls/reviews); no recorded reply, no live call.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { ReviewWriter, WriteFailure } from '../../src/core/review-writer-types.js'
import type { TokenSource } from '../../src/core/watch-ports.js'
import type { FetchLike } from '../../src/ports/github-http.js'
import { githubWriter } from '../../src/ports/githubWriter.js'

const SECRET = 'ghp_thisIsATestTokenNotARealOne0123456789'
const SHA = 'a'.repeat(40)

function tokens(fail = false): TokenSource & { invalidated: number } {
  const source = {
    invalidated: 0,
    get: () => (fail ? Promise.reject(new Error(`gh said ${SECRET}`)) : Promise.resolve(SECRET)),
    invalidate: () => void source.invalidated++,
  }
  return source
}

type Seen = { url: string; init: RequestInit }

function setup(reply: () => Response | Promise<Response>, source = tokens()) {
  const seen: Seen[] = []
  const fetchImpl: FetchLike = (url, init) => {
    seen.push({ url, init })
    return Promise.resolve(reply())
  }
  const writer: ReviewWriter = githubWriter({ tokens: source, fetchImpl })
  return { writer, seen, source }
}

const reply =
  (status: number, body: unknown, headers: Record<string, string> = {}) =>
  () =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })

function headersOf(init: RequestInit): Record<string, string> {
  return init.headers as Record<string, string>
}

function assertFailure(r: { ok: boolean }, kind: string): WriteFailure {
  assert.equal(r.ok, false)
  const f = r as WriteFailure
  assert.equal(f.kind, kind)
  assert.ok(!JSON.stringify(f).includes(SECRET), 'the token is in the result')
  return f
}

const pendingBody = {
  id: 80,
  node_id: 'MDE3',
  state: 'PENDING',
  commit_id: SHA,
  body: 'x',
  user: { login: 'riley' },
}
const create = {
  repo: 'Octo/Hello-World',
  number: 12,
  commitId: SHA,
  body: 'Looks fine.',
  comments: [],
}

const commentedBody = { ...pendingBody, state: 'COMMENTED' }

describe('createCommentReview', () => {
  it('posts one request to the reviews path whose event is COMMENT, with the commit, the text and the comments', async () => {
    const { writer, seen } = setup(reply(200, commentedBody))
    const r = await writer.createCommentReview({
      ...create,
      comments: [{ path: 'src/a.ts', line: 10, side: 'RIGHT', body: 'single line' }],
    })
    assert.deepEqual(r, { ok: true, reviewId: 80 })
    assert.equal(seen.length, 1)
    const { url, init } = seen[0] as Seen
    assert.equal(url, 'https://api.github.com/repos/octo/hello-world/pulls/12/reviews')
    assert.equal(init.method, 'POST')
    assert.deepEqual(JSON.parse(init.body as string), {
      commit_id: SHA,
      body: 'Looks fine.',
      comments: [{ path: 'src/a.ts', line: 10, side: 'RIGHT', body: 'single line' }],
      event: 'COMMENT',
    })
  })

  it('takes no event from its input: whatever an input says, COMMENT is what is sent', async () => {
    for (const event of ['APPROVE', 'REQUEST_CHANGES', 'COMMENT', undefined, 7, null]) {
      const { writer, seen } = setup(reply(200, commentedBody))
      await writer.createCommentReview({ ...create, event } as never)
      const sent = JSON.parse((seen[0] as Seen).init.body as string) as { event: string }
      assert.equal(sent.event, 'COMMENT', String(event))
    }
  })

  it('does not take a reply that is not a submitted Comment for one', async () => {
    const pending = setup(reply(200, pendingBody))
    assertFailure(await pending.writer.createCommentReview(create), 'bad_response')
    for (const state of ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED', 'commented', '']) {
      const odd = setup(reply(200, { ...commentedBody, state }))
      const f = assertFailure(await odd.writer.createCommentReview(create), 'bad_response')
      assert.equal(f.reviewId, 80, 'the caller is told a review exists')
    }
    const moved = setup(reply(200, { ...commentedBody, commit_id: 'b'.repeat(40) }))
    assertFailure(await moved.writer.createCommentReview(create), 'bad_response')
  })

  it('refuses the same bad input as a draft, before sending anything', async () => {
    const { writer, seen } = setup(reply(200, commentedBody))
    for (const input of [
      { ...create, commitId: 'abc' },
      { ...create, repo: 'nope' },
      { ...create, number: 0 },
      { ...create, comments: 'x' },
    ]) {
      assertFailure(await writer.createCommentReview(input as never), 'bad_request')
    }
    assert.equal(seen.length, 0)
  })

  it('maps GitHub’s refusals like a draft does', async () => {
    const pending = setup(
      reply(422, {
        message: 'x',
        errors: ['User can only have one pending review per pull request'],
      }),
    )
    assertFailure(await pending.writer.createCommentReview(create), 'pending_review_exists')
    assertFailure(await setup(reply(403, {})).writer.createCommentReview(create), 'forbidden')
    assertFailure(await setup(reply(500, {})).writer.createCommentReview(create), 'server')
  })
})

const approvedBody = { ...pendingBody, state: 'APPROVED' }

describe('createApprovalReview', () => {
  it('posts one request to the reviews path whose event is APPROVE, with the commit, the text and the comments', async () => {
    const { writer, seen } = setup(reply(200, approvedBody))
    const r = await writer.createApprovalReview({
      ...create,
      comments: [{ path: 'src/a.ts', line: 10, side: 'RIGHT', body: 'a nit' }],
    })
    assert.deepEqual(r, { ok: true, reviewId: 80 })
    assert.equal(seen.length, 1)
    const { url, init } = seen[0] as Seen
    assert.equal(url, 'https://api.github.com/repos/octo/hello-world/pulls/12/reviews')
    assert.equal(init.method, 'POST')
    assert.equal(headersOf(init)['authorization'], `Bearer ${SECRET}`)
    assert.deepEqual(JSON.parse(init.body as string), {
      commit_id: SHA,
      body: 'Looks fine.',
      comments: [{ path: 'src/a.ts', line: 10, side: 'RIGHT', body: 'a nit' }],
      event: 'APPROVE',
    })
  })

  it('takes no event from its input: whatever an input says, APPROVE is what is sent, and never REQUEST_CHANGES', async () => {
    for (const event of [
      'COMMENT',
      'REQUEST_CHANGES',
      'APPROVE',
      undefined,
      7,
      null,
      ['APPROVE'],
    ]) {
      const { writer, seen } = setup(reply(200, approvedBody))
      await writer.createApprovalReview({ ...create, event } as never)
      const sent = JSON.parse((seen[0] as Seen).init.body as string) as { event: string }
      assert.equal(sent.event, 'APPROVE', String(event))
    }
  })

  it('succeeds only when GitHub says the review is APPROVED and names the commit that was sent', async () => {
    for (const state of [
      'PENDING',
      'COMMENTED',
      'CHANGES_REQUESTED',
      'DISMISSED',
      'approved',
      '',
    ]) {
      const odd = setup(reply(200, { ...approvedBody, state }))
      const f = assertFailure(await odd.writer.createApprovalReview(create), 'bad_response')
      assert.equal(f.reviewId, 80, 'the caller is told a review exists')
    }
    const moved = setup(reply(200, { ...approvedBody, commit_id: 'b'.repeat(40) }))
    assertFailure(await moved.writer.createApprovalReview(create), 'bad_response')
    const noCommit = setup(reply(200, { id: 80, state: 'APPROVED' }))
    assertFailure(await noCommit.writer.createApprovalReview(create), 'bad_response')
    // a commit id in another case is the same commit
    const upper = setup(reply(200, { ...approvedBody, commit_id: SHA.toUpperCase() }))
    assert.deepEqual(await upper.writer.createApprovalReview(create), { ok: true, reviewId: 80 })
  })

  it('refuses the same bad input as a draft, before sending anything', async () => {
    const { writer, seen } = setup(reply(200, approvedBody))
    for (const input of [
      { ...create, commitId: 'abc' },
      { ...create, repo: 'nope' },
      { ...create, number: 0 },
      { ...create, comments: 'x' },
      { ...create, body: 'x'.repeat(65_537) },
    ]) {
      assertFailure(await writer.createApprovalReview(input as never), 'bad_request')
    }
    assert.equal(seen.length, 0)
  })

  it('maps GitHub’s refusals like the other creates, and never throws', async () => {
    assertFailure(await setup(reply(403, {})).writer.createApprovalReview(create), 'forbidden')
    assertFailure(await setup(reply(401, {})).writer.createApprovalReview(create), 'auth')
    assertFailure(await setup(reply(404, {})).writer.createApprovalReview(create), 'not_found')
    assertFailure(await setup(reply(500, {})).writer.createApprovalReview(create), 'server')
    assertFailure(
      await setup(reply(422, { message: 'x' })).writer.createApprovalReview(create),
      'rejected',
    )
    const down = githubWriter({
      tokens: tokens(),
      fetchImpl: () => Promise.reject(new Error('no route')),
    })
    assertFailure(await down.createApprovalReview(create), 'network')
    const noToken = setup(reply(200, approvedBody), tokens(true))
    assertFailure(await noToken.writer.createApprovalReview(create), 'token_unavailable')
  })
})

const changesBody = { ...pendingBody, state: 'CHANGES_REQUESTED' }

describe('createChangesReview', () => {
  it('posts one request to the reviews path whose event is REQUEST_CHANGES, with the commit, the text and the comments', async () => {
    const { writer, seen } = setup(reply(200, changesBody))
    const r = await writer.createChangesReview({
      ...create,
      comments: [{ path: 'src/a.ts', line: 10, side: 'RIGHT', body: 'a bug' }],
    })
    assert.deepEqual(r, { ok: true, reviewId: 80 })
    assert.equal(seen.length, 1)
    const { url, init } = seen[0] as Seen
    assert.equal(url, 'https://api.github.com/repos/octo/hello-world/pulls/12/reviews')
    assert.equal(init.method, 'POST')
    assert.equal(headersOf(init)['authorization'], `Bearer ${SECRET}`)
    assert.deepEqual(JSON.parse(init.body as string), {
      commit_id: SHA,
      body: 'Looks fine.',
      comments: [{ path: 'src/a.ts', line: 10, side: 'RIGHT', body: 'a bug' }],
      event: 'REQUEST_CHANGES',
    })
  })

  it('takes no event from its input: whatever an input says, REQUEST_CHANGES is what is sent', async () => {
    for (const event of [
      'COMMENT',
      'APPROVE',
      'REQUEST_CHANGES',
      undefined,
      7,
      null,
      ['COMMENT'],
    ]) {
      const { writer, seen } = setup(reply(200, changesBody))
      await writer.createChangesReview({ ...create, event } as never)
      const sent = JSON.parse((seen[0] as Seen).init.body as string) as { event: string }
      assert.equal(sent.event, 'REQUEST_CHANGES', String(event))
    }
  })

  it('succeeds only when GitHub says the review is CHANGES_REQUESTED and names the commit that was sent', async () => {
    for (const state of [
      'APPROVED',
      'COMMENTED',
      'PENDING',
      'DISMISSED',
      'changes_requested',
      '',
    ]) {
      const odd = setup(reply(200, { ...changesBody, state }))
      const f = assertFailure(await odd.writer.createChangesReview(create), 'bad_response')
      assert.equal(f.reviewId, 80, 'the caller is told a review exists')
    }
    const moved = setup(reply(200, { ...changesBody, commit_id: 'b'.repeat(40) }))
    assertFailure(await moved.writer.createChangesReview(create), 'bad_response')
    const noCommit = setup(reply(200, { id: 80, state: 'CHANGES_REQUESTED' }))
    assertFailure(await noCommit.writer.createChangesReview(create), 'bad_response')
    const upper = setup(reply(200, { ...changesBody, commit_id: SHA.toUpperCase() }))
    assert.deepEqual(await upper.writer.createChangesReview(create), { ok: true, reviewId: 80 })
  })

  it('refuses an empty or blank text before sending anything, because GitHub requires one for this event', async () => {
    const { writer, seen } = setup(reply(200, changesBody))
    for (const body of ['', '   ', '\n\t\n', '\u200b', ' \u200b\u200d\u2060\ufeff \u00a0']) {
      const f = assertFailure(await writer.createChangesReview({ ...create, body }), 'bad_request')
      assert.ok(f.message.includes('the review text is empty'), f.message)
    }
    assert.equal(seen.length, 0)
    // the other creates still take an empty text
    const comment = setup(reply(200, commentedBody))
    assert.equal((await comment.writer.createCommentReview({ ...create, body: '' })).ok, true)
  })

  it('only the request’s own text must show something: an inline comment or a dismissal message of invisible characters is judged as before', async () => {
    const invisible = '\u200b\ufeff'
    const withComment = setup(reply(200, commentedBody))
    const made = await withComment.writer.createCommentReview({
      ...create,
      comments: [{ path: 'src/a.ts', line: 10, side: 'RIGHT', body: invisible }],
    })
    assert.equal(made.ok, true, 'an inline comment that shows nothing is the publisher’s to avoid')
    const dismissal = setup(reply(200, { id: 80, state: 'DISMISSED' }))
    const dismissed = await dismissal.writer.dismissReview({
      repo: 'octo/hello-world',
      number: 12,
      reviewId: 80,
      message: invisible,
    })
    assert.equal(dismissed.ok, true)
    const blank = setup(reply(200, commentedBody))
    assertFailure(
      await blank.writer.createCommentReview({
        ...create,
        comments: [{ path: 'src/a.ts', line: 10, side: 'RIGHT', body: '  ' }],
      }),
      'bad_request',
    )
  })

  it('refuses the same bad input as the other creates, before sending anything', async () => {
    const { writer, seen } = setup(reply(200, changesBody))
    for (const input of [
      { ...create, commitId: 'abc' },
      { ...create, repo: 'nope' },
      { ...create, number: 0 },
      { ...create, comments: 'x' },
      { ...create, body: 'x'.repeat(65_537) },
      { ...create, body: 7 },
    ]) {
      assertFailure(await writer.createChangesReview(input as never), 'bad_request')
    }
    assert.equal(seen.length, 0)
  })

  it('maps GitHub’s refusals like the other creates, and never throws', async () => {
    assertFailure(await setup(reply(403, {})).writer.createChangesReview(create), 'forbidden')
    assertFailure(await setup(reply(401, {})).writer.createChangesReview(create), 'auth')
    assertFailure(await setup(reply(404, {})).writer.createChangesReview(create), 'not_found')
    assertFailure(await setup(reply(500, {})).writer.createChangesReview(create), 'server')
    assertFailure(
      await setup(reply(422, { message: 'x' })).writer.createChangesReview(create),
      'rejected',
    )
    const down = githubWriter({
      tokens: tokens(),
      fetchImpl: () => Promise.reject(new Error('no route')),
    })
    assertFailure(await down.createChangesReview(create), 'network')
    const noToken = setup(reply(200, changesBody), tokens(true))
    assertFailure(await noToken.writer.createChangesReview(create), 'token_unavailable')
  })
})

describe('each event is sent only by its own call', () => {
  it('whatever any call is given, an event is only ever sent by the one call that fixes it', async () => {
    let seed = 7
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    const junk: unknown[] = [
      'REQUEST_CHANGES',
      'APPROVE',
      'COMMENT',
      'request_changes',
      '',
      null,
      undefined,
      7,
      {},
      [],
      ['REQUEST_CHANGES'],
      { toString: () => 'REQUEST_CHANGES' },
    ]
    const pick = (): unknown => junk[rnd(junk.length)]
    let current = ''
    const sentBy: { call: string; body: string }[] = []
    const fetchImpl: FetchLike = (_url, init) => {
      sentBy.push({ call: current, body: typeof init.body === 'string' ? init.body : '' })
      return Promise.resolve(
        new Response(JSON.stringify({ id: 80, state: 'APPROVED', commit_id: SHA }), {
          status: 200,
        }),
      )
    }
    const writer = githubWriter({ tokens: tokens(), fetchImpl })
    const calls = [
      'createPendingReview',
      'createCommentReview',
      'createApprovalReview',
      'createChangesReview',
      'dismissReview',
      'deletePendingReview',
      'submitPendingReview',
    ] as const
    for (let n = 0; n < 1500; n++) {
      const input = {
        ...create,
        event: pick(),
        state: pick(),
        review_event: pick(),
        comments:
          rnd(4) === 0 ? [{ path: 'a', line: 1, side: 'RIGHT', body: 'x', event: pick() }] : [],
        reviewId: 80,
        message: 'm',
      } as never
      for (const call of calls) {
        current = call
        await writer[call](input)
      }
    }
    assert.ok(sentBy.length > 1000, 'requests were really made')
    const only: Record<string, string | undefined> = {
      createPendingReview: undefined,
      createCommentReview: 'COMMENT',
      createApprovalReview: 'APPROVE',
      createChangesReview: 'REQUEST_CHANGES',
      dismissReview: undefined,
      deletePendingReview: undefined,
      submitPendingReview: 'COMMENT',
    }
    for (const { call, body } of sentBy) {
      if (body === '') continue
      const sent = JSON.parse(body) as { event?: string }
      assert.equal(sent.event, only[call], `${call}: ${body}`)
      if (call !== 'createChangesReview') assert.ok(!body.includes('REQUEST_CHANGES'), body)
    }
    for (const call of calls) {
      const events = new Set(
        sentBy
          .filter((b) => b.call === call && b.body !== '')
          .map((b) => (JSON.parse(b.body) as { event?: string }).event),
      )
      if (call === 'createChangesReview' || call === 'createApprovalReview')
        assert.deepEqual([...events], [only[call]], call)
    }
  })
})

describe('createPendingReview', () => {
  it('posts to the reviews path with the commit, the text, the comments and no event', async () => {
    const { writer, seen } = setup(reply(200, pendingBody))
    const r = await writer.createPendingReview({
      ...create,
      comments: [
        { path: 'src/a.ts', line: 10, side: 'RIGHT', body: 'single line' },
        { path: 'src/b.ts', line: 20, side: 'RIGHT', body: 'range', startLine: 15 },
        {
          path: 'src/c.ts',
          line: 5,
          side: 'RIGHT',
          body: 'across',
          startLine: 2,
          startSide: 'LEFT',
        },
      ],
    })
    assert.deepEqual(r, { ok: true, reviewId: 80 })
    assert.equal(seen.length, 1)
    const { url, init } = seen[0] as Seen
    assert.equal(url, 'https://api.github.com/repos/octo/hello-world/pulls/12/reviews')
    assert.equal(init.method, 'POST')
    assert.equal(init.redirect, 'manual')
    const h = headersOf(init)
    assert.equal(h['authorization'], `Bearer ${SECRET}`)
    assert.equal(h['accept'], 'application/vnd.github+json')
    assert.equal(h['x-github-api-version'], '2022-11-28')
    assert.equal(h['content-type'], 'application/json')
    assert.ok(!url.includes(SECRET))
    const body = JSON.parse(init.body as string) as Record<string, unknown>
    assert.equal('event' in body, false)
    assert.deepEqual(body, {
      commit_id: SHA,
      body: 'Looks fine.',
      comments: [
        { path: 'src/a.ts', line: 10, side: 'RIGHT', body: 'single line' },
        {
          path: 'src/b.ts',
          line: 20,
          side: 'RIGHT',
          body: 'range',
          start_line: 15,
          start_side: 'RIGHT',
        },
        {
          path: 'src/c.ts',
          line: 5,
          side: 'RIGHT',
          body: 'across',
          start_line: 2,
          start_side: 'LEFT',
        },
      ],
    })
  })

  it('lower-cases an upper-case commit id', async () => {
    const { writer, seen } = setup(reply(200, pendingBody))
    await writer.createPendingReview({ ...create, commitId: 'ABCDEF0123'.padEnd(40, 'F') })
    const body = JSON.parse((seen[0] as Seen).init.body as string) as { commit_id: string }
    assert.equal(body.commit_id, 'abcdef0123'.padEnd(40, 'f'))
  })

  it('maps a pending review that already exists to its own kind', async () => {
    const { writer } = setup(
      reply(422, {
        message: 'Unprocessable Entity',
        errors: ['User can only have one pending review per pull request'],
        documentation_url: 'https://docs.github.com/rest/pulls/reviews',
      }),
    )
    const f = assertFailure(await writer.createPendingReview(create), 'pending_review_exists')
    assert.equal(f.status, 422)
    assert.equal(f.message, 'a pending review by this account already exists on the pull request')
  })

  it('maps a line that is not in the diff, and a commit that is not in the pull request', async () => {
    const line = setup(
      reply(422, {
        message: 'Unprocessable Entity',
        errors: ['Pull request review thread line must be part of the diff'],
      }),
    )
    assertFailure(await line.writer.createPendingReview(create), 'line_not_in_diff')
    const hunk = setup(
      reply(422, {
        message: 'Validation Failed',
        errors: [{ message: 'start_line must be part of the same hunk as line' }],
      }),
    )
    assertFailure(await hunk.writer.createPendingReview(create), 'line_not_in_diff')
    const commit = setup(
      reply(422, {
        message: 'Unprocessable Entity',
        errors: ['commit_id is not part of the pull request'],
      }),
    )
    assertFailure(await commit.writer.createPendingReview(create), 'commit_not_in_pull_request')
  })

  it('maps any other 422 to rejected without GitHub text', async () => {
    const { writer } = setup(reply(422, { message: 'Body is too creative ghp_leak', errors: [] }))
    const f = assertFailure(await writer.createPendingReview(create), 'rejected')
    assert.equal(f.message, 'GitHub rejected the request (422)')
    assert.ok(!f.message.includes('creative'))
  })

  it('fails when the reply does not show a pending review', async () => {
    const odd = setup(reply(200, { id: 81, state: 'COMMENTED' }))
    const f = assertFailure(await odd.writer.createPendingReview(create), 'bad_response')
    assert.equal(f.reviewId, 81)
    const moved = setup(reply(200, { ...pendingBody, commit_id: 'b'.repeat(40) }))
    const m = assertFailure(await moved.writer.createPendingReview(create), 'bad_response')
    assert.equal(m.reviewId, 80)
    const unsaid = setup(reply(200, { id: 82, state: 'PENDING' }))
    assert.equal(
      assertFailure(await unsaid.writer.createPendingReview(create), 'bad_response').reviewId,
      82,
    )
    const none = setup(reply(200, { nothing: true }))
    assertFailure(await none.writer.createPendingReview(create), 'bad_response')
    const html = setup(reply(200, '<html>'))
    assertFailure(await html.writer.createPendingReview(create), 'bad_response')
  })

  it('refuses bad input before any request', async () => {
    const { writer, seen } = setup(reply(200, pendingBody))
    const bad = [
      { ...create, repo: 'octo' },
      { ...create, repo: 'octo/hello/world' },
      { ...create, repo: '../etc/passwd' },
      { ...create, repo: 'oc to/hello' },
      { ...create, repo: 'octo/..' },
      { ...create, repo: '-octo/hello' },
      { ...create, number: 0 },
      { ...create, number: -3 },
      { ...create, number: 1.5 },
      { ...create, number: Number.MAX_SAFE_INTEGER + 2 },
      { ...create, number: Number.NaN },
      { ...create, commitId: 'abc' },
      { ...create, commitId: 'g'.repeat(40) },
      { ...create, commitId: `${SHA}0` },
      { ...create, body: 'x'.repeat(65_537) },
      { ...create, comments: [{ path: '', line: 1, side: 'RIGHT' as const, body: 'x' }] },
      { ...create, comments: [{ path: 'a\0b', line: 1, side: 'RIGHT' as const, body: 'x' }] },
      { ...create, comments: [{ path: 'a', line: 0, side: 'RIGHT' as const, body: 'x' }] },
      { ...create, comments: [{ path: 'a', line: 1, side: 'MIDDLE' as 'LEFT', body: 'x' }] },
      { ...create, comments: [{ path: 'a', line: 1, side: 'RIGHT' as const, body: '  ' }] },
      {
        ...create,
        comments: [{ path: 'a', line: 3, side: 'RIGHT' as const, body: 'x', startLine: 3 }],
      },
      {
        ...create,
        comments: [{ path: 'a', line: 3, side: 'RIGHT' as const, body: 'x', startLine: 0 }],
      },
      {
        ...create,
        comments: [
          { path: 'a', line: 3, side: 'RIGHT' as const, body: 'x', startSide: 'LEFT' as const },
        ],
      },
    ]
    for (const input of bad) {
      const f = assertFailure(await writer.createPendingReview(input), 'bad_request')
      assert.match(f.message, /^the review request was not sent: /)
      assert.equal(f.status, undefined)
    }
    assert.equal(seen.length, 0)
  })

  it('refuses a line past ten million and a start line past it', async () => {
    const { writer, seen } = setup(reply(200, pendingBody))
    const line = (extra: object) => ({
      path: 'a',
      line: 5,
      side: 'RIGHT' as const,
      body: 'x',
      ...extra,
    })
    for (const c of [line({ line: 9e15 }), line({ line: 10_000_001 }), line({ startLine: 1.5 })])
      assertFailure(await writer.createPendingReview({ ...create, comments: [c] }), 'bad_request')
    const ok = await writer.createPendingReview({
      ...create,
      comments: [line({ line: 10_000_000 })],
    })
    assert.equal(ok.ok, true)
    assert.equal(seen.length, 1)
  })

  it('refuses more than 100 comments, and sends exactly 100', async () => {
    const many = (n: number) =>
      Array.from({ length: n }, () => ({
        path: 'a.ts',
        line: 5,
        side: 'RIGHT' as const,
        body: 'x',
      }))
    const { writer, seen } = setup(reply(200, pendingBody))
    const f = assertFailure(
      await writer.createPendingReview({ ...create, comments: many(101) }),
      'bad_request',
    )
    assert.equal(f.message, 'the review request was not sent: there are more than 100 comments')
    assert.equal(seen.length, 0)
    const ok = await writer.createPendingReview({ ...create, comments: many(100) })
    assert.equal(ok.ok, true)
    assert.equal(seen.length, 1)
  })

  it('never puts the offending input in the sentence', async () => {
    const { writer } = setup(reply(200, pendingBody))
    const f = assertFailure(
      await writer.createPendingReview({ ...create, repo: 'evil/ghp_x y' }),
      'bad_request',
    )
    assert.ok(!f.message.includes('evil'))
  })
})

describe('dismissReview', () => {
  it('puts the message to the dismissals path', async () => {
    const { writer, seen } = setup(reply(200, { id: 80, state: 'DISMISSED' }))
    const r = await writer.dismissReview({
      repo: 'octo/hello-world',
      number: 12,
      reviewId: 80,
      message: 'The head moved.',
    })
    assert.deepEqual(r, { ok: true, reviewId: 80, state: 'DISMISSED' })
    const { url, init } = seen[0] as Seen
    assert.equal(
      url,
      'https://api.github.com/repos/octo/hello-world/pulls/12/reviews/80/dismissals',
    )
    assert.equal(init.method, 'PUT')
    assert.deepEqual(JSON.parse(init.body as string), { message: 'The head moved.' })
  })

  it('refuses an empty message before any request', async () => {
    const { writer, seen } = setup(reply(200, {}))
    assertFailure(
      await writer.dismissReview({
        repo: 'octo/hello-world',
        number: 12,
        reviewId: 80,
        message: ' ',
      }),
      'bad_request',
    )
    assert.equal(seen.length, 0)
  })

  it('maps another 422 (a review that cannot be dismissed) to rejected', async () => {
    const { writer } = setup(reply(422, { message: 'Can not dismiss a pending review' }))
    assertFailure(
      await writer.dismissReview({
        repo: 'octo/hello-world',
        number: 12,
        reviewId: 80,
        message: 'x',
      }),
      'rejected',
    )
  })
})

describe('deletePendingReview', () => {
  it('sends DELETE to the review path with no body', async () => {
    const { writer, seen } = setup(reply(200, pendingBody))
    const r = await writer.deletePendingReview({
      repo: 'octo/hello-world',
      number: 12,
      reviewId: 80,
    })
    assert.deepEqual(r, { ok: true })
    const { url, init } = seen[0] as Seen
    assert.equal(url, 'https://api.github.com/repos/octo/hello-world/pulls/12/reviews/80')
    assert.equal(init.method, 'DELETE')
    assert.equal(init.body, undefined)
    assert.equal(headersOf(init)['content-type'], undefined)
    assert.equal(headersOf(init)['authorization'], `Bearer ${SECRET}`)
  })

  it('maps a submitted review (422) to rejected and a missing one to not_found', async () => {
    const submitted = setup(
      reply(422, { message: 'Can not delete a non-pending pull request review' }),
    )
    assertFailure(
      await submitted.writer.deletePendingReview({
        repo: 'octo/hello-world',
        number: 12,
        reviewId: 80,
      }),
      'rejected',
    )
    const missing = setup(reply(404, { message: 'Not Found' }))
    assertFailure(
      await missing.writer.deletePendingReview({
        repo: 'octo/hello-world',
        number: 12,
        reviewId: 80,
      }),
      'not_found',
    )
  })
})

describe('submitPendingReview', () => {
  const ids = { repo: 'Octo/Hello-World', number: 12, reviewId: 80, commitId: SHA }

  it('posts to the review events path with the event fixed to COMMENT and nothing else', async () => {
    const { writer, seen } = setup(reply(200, commentedBody))
    const r = await writer.submitPendingReview(ids)
    assert.deepEqual(r, { ok: true, reviewId: 80 })
    const { url, init } = seen[0] as Seen
    assert.equal(url, 'https://api.github.com/repos/octo/hello-world/pulls/12/reviews/80/events')
    assert.equal(init.method, 'POST')
    assert.deepEqual(JSON.parse(init.body as string), { event: 'COMMENT' })
    assert.equal(headersOf(init)['authorization'], `Bearer ${SECRET}`)
  })

  it('never takes an event from its caller', async () => {
    const { writer, seen } = setup(reply(200, commentedBody))
    await writer.submitPendingReview({
      ...ids,
      event: 'APPROVE',
      state: 'REQUEST_CHANGES',
    } as never)
    assert.deepEqual(JSON.parse((seen[0] as Seen).init.body as string), { event: 'COMMENT' })
  })

  it('succeeds only when GitHub says this review is now commented', async () => {
    for (const body of [
      { ...pendingBody, state: 'APPROVED' },
      { ...pendingBody, state: 'PENDING' },
      { ...commentedBody, id: 81 },
      null,
    ]) {
      const { writer } = setup(reply(200, body))
      assertFailure(await writer.submitPendingReview(ids), 'bad_response')
    }
  })

  it('refuses an answer for another commit than the one named, and one with no commit', async () => {
    const bare = { id: 80, state: 'COMMENTED' }
    for (const body of [{ ...commentedBody, commit_id: 'b'.repeat(40) }, bare]) {
      const { writer } = setup(reply(200, body))
      assertFailure(await writer.submitPendingReview(ids), 'bad_response')
    }
    const upper = setup(reply(200, { ...commentedBody, commit_id: SHA.toUpperCase() }))
    assert.deepEqual(await upper.writer.submitPendingReview(ids), { ok: true, reviewId: 80 })
  })

  it('maps a review that was already submitted (422) to rejected and a missing one to not_found', async () => {
    assertFailure(
      await setup(reply(422, { message: 'Unprocessable' })).writer.submitPendingReview(ids),
      'rejected',
    )
    assertFailure(
      await setup(reply(404, { message: 'Not Found' })).writer.submitPendingReview(ids),
      'not_found',
    )
  })

  it('refuses a request that is not well formed without sending anything', async () => {
    const { writer, seen } = setup(reply(200, commentedBody))
    for (const bad of [
      null,
      { ...ids, repo: 'not a repo' },
      { ...ids, number: 0 },
      { ...ids, reviewId: -1 },
      { repo: ids.repo, number: ids.number },
      { ...ids, commitId: 'abc' },
      { repo: ids.repo, number: ids.number, reviewId: 80 },
    ]) {
      assertFailure(await writer.submitPendingReview(bad as never), 'bad_request')
    }
    assert.equal(seen.length, 0)
  })
})

describe('failures common to every operation', () => {
  const del = { repo: 'octo/hello-world', number: 12, reviewId: 80 }

  it('maps each status to its kind and sentence', async () => {
    const cases: [number, string, Record<string, string>][] = [
      [401, 'auth', {}],
      [403, 'forbidden', {}],
      [404, 'not_found', {}],
      [429, 'rate_limited', { 'retry-after': '7' }],
      [403, 'rate_limited', { 'x-ratelimit-remaining': '0' }],
      [403, 'rate_limited', { 'retry-after': '60' }],
      [500, 'server', {}],
      [502, 'server', {}],
      [503, 'server', {}],
      [408, 'server', {}],
      [409, 'server', {}],
      [423, 'server', {}],
      [425, 'server', {}],
      [499, 'server', {}],
      [400, 'rejected', {}],
      [405, 'rejected', {}],
      [410, 'rejected', {}],
      [451, 'rejected', {}],
    ]
    for (const [status, kind, headers] of cases) {
      const { writer } = setup(
        reply(status, { message: 'GitHub says ghp_nope secret words' }, headers),
      )
      const f = assertFailure(await writer.deletePendingReview(del), kind)
      assert.equal(f.status, status)
      assert.ok(!/secret words|ghp_nope/.test(f.message))
    }
  })

  it('gives the wait GitHub asked for', async () => {
    const { writer } = setup(reply(429, {}, { 'retry-after': '7' }))
    const f = assertFailure(await writer.deletePendingReview(del), 'rate_limited')
    assert.equal(f.retryAfterMs, 7000)
  })

  it('cuts a wait longer than an hour to an hour, from every header', async () => {
    const far = String(Math.floor(Date.now() / 1000) + 10 * 3600)
    const cases: Record<string, string>[] = [
      { 'retry-after': '99999999999' },
      { 'retry-after': new Date(Date.now() + 10 * 3600_000).toUTCString() },
      { 'x-ratelimit-reset': far },
    ]
    for (const headers of cases) {
      const { writer } = setup(reply(429, {}, headers))
      const f = assertFailure(await writer.deletePendingReview(del), 'rate_limited')
      assert.equal(f.retryAfterMs, 3_600_000)
    }
    const { writer } = setup(reply(429, {}, { 'retry-after': '3600' }))
    const exact = assertFailure(await writer.deletePendingReview(del), 'rate_limited')
    assert.equal(exact.retryAfterMs, 3_600_000)
  })

  it('makes the token source forget a rejected token', async () => {
    const { writer, source } = setup(reply(401, { message: 'Bad credentials' }))
    await writer.deletePendingReview(del)
    assert.equal(source.invalidated, 1)
  })

  it('does not follow a redirect', async () => {
    const { writer, seen } = setup(
      () => new Response(null, { status: 307, headers: { location: 'https://evil.example/' } }),
    )
    const f = assertFailure(await writer.deletePendingReview(del), 'bad_response')
    assert.equal(f.status, 307)
    assert.equal(seen.length, 1)
    assert.equal((seen[0] as Seen).init.redirect, 'manual')
  })

  it('maps a thrown fetch to network without its message', async () => {
    const { writer } = setup(() => {
      throw new Error(`connect failed with ${SECRET}`)
    })
    const f = assertFailure(await writer.deletePendingReview(del), 'network')
    assert.equal(f.message, 'could not reach GitHub; will try again')
  })

  it('maps a response that is too large to bad_response', async () => {
    const { writer } = setup(reply(200, 'x'.repeat(1024 * 1024 + 1)))
    assertFailure(await writer.deletePendingReview(del), 'bad_response')
  })

  it('maps a token that cannot be had to token_unavailable, with no request and no token in the result', async () => {
    const { writer, seen } = setup(reply(200, {}), tokens(true))
    const f = assertFailure(await writer.deletePendingReview(del), 'token_unavailable')
    assert.equal(f.message, 'the GitHub token could not be had; run `gh auth login`')
    assert.equal(seen.length, 0)
  })

  it('gives a default wait when Retry-After is empty, not a number, or missing', async () => {
    for (const headers of [{ 'retry-after': '' }, { 'retry-after': 'soon' }, {}]) {
      const { writer } = setup(reply(429, {}, headers))
      const f = assertFailure(await writer.deletePendingReview(del), 'rate_limited')
      assert.equal(f.retryAfterMs, 60_000)
    }
    const date = new Date(Date.now() + 30_000).toUTCString()
    const { writer } = setup(reply(429, {}, { 'retry-after': date }))
    const f = assertFailure(await writer.deletePendingReview(del), 'rate_limited')
    assert.ok((f.retryAfterMs ?? 0) > 0 && (f.retryAfterMs ?? 0) <= 30_000)
    const reset = String(Math.floor(Date.now() / 1000) + 120)
    const r = setup(reply(403, {}, { 'retry-after': '', 'x-ratelimit-reset': reset }))
    const g = assertFailure(await r.writer.deletePendingReview(del), 'rate_limited')
    assert.ok((g.retryAfterMs ?? 0) > 100_000 && (g.retryAfterMs ?? 0) <= 120_000)
  })

  it('stops reading a reply at the cap, and refuses by Content-Length without reading', async () => {
    let pulled = 0
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++
        controller.enqueue(new Uint8Array(256 * 1024))
      },
    })
    const a = setup(() => new Response(endless, { status: 200 }))
    assertFailure(await a.writer.deletePendingReview(del), 'bad_response')
    assert.ok(pulled <= 8, `read ${pulled} chunks of an endless reply`)
    const b = setup(
      () =>
        new Response(new ReadableStream<Uint8Array>(), {
          status: 200,
          headers: { 'content-length': '5000000' },
        }),
    )
    assertFailure(await b.writer.deletePendingReview(del), 'bad_response')
  })

  it('never throws on malformed input: it answers bad_request or internal', async () => {
    const { writer, seen } = setup(reply(200, pendingBody))
    const bad = (x: unknown) => x as never
    const results = [
      await writer.createPendingReview(bad({ ...create, comments: [null] })),
      await writer.createPendingReview(bad({ ...create, comments: [7] })),
      await writer.createPendingReview(bad({ ...create, comments: [[]] })),
      await writer.createPendingReview(bad({ ...create, repo: undefined })),
      await writer.createPendingReview(bad({ ...create, repo: 5 })),
      await writer.createPendingReview(bad(null)),
      await writer.createPendingReview(bad(undefined)),
      await writer.createPendingReview(bad('x')),
      await writer.dismissReview(bad(null)),
      await writer.deletePendingReview(bad(null)),
      await writer.deletePendingReview(bad({ repo: {}, number: 1, reviewId: 2 })),
    ]
    for (const r of results) assertFailure(r, 'bad_request')
    assert.equal(seen.length, 0)
  })

  it('turns an error thrown from inside an operation into the internal failure', async () => {
    const { writer, seen } = setup(reply(200, pendingBody))
    const trap = {
      ...create,
      get body(): string {
        throw new Error(`boom ${SECRET}`)
      },
    }
    const f = assertFailure(await writer.createPendingReview(trap), 'internal')
    assert.equal(
      f.message,
      'the review writer hit an unexpected error; check the pull request for a review',
    )
    assert.equal(seen.length, 0)
  })

  it('has a fixed sentence for every kind', async () => {
    const { writer } = setup(reply(422, { errors: ['x'] }))
    const f = await writer.createPendingReview({ ...create, number: 0 })
    assert.equal(
      (f as WriteFailure).message,
      'the review request was not sent: the pull request number is not a positive whole number',
    )
  })
})
