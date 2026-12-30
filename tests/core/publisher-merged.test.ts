// The publisher's last look on a pull request that ended while it was read: merged means one Comment that says so
// (or nothing, where the review would have been a draft), closed without merging means nothing at all. Whatever
// was decided, a merged pull request is never approved and never gets a request for changes. A recording writer.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { asCleanedFinding, publish } from '../../src/core/publisher.js'
import type {
  ApproveInput,
  ChangesInput,
  CommentInput,
  DraftInput,
  LivePull,
  NotPostedWhy,
  PublishInput,
} from '../../src/core/publisher.js'
import type { Finding } from '../../src/core/findings.js'
import { finding } from '../findingFixtures.js'
import { fakeWriter } from '../fakeWriter.js'

const HEAD = '0123456789abcdef0123456789abcdef01234567'
const LATER = 'f'.repeat(40)
const OWNER = 'octocat'
const REPO = 'octo/hello-world'

const MERGED_TITLE = '### 👀 Merged while it was being read'
const LATER_SENTENCE = ' The review read 0123456; later commits were not read.'
const NOTHING = 'Nothing needs a follow-up.'
const ONE = 'One comment is worth a look in a follow-up.'

const clean = (f: Finding) => {
  const made = asCleanedFinding(f)
  assert.ok(made !== null)
  return made
}

const open: LivePull = {
  repo: REPO,
  number: 12,
  state: 'open',
  merged: false,
  draft: false,
  headSha: HEAD,
  labels: [],
  author: { login: 'riley', isBot: false },
  requestedUsers: [OWNER],
  requestedTeamIds: [],
  repositoryId: '5001',
}
const merged: LivePull = { ...open, state: 'closed', merged: true }
const mergedLater: LivePull = { ...merged, headSha: LATER }
const closed: LivePull = { ...open, state: 'closed' }

const DECISIONS = {
  comment: { kind: 'comment', reason: 'findings' },
  clean: { kind: 'comment', reason: 'no_blocking', notApproved: 'switch_off' },
  unreread: { kind: 'comment', reason: 'findings', notApproved: 'light_read' },
  stands: { kind: 'comment', reason: 'findings', requestStands: true },
  approve: { kind: 'approve', reason: 'approved' },
  approveMinors: { kind: 'approve', reason: 'approved_with_comments' },
  request: { kind: 'request-changes', reason: 'findings' },
  draft: { kind: 'draft', reason: 'gate_revise' },
  needsYou: { kind: 'needs-you', reason: 'fork', summary: 'from a fork', draftAllowed: true },
  needsYouNoDraft: { kind: 'needs-you', reason: 'fork', summary: 'x', draftAllowed: false },
  silent: { kind: 'silent', reason: 'nothing', noFindingsDue: false },
} as const
type Name = keyof typeof DECISIONS
const NAMES = Object.keys(DECISIONS) as Name[]

type Over = {
  blocking?: boolean
  nits?: boolean
  paused?: NotPostedWhy
  viewer?: string
}

function build(name: Name, live: LivePull, over: Over = {}) {
  const w = fakeWriter()
  const asked: string[] = []
  const note = (what: string) => {
    asked.push(what)
  }
  const blocking = over.blocking ?? name !== 'clean'
  const input = {
    decision: DECISIONS[name],
    reviewedHead: HEAD,
    job: { repo: REPO, number: 12, head: HEAD },
    findings: {
      blocking: blocking ? [clean(finding('a', { severity: 'major' }))] : [],
      questions: [],
      dropped: [],
      nits: over.nits === true ? [clean(finding('n', { severity: 'nit', line: 20 }))] : [],
      requesting: blocking ? ['a'] : [],
    },
    lensesRan: ['correctness'],
    changedFiles: 3,
    notOpened: [],
    deleted: [],
    binary: [],
    footerStyle: 'one_line',
    stateNotes: [
      {
        text: 'Not approvable until the checks pass.',
        blocks: true,
        ownerSide: false,
        ownLimit: false,
      },
    ],
    ownerLogin: OWNER,
    viewerLogin: over.viewer ?? OWNER,
    readPull: () => Promise.resolve(live),
    writer: w.writer,
    requestWriter: w.writer,
    beforeSubmit: () => {
      note('beforeSubmit')
      return Promise.resolve(over.paused ?? null)
    },
    beforeApprove: () => {
      note('beforeApprove')
      return Promise.resolve(null)
    },
    logApproval: () => {
      note('logApproval')
      return Promise.resolve('logged' as const)
    },
    beforeRequest: () => {
      note('beforeRequest')
      return Promise.resolve(null)
    },
    logRequest: () => {
      note('logRequest')
      return Promise.resolve('logged' as const)
    },
    adoptOrphan: () => {
      note('adoptOrphan')
      return Promise.resolve('none' as const)
    },
    lookUpPosted: () => Promise.resolve(null),
  } as unknown as PublishInput & (DraftInput | CommentInput | ApproveInput | ChangesInput)
  return { input, w, asked }
}

