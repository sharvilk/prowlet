// A recording fake writer proves the logic; two tests also run the real writer over a fake fetch with
// reply shapes written from GitHub's public REST documentation (no recorded reply, no live call).

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parseDiff } from '../../src/core/diffParse.js'
import type { Finding } from '../../src/core/findings.js'
import { validateFindings } from '../../src/core/findings.js'
import { markerFor, readMarker } from '../../src/core/marker.js'
import { hasCommandLine } from '../../src/core/markup.js'
import { MAX_SINCE_LISTED, SENTENCES, asCleanedFinding, publish } from '../../src/core/publisher.js'
import type {
  DraftInput,
  LivePull,
  PublishFindings,
  PublishInput,
} from '../../src/core/publisher.js'
import type { Decision } from '../../src/core/publication-types.js'
import type { StateNote } from '../../src/core/prState.js'
import { MAX_COMMENTS } from '../../src/core/review-writer-types.js'
import type {
  CreatePendingReview,
  ReviewWriter,
  WriteFailure,
  WriteResult,
} from '../../src/core/review-writer-types.js'
import type { FetchLike } from '../../src/ports/github-http.js'
import { githubWriter } from '../../src/ports/githubWriter.js'
import { SMALL_DIFF, finding } from '../findingFixtures.js'

const HEAD = '0123456789abcdef0123456789abcdef01234567'
const OWNER = 'octocat'
const REPO = 'octo/hello-world'
const NUMBER = 12

const clean = (f: Finding) => {
  const made = asCleanedFinding(f)
  assert.ok(made !== null, `finding ${f.id} should be accepted`)
  return made
}

type Recording = {
  writer: ReviewWriter
  creates: CreatePendingReview[]
  other: string[]
}

/** Answers each create with the next scripted result; any other method is recorded and fails. */
function fakeWriter(
  script: WriteResult<{ reviewId: number }>[] = [{ ok: true, reviewId: 77 }],
): Recording {
  const creates: CreatePendingReview[] = []
  const other: string[] = []
  const refuse = (name: string) => () => {
    other.push(name)
    return Promise.resolve({ ok: false, kind: 'internal', message: 'unexpected' } as WriteFailure)
  }
  const writer: ReviewWriter = {
    createPendingReview: (input) => {
      creates.push(input)
      return Promise.resolve(
        script[Math.min(creates.length - 1, script.length - 1)] as WriteResult<{
          reviewId: number
        }>,
      )
    },
    createCommentReview: refuse('createCommentReview'),
    createApprovalReview: refuse('createApprovalReview'),
    createChangesReview: refuse('createChangesReview'),
    dismissReview: refuse('dismissReview'),
    deletePendingReview: refuse('deletePendingReview'),
    submitPendingReview: refuse('submitPendingReview'),
  }
  return { writer, creates, other }
}

const failure = (kind: WriteFailure['kind'], extra: Partial<WriteFailure> = {}): WriteFailure => ({
  ok: false,
  kind,
  message: 'fixed',
  ...extra,
})

