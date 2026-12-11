// `prowlet dismiss-finding ... --remember` against a real in-memory state database and a notes folder in memory:
// the reason kept as a note with its origin, the order of the two writes, and every case where nothing is written.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { windowActions } from '../../src/core/command-window.js'
import { refOf } from '../../src/core/findingDismissals.js'
import type { Ports } from '../../src/core/ports.js'
import type {
  KeptFinding,
  NewJob,
  NewReviewRecord,
  WatchStore,
} from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fakePorts } from '../fakes.js'
import { PROFILE, lcg, notesRig } from '../memoryRig.js'

const T0 = Date.parse('2026-12-11T18:02:11Z')
const WATCH_ALL = '[github]\naccount = "octocat"\n[watch]\nallow = "all"\n'
const HEAD = 'a'.repeat(40)
const REF_A = refOf('src/a.ts|correctness|the loop skips the last row', 'major', false)
const NOTES_FILE = `${PROFILE}/repos/acme__api.md`
const REASON = 'SQL migrations are applied by hand before the code deploys'

let store: WatchStore
let rig: ReturnType<typeof notesRig>
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  rig = notesRig()
})
afterEach(() => store.close())

function ports(): Ports {
  const base = fakePorts({ clock: rig.clock, rng: lcg() })
  return {
    ...base,
    app: {
      ...base.app,
      readConfig: () => Promise.resolve({ kind: 'text' as const, text: WATCH_ALL }),
      openStore: () => Promise.resolve({ ...store, close: () => undefined }),
      profile: rig.profile,
      github: () => {
        throw new Error('no GitHub in this test')
      },
    },
  }
}

async function run(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const code = await main(argv, { out: (t) => out.push(t), err: (t) => err.push(t) }, ports(), {
    version: '0',
  })
  return { code, out: out.join(''), err: err.join('') }
}

const kept = (over: Partial<KeptFinding>): KeptFinding => ({
  id: 'x',
  severity: 'major',
  category: 'correctness',
  file: 'src/a.ts',
  line: 11,
  endLine: null,
  text: 'The loop skips the last row\nThe final page is never shown.',
  kept: true,
  lens: 'correctness',
  verdict: 'confirmed',
  ...over,
})

const record = (findings: KeptFinding[]): NewReviewRecord => ({
  jobId: 1,
  repo: 'acme/api',
  number: 412,
  headSha: HEAD,
  baseSha: 'b'.repeat(40),
  gate: 'REVISE',
  reasons: ['surviving_finding'],
  findingsText: '',
  findings,
  draftText: null,
  coverage: { readInFull: ['src/a.ts'], diffOnly: [], deleted: [], binary: [] },
  lenses: [],
  postedKind: 'comment',
  reviewId: null,
  model: null,
  costUsd: null,
  costPartial: false,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  createdAt: T0 - 60_000,
})

const job: NewJob = {
  repo: 'acme/api',
  number: 412,
  headSha: HEAD,
  baseSha: 'c'.repeat(40),
  baseRef: 'main',
  title: 'Add retry to the uploader',
  author: 'sam',
  via: 'user',
  state: 'queued',
  source: 'notification',
}

const seed = (findings: KeptFinding[] = [kept({ id: 'f1' })]): void => {
  store.saveCheck(
    {
      repo: 'acme/api',
      number: 412,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0 - 5 * 60_000,
      fingerprint: null,
      detail: null,
    },
    job,
  )
  store.saveReviewRecord(record(findings))
}

const dismiss = (...extra: string[]): ReturnType<typeof run> =>
  run('dismiss-finding', 'acme/api#412', 'F1', '--reason', REASON, ...extra)

const notesText = (): string | undefined => rig.files.files.get(NOTES_FILE)?.text
const logText = (): string => rig.files.files.get(`${PROFILE}/log.md`)?.text ?? ''