const writes = (w: ReturnType<typeof fakeWriter>) => w.calls.map((c) => c.method)
const POSTABLE: Name[] = [
  'comment',
  'clean',
  'unreread',
  'stands',
  'approve',
  'approveMinors',
  'request',
]

describe('the last look on a merged pull request', () => {
  for (const name of POSTABLE) {
    for (const [what, live, later] of [
      ['at the commit read', merged, ''],
      ['with a later commit', mergedLater, LATER_SENTENCE],
    ] as const) {
      it(`posts ${name} as a Comment on the commit read, merged ${what}`, async () => {
        const { input, w, asked } = build(name, live)
        const result = await publish(input)
        assert.equal(result.kind, 'posted')
        assert.deepEqual(result.kind === 'posted' && result.merged, {
          laterHead: live === mergedLater,
        })
        assert.deepEqual(writes(w), ['createCommentReview'])
        const call = w.commented()[0]
        assert.equal(call?.commitId, HEAD)
        const lines = (call?.body ?? '').split('\n')
        const said = name === 'clean' ? NOTHING : ONE
        assert.deepEqual([lines[0], lines[2]], [MERGED_TITLE, `${said}${later}`], call?.body)
        for (const never of [
          /not approved/i,
          /approvable/i,
          /changes requested/i,
          /request for changes stands/,
          /Approved/,
        ]) {
          assert.doesNotMatch(call?.body ?? '', never)
        }
        // only the Comment's own last look is asked: no approval or request look, and no record
        assert.deepEqual(asked, ['beforeSubmit'])
      })
    }
  }

  it('keeps the whole body of a short review but the reason', async () => {
    const { input, w } = build('clean', merged, { nits: true })
    await publish(input)
    assert.deepEqual((w.commented()[0]?.body ?? '').split('\n').slice(0, 3), [
      MERGED_TITLE,
      '',
      // a nit is listed below, so the review does not say that nothing needs a follow-up
      'None of the comments needs a follow-up right away.',
    ])
    assert.match(w.commented()[0]?.body ?? '', /<summary>1 nit<\/summary>/)
  })

  for (const name of ['draft', 'needsYou'] as const) {
    it(`makes no draft for ${name}`, async () => {
      const { input, w } = build(name, merged)
      const result = await publish(input)
      assert.equal(result.kind, 'merged_not_posted')
      assert.deepEqual(writes(w), [])
    })
  }

  for (const why of ['paused', 'setting_changed', 'skipped', 'unreadable'] as const) {
    it(`writes nothing when the last look says ${why}`, async () => {
      for (const name of POSTABLE) {
        const { input, w } = build(name, merged, { paused: why })
        const result = await publish(input)
        assert.equal(result.kind, 'merged_not_posted')
        assert.equal(result.kind === 'merged_not_posted' && result.why, why)
        assert.deepEqual(writes(w), [])
      }
    })
  }

  it("writes nothing on the owner's own pull request, and nothing where no draft is allowed", async () => {
    const own = build('comment', merged, { viewer: 'riley' })
    assert.equal((await publish(own.input)).kind, 'own_pull_request')
    assert.deepEqual(writes(own.w), [])
    const held = build('needsYouNoDraft', merged)
    assert.equal((await publish(held.input)).kind, 'needs_you_no_write')
    assert.deepEqual(writes(held.w), [])
  })

  it('falls back to the body alone when an inline comment is refused', async () => {
    const { input, w } = build('approveMinors', merged)
    let calls = 0
    w.commentWith(() =>
      ++calls === 1
        ? { ok: false, kind: 'line_not_in_diff', message: 'no' }
        : { ok: true, reviewId: 7 },
    )
    const result = await publish(input)
    assert.equal(result.kind, 'posted')
    assert.equal(w.commented()[1]?.comments.length, 0)
    assert.equal((w.commented()[1]?.body ?? '').split('\n')[0], MERGED_TITLE)
  })
})

describe('the last look on an open and on a closed pull request', () => {
  it('is as before on an open one: the approval, the request, the Comment and the draft', async () => {
    const expected: Partial<Record<Name, string>> = {
      comment: 'createCommentReview',
      approve: 'createApprovalReview',
      request: 'createChangesReview',
      draft: 'createPendingReview',
    }
    for (const [name, method] of Object.entries(expected)) {
      const { input, w } = build(name as Name, open)
      await publish(input)
      assert.deepEqual(writes(w), [method])
      assert.doesNotMatch(w.calls.map((c) => (c.input as { body: string }).body).join(), /merged/i)
    }
  })

  it('writes nothing on a pull request closed without merging, whatever was decided', async () => {
    for (const name of NAMES) {
      const { input, w, asked } = build(name, closed)
      const result = await publish(input)
      const kind =
        name === 'silent' ? 'silent' : name === 'needsYouNoDraft' ? 'needs_you_no_write' : 'closed'
      assert.equal(result.kind, kind, name)
      assert.deepEqual(writes(w), [], name)
      assert.deepEqual(asked, [], name)
    }
  })
})