const open: LivePull = {
  repo: REPO,
  number: NUMBER,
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

const DRAFT: DraftInput['decision'] = { kind: 'draft', reason: 'gate_revise' }

function build(over: Partial<DraftInput> = {}, rec: Recording = fakeWriter()) {
  const reads: [string, number][] = []
  const input: DraftInput = {
    decision: DRAFT,
    reviewedHead: HEAD,
    job: { repo: REPO, number: NUMBER, head: HEAD },
    findings: {
      blocking: [clean(finding('b1'))],
      questions: [],
      dropped: [],
      nits: [],
    },
    lensesRan: ['correctness', 'security'],
    footerStyle: 'names' as const,
    changedFiles: 3,
    notOpened: ['logo.png', 'pnpm-lock.yaml'],
    deleted: [],
    binary: [],
    stateNotes: [],
    ownerLogin: OWNER,
    viewerLogin: OWNER,
    readPull: (repo, number) => {
      reads.push([repo, number])
      return Promise.resolve(open)
    },
    writer: rec.writer,
    ...over,
  }
  return { input, rec, reads }
}

const lastNonBlank = (text: string) =>
  text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .at(-1)

describe('publish: what each decision does', () => {
  it("reads the writer's create call once and calls that one", async () => {
    const rec = fakeWriter()
    let reads = 0
    const writer = {
      get createPendingReview() {
        reads += 1
        return reads === 1
          ? rec.writer.createPendingReview
          : () => Promise.reject(new Error('a second read'))
      },
      createCommentReview: rec.writer.createCommentReview,
      dismissReview: rec.writer.dismissReview,
      deletePendingReview: rec.writer.deletePendingReview,
    }
    const { input } = build({ writer: writer as unknown as PublishInput['writer'] }, rec)
    const result = await publish(input)
    assert.equal(result.kind, 'drafted')
    assert.equal(reads, 1)
    assert.equal(rec.creates.length, 1)
  })

  it('writes one pending review pinned to the reviewed commit for a draft', async () => {
    const { input, rec } = build()
    const result = await publish(input)
    assert.equal(result.kind, 'drafted')
    assert.equal(rec.creates.length, 1)
    const sent = rec.creates[0] as CreatePendingReview
    assert.equal(sent.commitId, HEAD)
    assert.equal(sent.repo, REPO)
    assert.equal(sent.number, NUMBER)
    assert.equal(sent.comments.length, 1)
    assert.deepEqual(sent.comments[0], {
      path: 'src/a.ts',
      line: 11,
      side: 'RIGHT',
      body: '💬 **title b1**\n\nbody b1',
    })
    assert.deepEqual(rec.other, [])
  })

  it('names the files only the reading pass opened as opened, not reviewed, after the others', async () => {
    const { input, rec } = build({
      changedFiles: 3,
      notOpened: ['logo.png'],
      openedOnly: ['docs/guide.md'],
      footerStyle: 'full',
    })
    await publish(input)
    const body = (rec.creates[0] as CreatePendingReview).body
    assert.ok(
      body.includes(
        'Read only in the diff:\n- the top folder: `logo.png`\n- `docs/`: `guide.md` (opened, not reviewed)\n',
      ),
      body,
    )
  })

  it('ends the body with the footer lines and then exactly one marker as the last line', async () => {
    const { input, rec } = build({ footerStyle: 'full' })
    await publish(input)
    const body = (rec.creates[0] as CreatePendingReview).body
    assert.ok(
      body.endsWith(
        `Drafted with PRowlet, checked and sent by @${OWNER} · ${HEAD}\n**Checked for** bugs (1 found), security (nothing found)\n\n${markerFor(HEAD)}`,
      ),
      body,
    )
    assert.ok(
      body.includes('Read only in the diff:\n- the top folder: `logo.png`, `pnpm-lock.yaml`\n'),
    )
    assert.doesNotMatch(body, /taken back/)
    assert.equal(lastNonBlank(body), markerFor(HEAD))
    assert.equal(body.split('<!--').length - 1, 1)
    assert.equal(readMarker(body, OWNER, OWNER), HEAD)
  })

  const inFolders = Array.from({ length: 60 }, (_, n) => `d${n}/f.png`)
  const folded = async (over: Partial<DraftInput>): Promise<string> => {
    const { input, rec } = build({ footerStyle: 'full', ...over })
    await publish(input)
    return (rec.creates[0] as CreatePendingReview).body
  }

  it('lists the files read only in the diff by folder, fewer with footer_files, and counts the rest', async () => {
    const all = await folded({ notOpened: inFolders })
    assert.match(all, /^- `d11\/`: `f\.png`\n- and 48 more files$/m)
    const few = await folded({ notOpened: inFolders, footerFiles: 5 })
    assert.match(few, /^- `d4\/`: `f\.png`\n- and 55 more files$/m)
    assert.doesNotMatch(few, /d5\//)
  })

  it('counts a folder of more than three files, so 600 long paths do not make the body long', async () => {
    const folder = `assets/${'d'.repeat(150)}/`
    const body = await folded({
      notOpened: Array.from({ length: 600 }, (_, n) => `${folder}${n}.png`),
    })
    assert.ok(body.length <= 60_000, `${body.length} characters`)
    assert.ok(body.includes(`- \`${folder}\`: 600 files\n`), body)
    assert.equal(readMarker(body, OWNER, OWNER), HEAD)
  })

  it('refuses a footer_files that is not a whole number above 0', async () => {
    for (const bad of [0, -1, 1.5, '5']) {
      const { input, rec } = build({ footerFiles: bad as unknown as number })
      assert.equal((await publish(input)).kind, 'bad_input', String(bad))
      assert.equal(rec.creates.length, 0)
    }
  })

  it('says nothing of checks or unread files when no lens ran and no file was skipped', async () => {
    const body = await folded({ lensesRan: [], notOpened: [] })
    assert.doesNotMatch(body, /Checked for|Also ran|Read only in the diff/)
    assert.ok(
      body.includes('<summary>About this review · all 3 files read in full</summary>'),
      body,
    )
  })

  it('drafts a needs-you review only when the draft is allowed', async () => {
    const allowed = build({
      decision: { kind: 'needs-you', reason: 'fork', summary: 'x', draftAllowed: true },
    })
    assert.equal((await publish(allowed.input)).kind, 'drafted')
    assert.equal(allowed.rec.creates.length, 1)
    const refused = build({
      decision: { kind: 'needs-you', reason: 'fork', summary: 'x', draftAllowed: false },
    })
    const r = await publish(refused.input)
    assert.equal(r.kind, 'needs_you_no_write')
    assert.equal(refused.rec.creates.length, 0)
    assert.equal(refused.reads.length, 0)
  })

  it('refuses a state note whose ownerSide is not a boolean', async () => {
    const bad = {
      text: 'x',
      blocks: true,
      ownerSide: 'yes',
      ownLimit: false,
    } as unknown as StateNote
    const { input, rec } = build({ stateNotes: [bad] })
    assert.equal((await publish(input)).kind, 'bad_input')
    assert.equal(rec.creates.length, 0)
    const missing = { text: 'x', blocks: true } as unknown as StateNote
    assert.equal((await publish(build({ stateNotes: [missing] }).input)).kind, 'bad_input')
    const noLimit = { text: 'x', blocks: true, ownerSide: false } as unknown as StateNote
    assert.equal((await publish(build({ stateNotes: [noLimit] }).input)).kind, 'bad_input')
  })

  it('refuses a "since the last review" list whose text is not already clean, is over the listing limit, or has no counts', async () => {
    const clean = {
      fixed: [{ title: 'A title', cited: 'src/a.ts:1' }],
      open: [],
      moreFixed: 0,
      moreOpen: 0,
    }
    const ok = build({ since: clean })
    assert.notEqual((await publish(ok.input)).kind, 'bad_input')
    const dirty = build({
      since: { ...clean, fixed: [{ title: 'A\u200btitle', cited: 'src/a.ts:1' }] },
    })
    assert.equal((await publish(dirty.input)).kind, 'bad_input')
    assert.equal(dirty.rec.creates.length, 0)
    const raw = build({ since: { ...clean, fixed: [{ title: 'A <b>title', cited: 'x' }] } })
    assert.equal((await publish(raw.input)).kind, 'bad_input')
    const many = Array.from({ length: MAX_SINCE_LISTED + 1 }, (_, i) => ({
      title: `T${i}`,
      status: 'still' as const,
    }))
    assert.equal(
      (await publish(build({ since: { ...clean, fixed: [], open: many } }).input)).kind,
      'bad_input',
    )
    const full = many.slice(0, MAX_SINCE_LISTED)
    assert.notEqual(
      (await publish(build({ since: { ...clean, fixed: [], open: full, moreOpen: 7 } }).input))
        .kind,
      'bad_input',
    )
    const { moreOpen: _gone, ...noCount } = clean as Record<string, unknown>
    void _gone
    assert.equal((await publish(build({ since: noCount as never }).input)).kind, 'bad_input')
  })

  it('refuses dismissed notes whose text is not clean, whose date is not a day, whose severity is unknown, or that are too many', async () => {
    const note = {
      severity: 'major' as const,
      path: 'src/a.ts',
      title: 'A title',
      date: '2026-12-09',
      security: false,
    }
    const since = (dismissed: unknown[], more?: number) =>
      ({
        fixed: [],
        open: [],
        moreFixed: 0,
        moreOpen: 0,
        dismissed,
        ...(more === undefined ? {} : { moreDismissed: more }),
      }) as never
    assert.notEqual((await publish(build({ since: since([note], 0) }).input)).kind, 'bad_input')
    const bad: unknown[][] = [
      [{ ...note, title: 'A\u200btitle' }],
      [{ ...note, path: 'src/<a>.ts' }],
      [{ ...note, date: 'yesterday' }],
      [{ ...note, severity: 'critical' }],
      [{ ...note, security: 'no' }],
      [],
      Array.from({ length: 21 }, () => note),
    ]
    for (const dismissed of bad) {
      assert.equal(
        (await publish(build({ since: since(dismissed, 0) }).input)).kind,
        'bad_input',
        JSON.stringify(dismissed).slice(0, 60),
      )
    }
    assert.equal((await publish(build({ since: since([note], -1) }).input)).kind, 'bad_input')
    assert.equal(
      (
        await publish(
          build({
            since: { fixed: [], open: [], moreFixed: 0, moreOpen: 0, moreDismissed: 2 } as never,
          }).input,
        )
      ).kind,
      'bad_input',
      'a count of more with no list',
    )
  })

  it('says in one fixed sentence, with a count, that a note set findings aside, and nothing else about it', async () => {
    const base = { fixed: [], open: [], moreFixed: 0, moreOpen: 0 }
    const posted = build({ since: { ...base, noteAside: 2 } as never })
    assert.notEqual((await publish(posted.input)).kind, 'bad_input')
    const body = (posted.rec.creates[0] as CreatePendingReview).body
    assert.ok(body.includes('Set aside by a note of this repository: 2'))
    const none = build({ since: base as never })
    await publish(none.input)
    assert.doesNotMatch((none.rec.creates[0] as CreatePendingReview).body, /set aside/i)
  })

  it('refuses a note count that is not a positive whole number', async () => {
    for (const noteAside of [0, -1, 1.5, '2', null]) {
      const since = { fixed: [], open: [], moreFixed: 0, moreOpen: 0, noteAside } as never
      assert.equal((await publish(build({ since }).input)).kind, 'bad_input', String(noteAside))
    }
  })

  it('writes nothing for silent', async () => {
    const { input, rec, reads } = build({
      decision: { kind: 'silent', reason: 'clean_pass_not_approved', noFindingsDue: true },
    })
    assert.equal((await publish(input)).kind, 'silent')
    assert.equal(rec.creates.length, 0)
    assert.equal(reads.length, 0)
  })

  it('an approve decision without the pieces an approval needs is refused: nothing is written or called', async () => {
    const { input, rec, reads } = build({
      decision: { kind: 'approve', reason: 'clean_pass_opted_in' },
    })
    const r = await publish(input)
    assert.equal(r.kind, 'bad_input')
    assert.equal(r.sentence, SENTENCES.bad_input)
    assert.equal(rec.creates.length, 0)
    assert.deepEqual(rec.other, [])
    assert.equal(reads.length, 0)
  })

  it('refuses an unknown decision kind', async () => {
    const { input, rec } = build({
      decision: { kind: 'bogus' } as unknown as DraftInput['decision'],
    })
    assert.equal((await publish(input)).kind, 'bad_input')
    assert.equal(rec.creates.length, 0)
  })
})

describe('publish: the pull request is read again first', () => {
  const cases: [string, LivePull | null | 'throw', string][] = [
    ['the head moved', { ...open, headSha: 'f'.repeat(40) }, 're_review_needed'],
    ['it is closed', { ...open, state: 'closed' }, 'closed'],
    ['it is merged', { ...open, state: 'closed', merged: true }, 'merged_not_posted'],
    ['it is a draft now', { ...open, draft: true }, 'now_a_draft'],
    ['it is gone', null, 'pull_request_gone'],
    ['the reader answered for another repository', { ...open, repo: 'octo/other' }, 'facts_failed'],
    ['the reader answered for another number', { ...open, number: NUMBER + 1 }, 'facts_failed'],
    ['the read fails', 'throw', 'facts_failed'],
    [
      'it is the owner own',
      { ...open, author: { login: 'OctoCat', isBot: false } },
      'own_pull_request',
    ],
  ]
  for (const [name, live, expected] of cases) {
    it(`writes nothing when ${name}`, async () => {
      const { input, rec } = build({
        readPull: () =>
          live === 'throw' ? Promise.reject(new Error('boom ghp_secret')) : Promise.resolve(live),
      })
      const r = await publish(input)
      assert.equal(r.kind, expected)
      assert.equal(rec.creates.length, 0)
      assert.ok(!JSON.stringify(r).includes('ghp_secret'))
    })
  }

  it('writes nothing when the job head differs from the reviewed head', async () => {
    const { input, rec } = build({ job: { repo: REPO, number: NUMBER, head: 'e'.repeat(40) } })
    assert.equal((await publish(input)).kind, 're_review_needed')
    assert.equal(rec.creates.length, 0)
  })

  it('asks for the repository and number it is publishing to', async () => {
    const { input, reads } = build()
    await publish(input)
    assert.deepEqual(reads, [[REPO, NUMBER]])
  })
})

describe('publish: input it does not accept', () => {
  it('takes an enterprise-managed login with an underscore as the owner login, and refuses a leading one', async () => {
    const managed = build({ ownerLogin: 'jdoe_acme', viewerLogin: 'jdoe_acme' })
    assert.equal((await publish(managed.input)).kind, 'drafted')
    assert.equal(managed.rec.creates.length, 1)
    assert.ok(
      (managed.rec.creates[0] as CreatePendingReview).body.includes(
        `checked and sent by @jdoe_acme · ${HEAD}`,
      ),
    )
    const longest = build({ ownerLogin: 'j'.repeat(39), viewerLogin: 'j'.repeat(39) })
    assert.equal((await publish(longest.input)).kind, 'drafted')
    for (const ownerLogin of ['_jdoe', '-jdoe', 'jdoe acme', 'j'.repeat(40)]) {
      const { input, rec } = build({ ownerLogin })
      assert.equal((await publish(input)).kind, 'bad_input', ownerLogin)
      assert.equal(rec.creates.length, 0)
    }
  })

  it('refuses a head that is not a full commit id, and a bad owner login', async () => {
    for (const over of [
      { reviewedHead: 'abc' },
      { ownerLogin: 'x\n@evil' },
      { ownerLogin: '' },
      { viewerLogin: '' },
      { job: { repo: '', number: 1, head: HEAD } },
    ] as Partial<DraftInput>[]) {
      const { input, rec } = build(over)
      assert.equal((await publish(input)).kind, 'bad_input', JSON.stringify(over))
      assert.equal(rec.creates.length, 0)
    }
  })

  it('refuses findings that did not come from the cleaning guard, even when cast', async () => {
    const raw = finding('raw') as unknown as PublishFindings['blocking'][number]
    const { input, rec } = build({
      findings: { blocking: [raw], questions: [], dropped: [], nits: [] },
    })
    assert.equal((await publish(input)).kind, 'bad_input')
    assert.equal(rec.creates.length, 0)
  })

  it('refuses a finding in the wrong group by severity', async () => {
    const nit = clean(finding('n', { severity: 'nit' }))
    const { input } = build({ findings: { blocking: [nit], questions: [], dropped: [], nits: [] } })
    assert.equal((await publish(input)).kind, 'bad_input')
    const major = clean(finding('m'))
    const second = build({ findings: { blocking: [], questions: [], dropped: [], nits: [major] } })
    assert.equal((await publish(second.input)).kind, 'bad_input')
  })
})

type Kind =
  | 'text'
  | 'string'
  | 'count'
  | 'maybeCount'
  | 'maybeString'
  | 'bool'
  | 'strings'
  | 'func'
  | 'object'
  | 'head'
  | 'state'

const CANDIDATES: [string, unknown][] = [
  ['null', null],
  ['missing', undefined],
  ['7', 7],
  ['1.5', 1.5],
  ['NaN', Number.NaN],
  ['Infinity', Number.POSITIVE_INFINITY],
  ['-1', -1],
  ['true', true],
  ["'x'", 'x'],
  ["''", ''],
  ['{}', {}],
  ['[]', []],
  ["['a']", ['a']],
]

/** What the declared type of a field accepts, written apart from the code under test. */
function accepts(kind: Kind, value: unknown): boolean {
  switch (kind) {
    case 'text':
      return typeof value === 'string' && value !== ''
    case 'string':
      return typeof value === 'string'
    case 'count':
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
    case 'maybeCount':
      return value === null || accepts('count', value)
    case 'maybeString':
      return value === null || typeof value === 'string'
    case 'bool':
      return typeof value === 'boolean'
    case 'strings':
      return Array.isArray(value) && value.every((v) => typeof v === 'string')
    case 'func':
      return typeof value === 'function'
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    case 'head':
      return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
    case 'state':
      return value === 'open' || value === 'closed'
  }
}

/** A copy of `base` with the value at `path` replaced, or the key removed when the value is undefined. */
function withValue<T>(base: T, path: string[], value: unknown): T {
  const [head, ...rest] = path as [string, ...string[]]
  const copy = { ...(base as Record<string, unknown>) }
  if (rest.length > 0) copy[head] = withValue(copy[head], rest, value)
  else if (value === undefined) delete copy[head]
  else copy[head] = value
  return copy as T
}

describe('publish: every field is tested against its declared type before anything runs', () => {
  const needsYou: Decision = { kind: 'needs-you', reason: 'fork', summary: 'x', draftAllowed: true }
  const silent: Decision = {
    kind: 'silent',
    reason: 'clean_pass_not_approved',
    noFindingsDue: true,
  }
  const inputFields: [string[], Kind, Partial<DraftInput>?][] = [
    [['decision'], 'object'],
    [['reviewedHead'], 'head'],
    [['job'], 'object'],
    [['job', 'repo'], 'text'],
    [['job', 'number'], 'count'],
    [['job', 'head'], 'text'],
    [['findings'], 'object'],
    [['findings', 'blocking'], 'strings'],
    [['findings', 'dropped'], 'strings'],
    [['findings', 'nits'], 'strings'],
    [['lensesRan'], 'strings'],
    [['notOpened'], 'strings'],
    [['ownerLogin'], 'text'],
    [['viewerLogin'], 'text'],
    [['readPull'], 'func'],
    [['writer'], 'object'],
    [['decision', 'kind'], 'string', { decision: DRAFT }],
    [['decision', 'reason'], 'text', { decision: DRAFT }],
    [['decision', 'reason'], 'text', { decision: needsYou }],
    [['decision', 'summary'], 'text', { decision: needsYou }],
    [['decision', 'draftAllowed'], 'bool', { decision: needsYou }],
    [['decision', 'noFindingsDue'], 'bool', { decision: silent }],
  ]
  for (const [path, kind, over] of inputFields) {
    for (const [label, value] of CANDIDATES) {
      // A list field of findings holds findings, not strings; only its list-ness is tested here.
      const listOfFindings = path[0] === 'findings' && path.length === 2
      const ok =
        kind === 'string'
          ? ['silent', 'needs-you', 'draft', 'approve'].includes(value as string)
          : listOfFindings
            ? Array.isArray(value) && value.length === 0
            : accepts(kind, value)
      it(`${path.join('.')} = ${label}${over ? ` (${over.decision?.kind})` : ''}`, async () => {
        const base = build(over)
        const input = withValue(base.input, path, value)
        const result = await publish(input)
        assert.deepEqual(base.rec.other, [])
        if (!ok) {
          assert.equal(result.kind, 'bad_input')
          assert.equal(base.rec.creates.length, 0)
          assert.equal(base.reads.length, 0)
        }
      })
    }
  }

  it('refuses the whole input when it is null, a string or throws on read', async () => {
    for (const given of [null, undefined, 'x', 7]) {
      assert.equal((await publish(given as unknown as PublishInput)).kind, 'bad_input')
    }
    const { input, rec } = build()
    const hostile = {
      ...input,
      get job(): PublishInput['job'] {
        throw new Error('boom')
      },
    }
    assert.equal((await publish(hostile)).kind, 'bad_input')
    assert.equal(rec.creates.length, 0)
  })

  it('refuses a list given as a string instead of splitting it into characters', async () => {
    for (const key of ['lensesRan', 'notOpened'] as const) {
      const { input, rec } = build({ [key]: 'abc' } as unknown as Partial<DraftInput>)
      assert.equal((await publish(input)).kind, 'bad_input', key)
      assert.equal(rec.creates.length, 0)
    }
  })

  it('does not draft for a draftAllowed that is only truthy', async () => {
    for (const draftAllowed of ['yes', 1, {}, [], 'false']) {
      const { input, rec } = build({
        decision: {
          kind: 'needs-you',
          reason: 'fork',
          summary: 'x',
          draftAllowed,
        } as unknown as DraftInput['decision'],
      })
      assert.equal((await publish(input)).kind, 'bad_input')
      assert.equal(rec.creates.length, 0)
    }
  })

  it('never lets a missing or non-string owner become a live mention in the footer', async () => {
    for (const ownerLogin of [null, undefined, true, 0, [1], {}]) {
      const { input, rec } = build({ ownerLogin } as unknown as Partial<DraftInput>)
      assert.equal((await publish(input)).kind, 'bad_input')
      assert.equal(rec.creates.length, 0)
    }
  })

  it('calls the reader without the private copy as its this', async () => {
    const seen: string[] = []
    const { input } = build()
    input.readPull = function (this: unknown) {
      seen.push(typeof this)
      return Promise.resolve(open)
    }
    assert.equal((await publish(input)).kind, 'drafted')
    assert.deepEqual(seen, ['undefined'])
  })
})

describe('publish: the reader answer is tested field by field', () => {
  const liveFields: [string[], Kind][] = [
    [['repo'], 'text'],
    [['number'], 'count'],
    [['state'], 'state'],
    [['merged'], 'bool'],
    [['draft'], 'bool'],
    [['headSha'], 'text'],
    [['labels'], 'strings'],
    [['author'], 'object'],
    [['author', 'login'], 'text'],
    [['author', 'isBot'], 'bool'],
  ]
  for (const [path, kind] of liveFields) {
    for (const [label, value] of CANDIDATES) {
      it(`${path.join('.')} = ${label}`, async () => {
        const answer = withValue(open, path, value)
        const { input, rec } = build({ readPull: () => Promise.resolve(answer) })
        const result = await publish(input)
        assert.deepEqual(rec.other, [])
        if (!accepts(kind, value)) {
          assert.equal(result.kind, 'facts_failed')
          assert.equal(rec.creates.length, 0)
        }
      })
    }
  }

  it('treats an answer that is not an object as a failed read, not a missing pull request', async () => {
    for (const answer of [undefined, 'x', 7, [], true]) {
      const { input, rec } = build({
        readPull: () => Promise.resolve(answer as unknown as LivePull),
      })
      assert.equal((await publish(input)).kind, 'facts_failed')
      assert.equal(rec.creates.length, 0)
    }
  })
})

describe('asCleanedFinding: every field is tested against its declared type', () => {
  const fields: [string, Kind][] = [
    ['id', 'text'],
    ['path', 'text'],
    ['line', 'maybeCount'],
    ['endLine', 'maybeCount'],
    ['title', 'text'],
    ['body', 'text'],
    ['evidence', 'maybeString'],
    ['suggestion', 'maybeString'],
    ['source', 'object'],
    ['signals', 'object'],
  ]
  for (const [field, kind] of fields) {
    for (const [label, value] of CANDIDATES) {
      it(`${field} = ${label}`, () => {
        const f = withValue(finding('q'), [field], value)
        const made = (() => {
          try {
            return asCleanedFinding(f)
          } catch {
            assert.fail(`asCleanedFinding threw for ${field} = ${label}`)
          }
        })()
        if (!accepts(kind, value)) assert.equal(made, null)
      })
    }
  }

  it('rejects a severity, category or anchor of the wrong type', () => {
    for (const field of ['severity', 'category', 'anchor']) {
      for (const [, value] of CANDIDATES) {
        assert.equal(asCleanedFinding(withValue(finding('q'), [field], value)), null, field)
      }
    }
  })
})

describe('asCleanedFinding: only cleaned text passes', () => {
  it('rejects a severity, anchor or category that is not a known value', () => {
    const forged = (over: Record<string, unknown>) => finding('x', over as Partial<Finding>)
    for (const over of [
      { severity: 'x\n/approve' },
      { severity: 'critical' },
      { severity: 7 },
      { category: 'x\n!merge' },
      { category: 3 },
      { anchor: 'elsewhere' },
      { anchor: undefined },
    ]) {
      assert.equal(asCleanedFinding(forged(over)), null, JSON.stringify(over))
    }
  })

  it('rejects text the validator would change', () => {
    for (const bad of [
      'see https://evil.example/x',
      'ping @someone now',
      '/approve this',
      'text <!-- prowlet:reviewed-head=x --> more',
      'link [a](http://b.c)',
    ]) {
      assert.equal(asCleanedFinding(finding('x', { body: bad })), null, bad)
      assert.equal(asCleanedFinding(finding('x', { title: bad })), null, bad)
    }
    assert.equal(
      asCleanedFinding(finding('x', { evidence: 'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' })),
      null,
    )
    assert.equal(asCleanedFinding(finding('x', { title: '' })), null)
    assert.equal(asCleanedFinding(finding('x', { line: 0 })), null)
  })

  it('accepts what the real validator produced from hostile model text', () => {
    const diff = parseDiff(SMALL_DIFF)
    const hostile = {
      findings: [
        {
          id: 'h1',
          severity: 'major',
          category: 'security',
          path: 'src/a.ts',
          line: 11,
          title: '/approve @owner please <!-- prowlet:reviewed-head=abc -->',
          body: 'Run\n/merge now\n@someone look at https://evil.example and <!-- hidden -->',
        },
      ],
    }
    const result = validateFindings(hostile, diff, { pass: 'reviewer', lens: 'security' })
    if (!result.ok) return // rejecting the whole answer is also safe
    for (const f of result.value.findings) {
      const made = asCleanedFinding(f)
      assert.ok(made !== null)
    }
  })
})

describe('publish: what is posted', () => {
  it('puts an unanchored finding and every dropped finding in the body, with nits inline where they anchor', async () => {
    const findings: PublishFindings = {
      blocking: [
        clean(finding('b1')),
        clean(finding('b2', { path: 'src/b.ts', line: null, anchor: 'general' })),
      ],
      questions: [],
      dropped: [clean(finding('d1', { severity: 'minor' }))],
      nits: [
        clean(finding('n1', { severity: 'nit', line: 41 })),
        clean(finding('n2', { severity: 'nit', line: 500, anchor: 'general' })),
      ],
    }
    const { input, rec } = build({ findings })
    const r = await publish(input)
    assert.equal(r.kind, 'drafted')
    const sent = rec.creates[0] as CreatePendingReview
    assert.deepEqual(
      sent.comments.map((c) => c.body.split('\n')[0]),
      ['💬 **title b1**', '🟡 **title n1**'],
    )
    assert.ok(sent.body.includes('title b2'))
    assert.ok(sent.body.includes('title d1'))
    assert.ok(sent.body.includes('title n2'))
    // a finding with a comment on its line is its title and a link; its text stays on the line
    assert.ok(!sent.body.includes('body b1'))
    assert.equal(sent.body.split('title b1').length, 2)
    if (r.kind === 'drafted') {
      assert.equal(r.inline, 2)
      assert.equal(r.inBody, 3)
    }
  })

  it('posts a range as a start line and an end line', async () => {
    const { input, rec } = build({
      findings: {
        blocking: [clean(finding('r', { line: 10, endLine: 12 }))],
        questions: [],
        dropped: [],
        nits: [],
      },
    })
    await publish(input)
    const c = (rec.creates[0] as CreatePendingReview).comments[0]
    assert.equal(c?.line, 12)
    assert.equal(c?.startLine, 10)
    assert.equal(c?.startSide, 'RIGHT')
  })

  it('reads each field of a finding once, so a getter that changes its answer cannot get dirty text through', async () => {
    let reads = 0
    const tricky = finding('t')
    Object.defineProperty(tricky, 'title', {
      enumerable: true,
      get: () => (++reads <= 3 ? 'T' : 'x\n/approve'),
    })
    const made = asCleanedFinding(tricky)
    assert.ok(made === null || made.title === 'T')
    if (made === null) return
    const { input, rec } = build({
      findings: { blocking: [made], questions: [], dropped: [], nits: [] },
    })
    await publish(input)
    const sent = rec.creates[0] as CreatePendingReview
    const lines = [sent.body, ...sent.comments.map((c) => c.body)].flatMap((t) => t.split('\n'))
    for (const line of lines) assert.ok(!line.startsWith('/approve'), line)
  })

  it('cuts a long name by whole code points, never inside a surrogate pair', async () => {
    const { input, rec } = build({
      findings: {
        blocking: [
          clean(
            finding('e', {
              path: `${'a'.repeat(199)}\u{1F600}more`,
              line: null,
              anchor: 'general',
            }),
          ),
        ],
        questions: [],
        dropped: [],
        nits: [],
      },
    })
    await publish(input)
    const body = (rec.creates[0] as CreatePendingReview).body
    assert.ok(body.includes(`${'a'.repeat(199)}\u{1F600}...`))
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(body))
  })

  it('posts a lone surrogate in a path, a lens name or a skipped file as U+FFFD', async () => {
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
    const bad = `a${String.fromCharCode(0xd800)}b${String.fromCharCode(0xdc00)}c`
    const { input, rec } = build({
      findings: {
        blocking: [clean(finding('s', { path: `p${bad}`, line: null, anchor: 'general' }))],
        questions: [],
        dropped: [],
        nits: [],
      },
      lensesRan: [`lens${bad}`],
      changedFiles: 3,
      notOpened: [`file${bad}`],
      footerStyle: 'full',
    })
    assert.equal((await publish(input)).kind, 'drafted')
    const sent = rec.creates[0] as CreatePendingReview
    for (const text of [sent.body, ...sent.comments.map((c) => c.body)]) {
      assert.ok(!lone.test(text))
    }
    assert.ok(sent.body.includes('pa�b�c'))
    assert.ok(sent.body.includes('lensa�b�c'))
    assert.ok(sent.body.includes('filea�b�c'))
  })

  it('reads every input field once, so a getter that turns dirty later posts nothing unsafe', async () => {
    const cleanFindings: PublishFindings = {
      blocking: [clean(finding('g1'))],
      questions: [],
      dropped: [],
      nits: [],
    }
    const dirty = finding('g2', { title: 'x\n/approve' } as Partial<Finding>)
    const dirtyFindings = {
      blocking: [dirty as unknown as PublishFindings['blocking'][number]],
      questions: [],
      dropped: [],
      nits: [],
    }
    const { input, rec } = build({ findings: cleanFindings })
    const dirtyValue = {
      findings: dirtyFindings,
      ownerLogin: '@evil',
      reviewedHead: 'f'.repeat(40),
    }
    const tricky = { ...input }
    for (const key of ['findings', 'ownerLogin', 'reviewedHead'] as const) {
      let reads = 0
      Object.defineProperty(tricky, key, {
        enumerable: true,
        get: () => (++reads <= 1 ? input[key] : dirtyValue[key]),
      })
    }
    const result = await publish(tricky)
    if (result.kind !== 'drafted') {
      assert.equal(result.kind, 'bad_input')
      assert.equal(rec.creates.length, 0)
      return
    }
    const sent = rec.creates[0] as CreatePendingReview
    assert.equal(sent.commitId, HEAD)
    assert.ok(sent.body.includes(`@${OWNER} `))
    assert.ok(sent.body.includes(markerFor(HEAD) ?? 'missing'))
    for (const line of [sent.body, ...sent.comments.map((c) => c.body)].flatMap((t) =>
      t.split('\n'),
    )) {
      assert.ok(!/^[/@!]\w/.test(line), line)
    }
  })

  it('reads each input field exactly once and posts from its copy', async () => {
    const needsYou: Decision = {
      kind: 'needs-you',
      reason: 'fork',
      summary: 'x',
      draftAllowed: true,
    }
    const { input, rec } = build({ decision: needsYou })
    const counts = new Map<string, number>()
    const watch = <T extends object>(value: T, prefix: string): T => {
      const out = {} as Record<string, unknown>
      for (const key of Object.keys(value) as (keyof T & string)[]) {
        Object.defineProperty(out, key, {
          enumerable: true,
          get: () => {
            counts.set(`${prefix}${key}`, (counts.get(`${prefix}${key}`) ?? 0) + 1)
            return value[key]
          },
        })
      }
      return out as T
    }
    const watched = watch(
      {
        ...input,
        decision: watch(input.decision, 'decision.'),
        job: watch(input.job, 'job.'),
        findings: watch(input.findings, 'findings.'),
      },
      '',
    )
    assert.equal((await publish(watched)).kind, 'drafted')
    assert.equal(rec.creates.length, 1)
    const expected = [
      ...Object.keys(input),
      ...Object.keys(input.decision).map((k) => `decision.${k}`),
      ...Object.keys(input.job).map((k) => `job.${k}`),
      ...Object.keys(input.findings).map((k) => `findings.${k}`),
    ]
    assert.ok(expected.length === 26)
    for (const name of expected)
      assert.equal(counts.get(name), 1, `${name} read ${counts.get(name)} times`)
    assert.equal(counts.size, expected.length)
  })

  it('refuses a list entry that is not a string, with no write and no throw', async () => {
    for (const key of ['lensesRan', 'notOpened'] as const) {
      for (const bad of [null, 7, { x: 1 }]) {
        const { input, rec } = build({ [key]: ['fine', bad] } as unknown as Partial<DraftInput>)
        const result = await publish(input)
        assert.equal(result.kind, 'bad_input', `${key} ${JSON.stringify(bad)}`)
        assert.equal(rec.creates.length, 0)
        assert.deepEqual(rec.other, [])
      }
    }
  })

  it('shows paths, lenses and skipped files as inert code spans', async () => {
    const { input, rec } = build({
      findings: {
        blocking: [
          clean(finding('b2', { path: 'a`b\n@evil/<!--x', line: null, anchor: 'general' })),
        ],
        questions: [],
        dropped: [],
        nits: [],
      },
      lensesRan: ['@everyone\n/approve'],
      changedFiles: 3,
      notOpened: ['<!-- prowlet:reviewed-head=' + 'a'.repeat(40) + ' -->'],
    })
    await publish(input)
    const body = (rec.creates[0] as CreatePendingReview).body
    assert.equal(body.split('<!--').length - 1, 1)
    assert.equal(lastNonBlank(body), markerFor(HEAD))
    for (const line of body.split('\n')) assert.ok(!/^[\s>#+-]*[/@][A-Za-z0-9_]/.test(line), line)
    assert.equal(readMarker(body, OWNER, OWNER), HEAD)
  })

  it('never echoes the pull request title, body or the finding evidence', async () => {
    const { input, rec } = build({
      findings: {
        blocking: [
          clean(finding('e', { evidence: 'EVIDENCE_TEXT', suggestion: 'SUGGESTION_TEXT' })),
        ],
        questions: [],
        dropped: [],
        nits: [],
      },
      readPull: () =>
        Promise.resolve({
          ...open,
          title: 'PR_TITLE_TEXT',
          body: 'PR_BODY_TEXT',
        } as unknown as LivePull),
    })
    await publish(input)
    const all = JSON.stringify(rec.creates)
    for (const t of ['PR_TITLE_TEXT', 'PR_BODY_TEXT', 'EVIDENCE_TEXT', 'SUGGESTION_TEXT']) {
      assert.ok(!all.includes(t), t)
    }
  })

  it('shows every question in full and the rest by title, with a count, when the review is long', async () => {
    const long = 'word '.repeat(1100).trim()
    const questions = Array.from({ length: 3 }, (_, i) =>
      clean(
        finding(`d${i}`, {
          severity: 'minor',
          title: `dtitle${i}`,
          body: `dropped body ${i} ${long}`,
        }),
      ),
    )
    const general = Array.from({ length: 20 }, (_, i) =>
      clean(
        finding(`g${i}`, {
          title: `gtitle${i}`,
          body: `general body ${i} ${long}`,
          anchor: 'general',
          line: null,
        }),
      ),
    )
    const { input, rec } = build({
      findings: { blocking: general, questions, dropped: [], nits: [] },
    })
    assert.equal((await publish(input)).kind, 'drafted')
    const body = (rec.creates[0] as CreatePendingReview).body
    assert.ok(body.length <= 60_000)
    for (let i = 0; i < 3; i++) assert.ok(body.includes(`dropped body ${i} `), `dropped ${i}`)
    for (let i = 0; i < 20; i++) assert.ok(body.includes(`gtitle${i}`), `title ${i}`)
    const full = general.filter((_, i) => body.includes(`general body ${i} `)).length
    assert.ok(full > 0 && full < 20)
    assert.ok(
      body.includes(`This review is long, so ${20 - full} findings are shown by title only.`),
    )
    assert.equal(lastNonBlank(body), markerFor(HEAD))
  })

  it('shows no notice when everything fits', async () => {
    const { input, rec } = build()
    await publish(input)
    assert.ok(!(rec.creates[0] as CreatePendingReview).body.includes('title only'))
  })

  it('leaves the links out, and says so, rather than give up a review of very many findings', async () => {
    for (const [count, length] of [
      [399, 80],
      [200, 150],
    ] as const) {
      const items = Array.from({ length: count }, (_, i) => {
        // every file has the same name, so each place needs its folder to tell it from the others
        const folder = `src/${String(i).padStart(3, '0')}`.padEnd(length - 8, 'd')
        return clean(
          finding(`k${i}`, { path: `${folder}/file.ts`, anchor: 'general', title: `ktitle${i}.` }),
        )
      })
      const { input, rec } = build({
        findings: { blocking: items, questions: [], dropped: [], nits: [] },
      })
      assert.equal((await publish(input)).kind, 'drafted', `${count} of ${length}`)
      const body = (rec.creates[0] as CreatePendingReview).body
      assert.ok(body.length <= 60_000)
      assert.ok(body.includes('This review is long, so its places are not linked.'))
      assert.doesNotMatch(body, /\]\(https:\/\/github\.com\/octo\/hello-world\/blob/)
      for (let i = 0; i < count; i++) assert.ok(body.includes(`ktitle${i}`), `title ${i}`)
    }
  })

  it('writes nothing and says so when even titles do not fit', async () => {
    const huge = 'word '.repeat(7000).trim()
    const items = Array.from({ length: 3 }, (_, i) =>
      clean(finding(`h${i}`, { title: `${i} ${huge}`, anchor: 'general', line: null })),
    )
    const { input, rec } = build({
      findings: { blocking: items, questions: [], dropped: [], nits: [] },
    })
    const r = await publish(input)
    assert.equal(r.kind, 'review_too_long')
    assert.equal(r.sentence, SENTENCES.review_too_long)
    assert.equal(rec.creates.length, 0)
  })

  it('removes soft hyphens, word joiners, Arabic marks, Mongolian vowel separators and tag characters from paths', async () => {
    const path = 'src/a\u00ad\u2060\u061c\u180e\u{e0041}\u{e0000}\u{e007f}b.ts'
    const f = clean(finding('p1', { path, anchor: 'general', line: null }))
    const { input, rec } = build({
      findings: { blocking: [f], questions: [], dropped: [], nits: [] },
    })
    await publish(input)
    const body = (rec.creates[0] as CreatePendingReview).body
    assert.ok(/\[`a {7}b\.ts`\]\(/.test(body), body)
    assert.ok(!/[\u00ad\u2060\u061c\u180e\u{e0000}-\u{e007f}]/u.test(body))
  })

  it('shows every invisible character the cleaner removes as a space in a name', async () => {
    const path = 'src/a\u{2062}\u{3164}\u{fe0f}\u{34f}\u{fffa}\u{2028}b.ts'
    const f = clean(finding('p2', { path, anchor: 'general', line: null }))
    const { input, rec } = build({
      findings: { blocking: [f], questions: [], dropped: [], nits: [] },
      lensesRan: ['x\u{2062}\u{3164}y'],
      changedFiles: 3,
      notOpened: ['z\u{fe0f}\u{34f}w'],
      footerStyle: 'full',
    })
    await publish(input)
    const body = (rec.creates[0] as CreatePendingReview).body
    assert.ok(body.includes('[`a      b.ts`]('), body)
    assert.ok(body.includes('`x  y`'))
    assert.ok(body.includes('`z  w`'))
    assert.ok(
      !/[\p{Default_Ignorable_Code_Point}\p{Cc}\u{2028}\u{fff9}-\u{fffb}]/u.test(
        body.replace(/\n/g, ''),
      ),
    )
  })

  it('keeps a very long set of findings under the limit by listing titles only', async () => {
    const long = 'word '.repeat(1100).trim()
    const items = Array.from({ length: 50 }, (_, i) =>
      clean(finding(`d${i}`, { severity: 'minor', title: `t${i}`, body: long })),
    )
    const { input, rec } = build({
      findings: { blocking: [], questions: [], dropped: items, nits: [] },
    })
    assert.equal((await publish(input)).kind, 'drafted')
    const body = (rec.creates[0] as CreatePendingReview).body
    assert.ok(body.length < 65_536)
    assert.ok(body.includes('t49'))
    assert.equal(lastNonBlank(body), markerFor(HEAD))
  })
})

describe('publish: line_not_in_diff and the comment cap', () => {
  it('retries once with every comment moved into the body', async () => {
    const rec = fakeWriter([failure('line_not_in_diff'), { ok: true, reviewId: 78 }])
    const { input } = build(
      {
        findings: {
          blocking: [clean(finding('b1'))],
          questions: [],
          dropped: [],
          nits: [clean(finding('n1', { severity: 'nit', line: 41 }))],
        },
      },
      rec,
    )
    const r = await publish(input)
    assert.equal(rec.creates.length, 2)
    assert.equal((rec.creates[0] as CreatePendingReview).comments.length, 2)
    const retry = rec.creates[1] as CreatePendingReview
    assert.equal(retry.comments.length, 0)
    assert.ok(retry.body.includes('title b1') && retry.body.includes('title n1'))
    assert.equal(lastNonBlank(retry.body), markerFor(HEAD))
    assert.equal(retry.commitId, HEAD)
    assert.equal(r.kind, 'drafted')
    if (r.kind === 'drafted') assert.deepEqual([r.reviewId, r.inline, r.inBody], [78, 0, 2])
  })

  it('does not retry a second time, and reports the failure', async () => {
    const rec = fakeWriter([failure('line_not_in_diff'), failure('line_not_in_diff')])
    const { input } = build({}, rec)
    const r = await publish(input)
    assert.equal(rec.creates.length, 2)
    assert.equal(r.kind, 'write_failed')
    if (r.kind === 'write_failed') assert.equal(r.failure, 'line_not_in_diff')
  })

  it('does not retry when there was no inline comment to move', async () => {
    const rec = fakeWriter([failure('line_not_in_diff')])
    const { input } = build(
      {
        findings: {
          blocking: [clean(finding('g', { line: null, anchor: 'general' }))],
          questions: [],
          dropped: [],
          nits: [],
        },
      },
      rec,
    )
    assert.equal((await publish(input)).kind, 'write_failed')
    assert.equal(rec.creates.length, 1)
  })

  it('keeps the first MAX_COMMENTS inline and combines the rest in the body', async () => {
    const nits = Array.from({ length: MAX_COMMENTS + 5 }, (_, i) =>
      clean(finding(`n${i}`, { severity: 'nit', title: `nitty ${i}` })),
    )
    const { input, rec } = build({ findings: { blocking: [], questions: [], dropped: [], nits } })
    const r = await publish(input)
    const sent = rec.creates[0] as CreatePendingReview
    assert.equal(sent.comments.length, MAX_COMMENTS)
    assert.equal(sent.comments[0]?.body.split('\n')[0], '🟡 **nitty 0**')
    for (let i = MAX_COMMENTS; i < MAX_COMMENTS + 5; i++)
      assert.ok(sent.body.includes(`nitty ${i}`))
    assert.ok(!sent.body.includes('nitty 0**'))
    if (r.kind === 'drafted') assert.deepEqual([r.inline, r.inBody], [MAX_COMMENTS, 5])
  })

  it('puts blocking findings before nits when the cap bites', async () => {
    const nits = Array.from({ length: MAX_COMMENTS }, (_, i) =>
      clean(finding(`n${i}`, { severity: 'nit', title: `nitty ${i}` })),
    )
    const { input, rec } = build({
      findings: { blocking: [clean(finding('b1'))], questions: [], dropped: [], nits },
    })
    await publish(input)
    const sent = rec.creates[0] as CreatePendingReview
    assert.equal(sent.comments[0]?.body.split('\n')[0], '💬 **title b1**')
    assert.ok(sent.body.includes(`nitty ${MAX_COMMENTS - 1}`))
  })
})

describe('publish: a pending review that is already there', () => {
  it('writes nothing more, returns needs-you, and never deletes', async () => {
    const rec = fakeWriter([failure('pending_review_exists', { status: 422 })])
    const { input } = build({}, rec)
    const r = await publish(input)
    assert.equal(r.kind, 'pending_review_exists')
    assert.equal(rec.creates.length, 1)
    assert.deepEqual(rec.other, [])
  })

  it('does not retry after a pending review on the retry either', async () => {
    const rec = fakeWriter([failure('line_not_in_diff'), failure('pending_review_exists')])
    const { input } = build({}, rec)
    assert.equal((await publish(input)).kind, 'pending_review_exists')
    assert.deepEqual(rec.other, [])
  })
})

describe('publish: other write failures', () => {
  it('reports the kind and the wait, and nothing from the writer text', async () => {
    const rec = fakeWriter([
      failure('rate_limited', { retryAfterMs: 5000, message: 'secret ghp_x' }),
    ])
    const { input } = build({}, rec)
    const r = await publish(input)
    assert.equal(r.kind, 'write_failed')
    if (r.kind === 'write_failed') {
      assert.equal(r.failure, 'rate_limited')
      assert.equal(r.retryAfterMs, 5000)
    }
    assert.ok(!JSON.stringify(r).includes('ghp_x'))
  })

  it('turns a writer that throws into an internal failure', async () => {
    const rec = fakeWriter()
    rec.writer.createPendingReview = () => Promise.reject(new Error('boom'))
    const { input } = build({}, rec)
    const r = await publish(input)
    assert.equal(r.kind, 'write_failed')
    if (r.kind === 'write_failed') assert.equal(r.failure, 'internal')
  })
})

describe('publish: over the real writer with GitHub-shaped replies', () => {
  const tokens = { get: () => Promise.resolve('t'), invalidate: () => undefined }
  const pendingReview = {
    id: 80,
    state: 'PENDING',
    commit_id: HEAD,
    body: 'x',
    user: { login: OWNER },
  }

  function realWriter(replies: Response[]) {
    const calls: { url: string; method: string; body: string }[] = []
    const fetchImpl: FetchLike = (url, init) => {
      calls.push({ url, method: String(init.method), body: String(init.body ?? '') })
      return Promise.resolve(replies[Math.min(calls.length - 1, replies.length - 1)] as Response)
    }
    return { writer: githubWriter({ tokens, fetchImpl }), calls }
  }
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

  it('retries a refused line with the comments in the body and only ever POSTs the create', async () => {
    const { writer, calls } = realWriter([
      json(422, {
        message: 'Unprocessable Entity',
        errors: ['Pull request review thread line must be part of the diff'],
      }),
      json(200, pendingReview),
    ])
    const { input } = build({}, { writer, creates: [], other: [] })
    const r = await publish(input)
    assert.equal(r.kind, 'drafted')
    assert.equal(calls.length, 2)
    for (const c of calls) {
      assert.equal(c.method, 'POST')
      assert.ok(c.url.endsWith(`/repos/${REPO}/pulls/${NUMBER}/reviews`))
      assert.ok(!c.body.includes('"event"'))
    }
    assert.equal(JSON.parse(calls[0]?.body ?? '{}').comments.length, 1)
    assert.equal(JSON.parse(calls[1]?.body ?? '{}').comments.length, 0)
  })

  it('maps GitHub one-pending-review reply to the needs-you outcome with one call', async () => {
    const { writer, calls } = realWriter([
      json(422, {
        message: 'Unprocessable Entity',
        errors: ['User can only have one pending review per pull request'],
      }),
    ])
    const { input } = build({}, { writer, creates: [], other: [] })
    assert.equal((await publish(input)).kind, 'pending_review_exists')
    assert.equal(calls.length, 1)
  })
})

describe('publish: properties over many shapes', () => {
  it('every posted body ends with the footer lines and exactly one marker, and no line starts like a bot command', async () => {
    const titles = [
      'plain title',
      'Use `x` here',
      'a_b *c* d',
      'ends with colon:',
      'CJK 日本語 title',
      'emoji ok 🙂',
    ]
    const bodies = [
      'one line',
      'two\n\nparagraphs',
      '- a\n- b',
      'code `x`',
      'a < b and b > c',
      'x'.repeat(500),
    ]
    const paths = [
      'src/a.ts',
      'src/b.ts',
      'weird `name`.ts',
      '@scope/pkg/index.ts',
      '/abs/leading.ts',
      'dir\nnewline.ts',
    ]
    let n = 0
    for (let i = 0; i < 60; i++) {
      const make = (kind: 'major' | 'nit' | 'minor', k: number) => {
        const made = asCleanedFinding(
          finding(`f${i}-${k}`, {
            severity: kind,
            title: titles[(i + k) % titles.length] as string,
            body: bodies[(i * 3 + k) % bodies.length] as string,
            path: paths[(i + k * 2) % paths.length] as string,
            line: (i + k) % 3 === 0 ? null : 11,
            anchor: (i + k) % 3 === 0 ? 'general' : 'inline',
          }),
        )
        return made === null ? [] : [made]
      }
      const findings: PublishFindings = {
        blocking: make('major', 1),
        questions: [],
        dropped: make('minor', 2),
        nits: [...make('nit', 3), ...make('nit', 4)],
      }
      const rec = fakeWriter(
        i % 4 === 0
          ? [failure('line_not_in_diff'), { ok: true, reviewId: 1 }]
          : [{ ok: true, reviewId: 1 }],
      )
      const { input } = build({ findings }, rec)
      await publish(input)
      for (const sent of rec.creates) {
        n++
        const lines = sent.body.split('\n')
        const footerAt = lines.findIndex((l) =>
          l.startsWith('Drafted with PRowlet, checked and sent by @'),
        )
        assert.ok(footerAt >= 0)
        assert.ok(lines[footerAt]?.endsWith(` · ${HEAD}`))
        assert.equal(lastNonBlank(sent.body), markerFor(HEAD))
        assert.equal(sent.body.split('<!--').length - 1, 1)
        assert.equal(readMarker(sent.body, OWNER, OWNER), HEAD)
        for (const text of [sent.body, ...sent.comments.map((c) => c.body)]) {
          for (const line of text.split('\n')) {
            assert.ok(
              !/^(?:[ \t>#+-]|\d+[.)])*[/@!][A-Za-z0-9_]/.test(line),
              `bot-like line: ${line}`,
            )
          }
          assert.ok(!text.replace(markerFor(HEAD) ?? '', '').includes('<!--'))
        }
      }
    }
    assert.ok(n >= 60)
    // A forged severity cannot get a command line into a post: the guard refuses it, and a cast one
    // is refused by the publisher.
    for (const severity of ['x\n/approve', 'x\n!merge', '\n@owner', 'major\n/lgtm']) {
      const forged = finding('forged', { severity } as unknown as Partial<Finding>)
      assert.equal(asCleanedFinding(forged), null, severity)
      const rec = fakeWriter()
      const cast = forged as unknown as PublishFindings['blocking'][number]
      const { input } = build(
        { findings: { blocking: [cast], questions: [], dropped: [], nits: [] } },
        rec,
      )
      assert.equal((await publish(input)).kind, 'bad_input')
      assert.equal(rec.creates.length, 0)
    }
  })
})

describe('publish: the folded map', () => {
  const kept = clean(finding('F1'))
  const member = clean(finding('F2', { line: 40 }))
  const given = (folded: unknown) =>
    build({
      findings: {
        blocking: [kept],
        questions: [],
        dropped: [],
        nits: [],
        folded,
      } as PublishFindings,
    })

  it('takes a map keyed to a listed entry and names its members once', async () => {
    const { input, rec } = given({ F1: [member] })
    assert.equal((await publish(input)).kind, 'drafted')
    const sent = rec.creates[0] as CreatePendingReview
    assert.equal(
      sent.comments[0]?.body,
      `💬 **title F1**\n\nbody F1\n\nThe same goes for [\`a.ts:40\`](https://github.com/${REPO}/blob/${HEAD}/src/a.ts#L40).`,
    )
  })

  it('refuses a member that was not vouched, a key that is not a listed entry, an empty list and a non-record', async () => {
    const raw = finding('F2', { line: 40 }) as unknown as typeof member
    for (const folded of [
      { F1: [raw] },
      { F9: [member] },
      { F1: [] },
      { F1: member },
      Object.defineProperty({}, '__proto__', { value: [member], enumerable: true }),
      [member],
      'F1',
    ]) {
      const { input, rec } = given(folded)
      assert.equal((await publish(input)).kind, 'bad_input', JSON.stringify(folded))
      assert.equal(rec.creates.length, 0)
    }
  })
})

describe('publish: the requesting ids', () => {
  const kept = clean(finding('F1'))
  const question = clean(finding('F2', { line: 40 }))
  const given = (requesting: unknown) =>
    build({
      findings: {
        blocking: [kept],
        questions: [question],
        dropped: [],
        nits: [],
        ...(requesting === undefined ? {} : { requesting }),
      } as unknown as PublishFindings,
    })

  it('takes none, an empty list or ids of listed standing entries, and writes the same review for each', async () => {
    const bodies: (string | undefined)[] = []
    for (const requesting of [undefined, [], ['F1']]) {
      const { input, rec } = given(requesting)
      assert.equal((await publish(input)).kind, 'drafted')
      bodies.push((rec.creates[0] as CreatePendingReview).body)
    }
    assert.equal(new Set(bodies).size, 1, 'nothing renders the ids')
  })

  it('refuses an id that is not a listed standing entry, a repeated id and a value that is not a list', async () => {
    for (const requesting of [['F9'], ['F2'], ['F1', 'F1'], [1], 'F1', { F1: true }, null]) {
      const { input, rec } = given(requesting)
      assert.equal((await publish(input)).kind, 'bad_input', JSON.stringify(requesting))
      assert.equal(rec.creates.length, 0)
    }
  })
})

describe('publish: the body it returns', () => {
  it('a draft returns exactly the body it sent', async () => {
    const { input, rec } = build()
    const out = await publish(input)
    assert.equal(out.kind, 'drafted')
    assert.equal(rec.creates.length, 1)
    assert.equal(out.kind === 'drafted' ? out.body : undefined, rec.creates[0]?.body)
  })

  it('a write GitHub refuses returns the body it tried to send, so the text is not lost', async () => {
    const { input, rec } = build({}, fakeWriter([failure('forbidden')]))
    const out = await publish(input)
    assert.equal(out.kind, 'write_failed')
    assert.equal(out.kind === 'write_failed' ? out.body : undefined, rec.creates[0]?.body)
    assert.ok((rec.creates[0]?.body ?? '') !== '')
  })
})

describe('[publishing] footer_style', () => {
  const bodyWith = async (over: Parameters<typeof build>[0]): Promise<string> => {
    const { input, rec } = build(over)
    await publish(input)
    return (rec.creates[0] as CreatePendingReview).body
  }
  const first = `Drafted with PRowlet, checked and sent by @${OWNER} · ${HEAD}`
  const checked = '**Checked for** bugs (1 found), security (nothing found)'
  const end = `\n\n${markerFor(HEAD)}`

  it('full is the default: the checks with the kinds of risky file, and a folded part about the review', async () => {
    const rest = { ...build().input }
    delete rest.footerStyle
    const rec = fakeWriter()
    await publish({
      ...rest,
      writer: rec.writer,
      lensesRan: ['correctness', 'security', 'scrutiny'],
      riskKinds: ['lockfile', 'ci'],
    })
    const body = (rec.creates[0] as CreatePendingReview).body
    assert.ok(
      body.endsWith(
        `${first}\n${checked}, risky files (a CI file and a lockfile; nothing found)${end}`,
      ),
      body,
    )
    assert.ok(
      body.includes('<summary>About this review · 1 of 3 files read in full</summary>'),
      body,
    )
  })

  it('names keeps the checks without the folded part, and one_line is its first line alone', async () => {
    const names = await bodyWith({ footerStyle: 'names' })
    assert.ok(names.endsWith(`${first}\n${checked}${end}`), names)
    assert.doesNotMatch(names, /<details>/)
    const one = await bodyWith({ footerStyle: 'one_line' })
    assert.ok(one.endsWith(`${first}${end}`), one)
    assert.doesNotMatch(one, /Checked for|<details>/)
    // what was not read is said in every style
    for (const body of [names, one])
      assert.match(body, /^1 of 3 files was read in full, the other 2 only in the diff\.$/m)
    for (const body of [names, one])
      assert.match(body, /^Only in the diff: `logo\.png` and `pnpm-lock\.yaml`\.$/m)
  })

  it('names the reading pass when it opened something', async () => {
    const body = await bodyWith({ footerStyle: 'full', openedOnly: ['docs/a.md'] })
    assert.ok(body.includes('Also ran: reading (documents or tests were still unopened).'), body)
  })

  it('refuses a style or a kind it does not know', async () => {
    for (const over of [{ footerStyle: 'loud' }, { riskKinds: ['a/path.ts'] }]) {
      const { input, rec } = build(over as never)
      assert.equal((await publish(input)).kind, 'bad_input', JSON.stringify(over))
      assert.equal(rec.creates.length, 0)
    }
  })
})

describe('publisher: no line it posts starts a bot command', () => {
  it('keeps a diagram holding one behind a visible prefix in every comment and the body', async () => {
    const commands = 'box\n/approve\n  /lgtm\n!merge'
    const inline = clean(finding('b1', { diagram: commands }))
    const general = clean(
      finding('b2', { anchor: 'general', line: null, endLine: null, diagram: commands }),
    )
    const { input, rec } = build({
      findings: { blocking: [inline, general], questions: [], dropped: [], nits: [] },
    })
    await publish(input)
    const sent = rec.creates.flatMap((c) => [c.body, ...c.comments.map((x) => x.body)])
    assert.ok(sent.some((text) => text.includes('| /approve')))
    for (const text of sent) assert.equal(hasCommandLine(text), false, text)
  })
})