describe('dismiss-finding --remember', () => {
  it('keeps the reason as the repository note, with the dismissal as its origin', async () => {
    seed()
    const result = await dismiss('--remember')
    assert.equal(result.code, 0)
    assert.equal(result.err, '')
    assert.match(
      result.out,
      /^dismissed F1 \(The loop skips the last row\) of acme\/api#412 on this Mac only/,
    )
    assert.match(result.out, /noted m-[0-9a-f]{8} for acme\/api; reviews do not use notes yet\n$/)
    assert.match(
      notesText() ?? '',
      new RegExp(
        `^repo: acme/api\\n\\n## m-[0-9a-f]{8}\\nfact: ${REASON}\\nfrom: dismiss-finding acme/api#412 F1 \\(major, correctness, src/a\\.ts\\) at 2026-12-11T18:02:11Z\\nadded: 2026-12-11T18:02:11Z\\n$`,
      ),
    )
    assert.match(
      logText(),
      /added m-[0-9a-f]{8} to acme\/api \(from dismiss-finding acme\/api#412 F1/,
    )
  })

  it('does the dismissal and the note in one invocation', async () => {
    seed()
    await dismiss('--remember')
    assert.equal(store.listDismissals('acme/api', 412).length, 1)
    assert.ok(notesText() !== undefined)
    const listed = await run('memory', 'acme/api')
    assert.match(listed.out, /acme\/api: 1 note\n/)
    assert.match(
      listed.out,
      /from dismiss-finding acme\/api#412 F1 \(major, correctness, src\/a\.ts\)/,
    )
    assert.doesNotMatch(listed.out, /not an origin this version writes/)
  })

  it('without the flag writes no note', async () => {
    seed()
    assert.equal((await dismiss()).code, 0)
    assert.equal(notesText(), undefined)
    assert.equal(rig.files.writes.length, 0)
  })

  it('never copies the finding title or text into the note', async () => {
    seed()
    await dismiss('--remember')
    assert.doesNotMatch(notesText() ?? '', /loop skips|final page/i)
  })

  it('keeps only plain path characters from a path a stranger wrote', async () => {
    seed([kept({ id: 'f1', file: 'src/evil\u202e\nname"; fact: x.ts' })])
    const result = await dismiss('--remember')
    assert.equal(result.code, 0)
    const from = /^from: (.*)$/m.exec(notesText() ?? '')?.[1] ?? ''
    assert.match(
      from,
      /^dismiss-finding acme\/api#412 F1 \(major, correctness, src\/evil\?name\?\?\?fact\?\?x\.ts\) at /,
    )
  })

  it('refuses --remember without a reason, dismissing and writing nothing', async () => {
    seed()
    for (const argv of [
      ['dismiss-finding', 'acme/api#412', 'F1', '--remember'],
      ['dismiss-finding', 'acme/api#412', 'F1', '--reason', '   ', '--remember'],
    ]) {
      const result = await run(...argv)
      assert.equal(result.code, 2)
    }
    assert.deepEqual(store.listDismissals('acme/api', 412), [])
    assert.equal(rig.files.writes.length, 0)
  })

  it('refuses a reason that cannot be a note before dismissing anything', async () => {
    seed()
    const result = await run(
      'dismiss-finding',
      'acme/api#412',
      'F1',
      '--reason',
      'a\u2003b',
      '--remember',
    )
    assert.equal(result.code, 2)
    assert.match(
      result.err,
      /^prowlet: the reason cannot be kept as a note: a note cannot hold control or hidden characters/,
    )
    assert.deepEqual(store.listDismissals('acme/api', 412), [])
    assert.equal(rig.files.writes.length, 0)
  })

  it('writes no note when the finding the owner saw is stale', async () => {
    seed()
    const result = await dismiss('--remember', '--head', 'b'.repeat(40), '--ref', REF_A)
    assert.equal(result.code, 1)
    assert.match(result.err, /changed since you looked/)
    const wrongRef = await dismiss('--remember', '--head', HEAD, '--ref', 'zzzz')
    assert.equal(wrongRef.code, 1)
    const unknown = await run(
      'dismiss-finding',
      'acme/api#412',
      'F9',
      '--reason',
      REASON,
      '--remember',
    )
    assert.equal(unknown.code, 1)
    assert.deepEqual(store.listDismissals('acme/api', 412), [])
    assert.equal(notesText(), undefined)
    assert.equal(rig.files.writes.length, 0)
  })

  it('writes the note when the head and ref match what the owner saw', async () => {
    seed()
    const result = await dismiss('--remember', '--head', HEAD, '--ref', REF_A)
    assert.equal(result.code, 0)
    assert.ok(notesText() !== undefined)
  })

  it('a security finding is dismissed as before, its note is written, and the output says a note never sets it aside', async () => {
    seed([
      kept({
        id: 's1',
        severity: 'blocker',
        lens: 'security',
        text: 'A key is committed\nIt is in the diff.',
      }),
    ])
    const result = await dismiss('--remember')
    assert.equal(result.code, 0)
    assert.equal(store.listDismissals('acme/api', 412).length, 1)
    assert.match(result.out, /noted m-[0-9a-f]{8} for acme\/api/)
    assert.match(
      result.out,
      /this is a security finding, and a note can never set a security finding aside\n$/,
    )
    assert.match(
      notesText() ?? '',
      /from: dismiss-finding acme\/api#412 F1 \(blocker, [a-z-]+, src\/a\.ts\)/,
    )
  })

  it('a finding that is already dismissed still gets the note, once', async () => {
    seed()
    assert.equal((await dismiss()).code, 0)
    const again = await dismiss('--remember')
    assert.equal(again.code, 0)
    assert.match(again.out, /is already dismissed; nothing changed\n/)
    assert.match(again.out, /noted m-[0-9a-f]{8} for acme\/api/)
    assert.equal(store.listDismissals('acme/api', 412).length, 1)
  })

  it('says already remembered for the same text and writes nothing new', async () => {
    seed()
    await dismiss('--remember')
    const before = notesText()
    const writes = rig.files.writes.length
    const again = await dismiss('--remember')
    assert.equal(again.code, 0)
    assert.match(again.out, /already remembered for acme\/api as m-[0-9a-f]{8}\n$/)
    assert.equal(notesText(), before)
    assert.equal(rig.files.writes.length, writes)
  })

  it('a note that cannot be written leaves the dismissal standing and says both, exit 1', async () => {
    seed()
    rig.files.append = () => Promise.reject(Object.assign(new Error('disk'), { code: 'EACCES' }))
    const result = await dismiss('--remember')
    assert.equal(result.code, 1)
    assert.match(result.out, /^dismissed F1 /)
    assert.equal(
      result.err,
      'prowlet: the finding was dismissed, but the note was not kept: the notes could not be read or written (EACCES)\n',
    )
    assert.equal(store.listDismissals('acme/api', 412).length, 1)
    assert.equal(notesText(), undefined)
  })

  it('a repository that is full of notes keeps the dismissal and refuses the note', async () => {
    seed()
    const lines = ['repo: acme/api']
    for (let n = 0; n < 50; n += 1) {
      lines.push(
        `## m-${n.toString(16).padStart(8, '0')}\nfact: note ${n}\nfrom: remember\nadded: 2026-12-11T18:02:11Z`,
      )
    }
    rig.files.files.set(NOTES_FILE, { text: `${lines.join('\n\n')}\n`, mode: 0o600 })
    const result = await dismiss('--remember')
    assert.equal(result.code, 1)
    assert.match(
      result.err,
      /the finding was dismissed, but the note was not kept: acme\/api already has 50 notes/,
    )
    assert.equal(store.listDismissals('acme/api', 412).length, 1)
  })

  it('the usage line names the flag', async () => {
    const result = await run('dismiss-finding', 'acme/api#412')
    assert.equal(result.code, 2)
    assert.match(result.err, /\[--include-same-title\] \[--remember\]\n$/)
  })

  it('the window action sends the flag when asked, and not otherwise', async () => {
    seed()
    const actions = windowActions({
      args: [],
      io: { out: () => undefined, err: () => undefined },
      ports: ports(),
    })
    const seen = { head: HEAD, ref: REF_A }
    const plain = await actions.dismissFinding('acme/api', 412, 'F1', REASON, seen, false)
    assert.equal(plain.exit, 0)
    assert.equal(notesText(), undefined)
    const remembered = await actions.dismissFinding(
      'acme/api',
      412,
      'F1',
      REASON,
      seen,
      false,
      true,
    )
    assert.equal(remembered.exit, 0)
    assert.match(notesText() ?? '', /fact: SQL migrations/)
  })
})