describe('property: a merged pull request never reaches an approval or a request for changes', () => {
  it('holds over 3000 seeded random decisions', async () => {
    let seed = 20261224
    const rand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 4294967296
    }
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T
    const seen = new Set<string>()
    for (let n = 0; n < 3000; n++) {
      const name = pick(NAMES)
      const live = pick([
        merged,
        mergedLater,
        { ...merged, draft: true },
        { ...merged, state: 'open' as const },
      ])
      const over: Over = {
        blocking: rand() < 0.5,
        nits: rand() < 0.5,
        ...(rand() < 0.2 ? { paused: pick(['paused', 'skipped'] as const) } : {}),
      }
      const { input, w, asked } = build(name, live, over)
      const answer = pick(['ok', 'rejected', 'line_not_in_diff', 'server'] as const)
      if (answer !== 'ok') w.commentWith(() => ({ ok: false, kind: answer, message: 'no' }))
      await publish(input)
      for (const call of writes(w)) assert.equal(call, 'createCommentReview', `${n} ${name}`)
      for (const what of asked) assert.equal(what, 'beforeSubmit', `${n} ${name}`)
      seen.add(name)
    }
    assert.equal(seen.size, NAMES.length)
  })
})

describe('a pull request merged or closed between the last look and the write', () => {
  /** The first read answers open, the one right before the record answers `then`. */
  const changes = (name: Name, then: LivePull | null | 'throws') => {
    const made = build(name, open)
    let reads = 0
    const input = {
      ...made.input,
      readPull: () => {
        if (++reads === 1) return Promise.resolve(open)
        return then === 'throws' ? Promise.reject(new Error('boom')) : Promise.resolve(then)
      },
    } as PublishInput
    return { ...made, input, reads: () => reads }
  }
  const RECORDED: Name[] = ['approve', 'approveMinors', 'request']

  for (const name of RECORDED) {
    it(`takes the merged path for ${name}, with no record`, async () => {
      for (const then of [merged, mergedLater]) {
        const { input, w, asked, reads } = changes(name, then)
        const result = await publish(input)
        assert.equal(result.kind, 'posted')
        assert.ok(result.kind === 'posted' && result.merged !== undefined)
        assert.deepEqual(writes(w), ['createCommentReview'])
        assert.equal(reads(), 2)
        assert.ok(!asked.includes('logApproval') && !asked.includes('logRequest'), String(asked))
      }
    })

    it(`writes nothing for ${name} when it was closed, with no record`, async () => {
      const { input, w, asked } = changes(name, closed)
      assert.equal((await publish(input)).kind, 'closed')
      assert.deepEqual(writes(w), [])
      assert.ok(!asked.includes('logApproval') && !asked.includes('logRequest'), String(asked))
    })

    it(`sends ${name} out as a Comment when that read fails`, async () => {
      const { input, w, asked } = changes(name, 'throws')
      assert.equal((await publish(input)).kind, 'posted')
      assert.deepEqual(writes(w), ['createCommentReview'])
      assert.ok(!asked.includes('logApproval') && !asked.includes('logRequest'), String(asked))
    })
  }

  for (const name of RECORDED) {
    it(`writes nothing for ${name} on a commit nobody read, or a draft now, with no record`, async () => {
      for (const [then, kind] of [
        [{ ...open, headSha: LATER }, 're_review_needed'],
        [{ ...open, draft: true }, 'now_a_draft'],
      ] as const) {
        const { input, w, asked } = changes(name, then)
        assert.equal((await publish(input)).kind, kind)
        assert.deepEqual(writes(w), [])
        assert.ok(!asked.includes('logApproval') && !asked.includes('logRequest'), String(asked))
      }
    })

    it(`asks the last look of ${name} again when the labels changed, and only then`, async () => {
      const before = name === 'request' ? 'beforeRequest' : 'beforeApprove'
      const times = async (first: string[], then: string[], says: 'go' | 'no') => {
        const made = build(name, open)
        let reads = 0
        let looks = 0
        const no = name === 'request' ? 'skipped' : { why: 'label' }
        const input = {
          ...made.input,
          readPull: () => Promise.resolve({ ...open, labels: ++reads === 1 ? first : then }),
          [before]: (live: LivePull) => {
            looks++
            return Promise.resolve(says === 'no' && live.labels.includes('stop') ? no : null)
          },
        } as PublishInput
        const result = await publish(input)
        const logged = made.asked.includes('logApproval') || made.asked.includes('logRequest')
        return { looks, kind: result.kind, logged }
      }
      const written = name === 'request' ? 'requested' : 'approved'
      assert.deepEqual(await times(['a', 'b'], ['b', 'a'], 'no'), {
        looks: 1,
        kind: written,
        logged: true,
      })
      assert.deepEqual(await times([], ['a'], 'no'), { looks: 2, kind: written, logged: true })
      assert.deepEqual(await times([], ['stop'], 'no'), { looks: 2, kind: 'posted', logged: false })
    })

    it(`does not ask the last look of ${name} again for the kind of author, which no gate reads`, async () => {
      const made = build(name, open)
      let reads = 0
      const seen: boolean[] = []
      const input = {
        ...made.input,
        readPull: () =>
          Promise.resolve({ ...open, author: { login: 'riley', isBot: ++reads > 1 } }),
        [name === 'request' ? 'beforeRequest' : 'beforeApprove']: (live: LivePull) => {
          seen.push(live.author.isBot)
          return Promise.resolve(null)
        },
      } as PublishInput
      await publish(input)
      assert.deepEqual(seen, [false])
    })
  }

  it('says why a decided request was not made when the second read fails', async () => {
    const result = await publish(changes('request', 'throws').input)
    assert.ok(result.kind === 'posted')
    assert.equal(result.notRequested, 'unread_before_write')
  })

  it('reads once for a Comment and a draft, and twice for an open approval or request', async () => {
    for (const [name, expected] of [
      ['comment', 1],
      ['draft', 1],
      ['approve', 2],
      ['request', 2],
    ] as const) {
      const made = build(name, open)
      let reads = 0
      const readPull = () => {
        reads++
        return Promise.resolve(open)
      }
      await publish({ ...made.input, readPull } as PublishInput)
      assert.equal(reads, expected, name)
    }
  })
})

describe('what a merged Comment keeps', () => {
  it('leaves out the state read for an approval before the merge was seen', async () => {
    let reads = 0
    const made = build('approve', open)
    const input = {
      ...made.input,
      readPull: () => Promise.resolve(++reads === 1 ? open : merged),
      beforeApprove: () =>
        Promise.resolve({
          why: 'state',
          notes: [
            { text: 'The checks fail right now.', blocks: true, ownerSide: false, ownLimit: false },
          ],
        }),
    } as unknown as PublishInput
    await publish(input)
    const body = made.w.commented()[0]?.body ?? ''
    assert.ok(body.startsWith(`${MERGED_TITLE}\n`), body)
    assert.doesNotMatch(body, /checks/)
  })

  it('lists what the owner dismissed without a word on an approval', async () => {
    const note = {
      title: 'a',
      path: 'src/a.ts',
      severity: 'minor',
      security: false,
      date: '2026-12-01',
    }
    const since = {
      fixed: [],
      open: [],
      moreFixed: 0,
      moreOpen: 0,
      dismissed: [note, { ...note, title: 'b', raised: 'severity', was: 'nit' }],
      moreDismissed: 0,
    }
    for (const [live, isMerged] of [
      [open, false],
      [merged, true],
    ] as const) {
      const made = build('comment', live)
      await publish({ ...made.input, since } as unknown as PublishInput)
      const body = made.w.commented()[0]?.body ?? ''
      assert.match(body, /^Set aside by @octocat: 1\.$/m)
      assert.ok(body.includes('Set aside before, and back:\n- `b`, rated minor now'), body)
      assert.equal(body.startsWith(MERGED_TITLE), isMerged)
    }
  })

  it('is marked merged also when its answer was lost and it was found', async () => {
    const { input, w } = build('comment', mergedLater)
    w.commentWith(() => ({ ok: false, kind: 'server', message: 'no' }))
    const found = { ...input, lookUpPosted: () => Promise.resolve(808) } as PublishInput
    const result = await publish(found)
    assert.ok(result.kind === 'posted' && result.reviewId === 808)
    assert.deepEqual(result.merged, { laterHead: true })
  })

  it('says where the scan matched and that a person should look, and nothing about approving', async () => {
    for (const places of [
      null,
      { signals: [{ source: 'title', kind: 'phrase', code: 'x' }], total: 1 },
    ]) {
      const made = build('comment', merged)
      await publish({ ...made.input, scanHold: { places } } as PublishInput)
      const body = made.w.commented()[0]?.body ?? ''
      assert.match(body, /The safety scan matched text in this pull request/)
      assert.match(body, /\*\*👀 Where to look\*\*/)
      assert.doesNotMatch(body, /approv/i)
    }
  })
})
