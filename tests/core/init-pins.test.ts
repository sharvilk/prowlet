// `prowlet init` and a repository id PRowlet recorded but can no longer read. Only the owner's own "y" at a terminal
// records one again, after seeing what GitHub says about the name and what PRowlet's own records say; every other
// way ends with nothing changed. A recorded id that reads fine is never touched.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { approvalBlock, approvalFactsNow } from '../../src/core/approvalGates.js'
import type { ApprovalFactsInput } from '../../src/core/approvalGates.js'
import { READ_LIMIT_MS, TOTAL_LIMIT_MS } from '../../src/core/init-pins.js'
import type { GithubHttp, HttpResponse, WatchStore } from '../../src/core/watch-ports.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { clearState } from '../approvalFixtures.js'
import { FakeGithub, json } from '../fake-github.js'
import { liveRun } from '../liveRun.js'
import { CONFIG, HOOK, rig } from '../setup-rig.js'

const HEAD = 'a'.repeat(40)
const REPO = 'acme/api'
const NOW = 1_000
const CONFIG_TEXT = [
  '[watch]',
  'allow = "list"',
  'own_pull_requests = "off"',
  '[schedule]',
  'wait_for_interactive = false',
  '[notify]',
  `webhook = "${HOOK}"`,
  '[github]',
  'account = "octo-cat"',
  `[repos."${REPO}"]`,
  '[repos."acme/web"]',
  '',
].join('\n')

let dir: string
let path: string
let store: WatchStore
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-init-pins-'))
  path = join(dir, 'state.db')
  store = await openWatchStore(path)
})
afterEach(async () => {
  store.close()
  await rm(dir, { recursive: true, force: true })
})

async function raw(sql: string, ...params: (string | number)[]): Promise<void> {
  const { DatabaseSync } = await loadSqlite()
  const db = new DatabaseSync(path)
  db.prepare(sql).run(...params)
  db.close()
}

const damage = (repo: string): Promise<void> =>
  raw('UPDATE repo_pins SET repository_id = ? WHERE repo = ?', 'garbled', repo)

const hold = (repo: string, id: string): Promise<void> =>
  raw(
    `INSERT INTO approval_holds (job_id, kind, repo, number, head_sha, base_ref, repository_id, held_at, next_check_at)
     VALUES (1, 'held', ?, 1, ?, 'main', ?, 1, 1)`,
    repo,
    HEAD,
    id,
  )

/** A finished review's row for `repo`, as the outcome and repository id it stored. */
async function outcomeRow(repo: string, number: number, id: string, kind: string): Promise<void> {
  store.saveCheck(
    {
      repo,
      number,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: 1,
      fingerprint: null,
      detail: null,
    },
    {
      repo,
      number,
      headSha: HEAD,
      baseSha: 'c'.repeat(40),
      baseRef: 'main',
      title: 't',
      author: 'sam',
      via: 'user',
      state: 'queued',
      source: 'search',
    },
  )
  await raw(
    'UPDATE jobs SET repository_id = ?, outcome = ? WHERE repo = ? AND number = ?',
    id,
    kind,
    repo,
    number,
  )
}

type Facts = { id?: unknown; full_name?: string; html_url?: string; created_at?: string }

const repoBody = (id: unknown, over: Facts = {}): unknown => ({
  id,
  full_name: 'Acme/API',
  html_url: 'https://github.com/Acme/API',
  created_at: '2024-03-01T10:00:00Z',
  default_branch: 'main',
  ...over,
})

function github(reply: HttpResponse): FakeGithub {
  const gh = new FakeGithub()
  gh.on('/repos/acme/api$', reply)
  gh.on('/repos/acme/web$', json(200, repoBody(77, { full_name: 'acme/web' })))
  return gh
}

/** The approval gates as the publisher feeds them for a pull request in REPO whose repository has id `repositoryId`. */
function gate(repositoryId: string): ReturnType<typeof approvalBlock> {
  const input: ApprovalFactsInput = {
    codeSwitch: true,
    ownerSwitch: true,
    settings: {
      approve: true,
      publish: 'post',
      acceptStaleApproval: false,
      holdForOthers: true,
      skipLabels: [],
      skipAuthors: [],
    },
    pin: store.getPin(REPO),
    paused: false,
    pull: {
      headSha: HEAD,
      labels: [],
      authorLogin: 'sam',
      authorIsBot: false,
      repositoryId,
      closed: false,
    },
    viewerLogin: 'octo-cat',
    reviewedHead: HEAD,
    reviewedBaseRef: 'main',
    intentRan: true,
    state: clearState(HEAD),
  }
  return approvalBlock(approvalFactsNow(input))
}

type Run = { interactive?: boolean; answers?: string[]; github?: GithubHttp; flags?: string[] }

async function run(over: Run = {}) {
  const r = await rig({
    store,
    ...(over.github === undefined ? {} : { github: over.github }),
    interactive: over.interactive ?? false,
    answers: over.answers ?? [],
    files: { [CONFIG]: CONFIG_TEXT },
  })
  const result = await r.prowlet('init', '--no-service', ...(over.flags ?? []))
  return { ...result, asked: r.terminal.asked, r }
}

const PROMPT = `Is this the repository you approved for? Record id 9001 for ${REPO}? [y/N] `

describe('init and an unreadable recorded repository id', () => {
  beforeEach(async () => {
    store.pinRepository(REPO, '5001', NOW)
    await damage(REPO)
  })
  const found = (): FakeGithub => github(json(200, repoBody(9001)))

  it('at a terminal shows the evidence and asks; only y records it, and approvals follow the new pin', async () => {
    assert.equal(gate('9001'), 'not_opted_in')
    const gh = found()
    const { code, out, asked } = await run({ interactive: true, answers: ['y'], github: gh })
    assert.equal(code, 0)
    assert.deepEqual(asked, [PROMPT])
    assert.ok(
      out.includes(
        `${REPO}: PRowlet cannot read the GitHub id it recorded for this repository, so it posts and approves nothing there.\n` +
          '  GitHub names it Acme/API (https://github.com/Acme/API), id 9001, created 2024-03-01.\n' +
          '  No record of an approval PRowlet made for this name confirms it. Check the creation date: a repository deleted and made again under this name has a new id and a recent creation date, and recording this id lets PRowlet approve there.\n',
      ),
      out,
    )
    assert.match(out, /Recorded id 9001 for acme\/api\./)
    assert.equal(gh.calls[0]?.options.noRedirect, true)
    assert.equal(store.getPin(REPO), '9001')
    assert.equal(gate('9001'), null)
    assert.equal(gate('5001'), 'not_opted_in')
  })

  const CONFIRMS = "PRowlet's records of its own approvals for this name carry the same id."
  const NO_CONFIRMATION =
    /No record of an approval PRowlet made for this name confirms it\. Check the creation date: a repository deleted and made again under this name has a new id and a recent creation date, and recording this id lets PRowlet approve there\./

  it('says the id is confirmed by an approval hold, or by an approved outcome, that carries it', async () => {
    await hold(REPO, '9001')
    const held = await run({ interactive: true, answers: ['n'], github: found() })
    assert.ok(held.out.includes(CONFIRMS), held.out)
    assert.doesNotMatch(held.out, NO_CONFIRMATION)
    await raw('DELETE FROM approval_holds')
    await outcomeRow(REPO, 1, '9001', 'approved')
    const approved = await run({ interactive: true, answers: ['n'], github: found() })
    assert.ok(approved.out.includes(CONFIRMS), approved.out)
  })

  it('does not count outcomes that repeat what GitHub said at the time: they agree but confirm nothing', async () => {
    await outcomeRow(REPO, 1, '9001', 'needs_you')
    await outcomeRow(REPO, 2, '9001', 'draft')
    await outcomeRow(REPO, 3, '9001', 'posted')
    const { out, asked } = await run({ interactive: true, answers: ['n'], github: found() })
    assert.deepEqual(asked, [PROMPT])
    assert.doesNotMatch(out, /carry the same id/)
    assert.match(out, NO_CONFIRMATION)
  })

  it('refuses when any record, of any kind, carries another id', async () => {
    await outcomeRow(REPO, 1, '5001', 'needs_you')
    await hold(REPO, '9001')
    const { out, asked } = await run({ interactive: true, answers: ['y'], github: found() })
    assert.deepEqual(asked, [])
    assert.match(out, /carry the id 5001, and GitHub gives 9001/)
    assert.equal(store.getPin(REPO), null)
  })

  it('refuses, asking nothing, when an own record carries another id', async () => {
    await hold(REPO, '5001')
    const { code, out, asked } = await run({ interactive: true, answers: ['y'], github: found() })
    assert.equal(code, 0)
    assert.deepEqual(asked, [])
    assert.match(
      out,
      /own records for this name carry the id 5001, and GitHub gives 9001: this is not the repository/,
    )
    assert.equal(store.getPin(REPO), null)
  })

  it('refuses when any one record differs among several', async () => {
    await hold(REPO, '9001')
    await raw(
      `INSERT INTO approval_holds (job_id, kind, repo, number, head_sha, base_ref, repository_id, held_at, next_check_at)
       VALUES (2, 'held', ?, 2, ?, 'main', '123', 1, 1)`,
      REPO,
      HEAD,
    )
    const { out, asked } = await run({ interactive: true, answers: ['y'], github: found() })
    assert.deepEqual(asked, [])
    assert.match(out, /carry the id 123/)
    assert.equal(store.getPin(REPO), null)
  })

  it('--yes never records it, at a terminal or not, and says to run init without --yes', async () => {
    for (const interactive of [true, false]) {
      const { code, out, asked } = await run({
        interactive,
        answers: ['y'],
        github: found(),
        flags: ['--yes'],
      })
      assert.equal(code, 0)
      assert.deepEqual(asked, [])
      assert.match(
        out,
        /Recording an id needs your own answer at a terminal: run `prowlet init` there, without --yes\./,
      )
      assert.equal(store.getPin(REPO), null)
    }
  })

  it('without a terminal says the same and changes nothing', async () => {
    const { code, out, asked } = await run({ github: found() })
    assert.equal(code, 0)
    assert.deepEqual(asked, [])
    assert.match(out, /Recording an id needs your own answer at a terminal/)
    assert.equal(store.getPin(REPO), null)
    assert.equal(gate('9001'), 'not_opted_in')
  })

  it('a cancelled question records nothing and says only that init stopped', async () => {
    const { code, out, err } = await run({ interactive: true, answers: [], github: found() })
    assert.equal(code, 1)
    assert.doesNotMatch(out, /Left acme\/api/)
    assert.match(err, /stopped at a question\./)
    assert.equal(store.getPin(REPO), null)
  })

  it('counts an id recorded before a cancelled question as written', async () => {
    store.pinRepository('acme/web', '5002', NOW)
    await damage('acme/web')
    // beside the list the background question comes first; printing plain lines, after the ids
    for (const [flags, answers] of [
      [[], ['n', 'y']],
      [['--plain'], ['y']],
    ] as const) {
      await damage(REPO)
      const r = await rig({
        store,
        github: found(),
        interactive: true,
        answers: [...answers],
        files: { [CONFIG]: CONFIG_TEXT },
      })
      const done = await liveRun(r.ports, ['init', ...flags])
      const screen = done.screen.replace(/\n\s+/g, ' ')
      assert.equal(done.code, 1, screen)
      assert.equal(store.getPin(REPO), '9001')
      assert.ok(
        screen.includes(
          'prowlet: stopped at a question. Your settings are kept as they were. The repository id of acme/api was recorded.',
        ),
        screen,
      )
      assert.ok(!screen.includes('Nothing was written'), screen)
      assert.ok(!screen.includes('Left acme/web'), screen)
    }
  })

  it('at a terminal, n or Enter or anything else leaves it as it was', async () => {
    for (const answers of [['n'], [''], ['maybe']]) {
      const { out } = await run({ interactive: true, answers, github: found() })
      assert.match(out, /Left acme\/api as it was\./)
      assert.equal(store.getPin(REPO), null)
    }
  })

  it('does not record when a readable id appeared between the read and the write', async () => {
    const { r } = await (async () => {
      const r = await rig({
        store,
        github: found(),
        interactive: true,
        answers: ['y'],
        files: { [CONFIG]: CONFIG_TEXT },
      })
      const open = r.ports.app.openStore
      r.ports.app.openStore = async () => {
        await raw('UPDATE repo_pins SET repository_id = ? WHERE repo = ?', '5001', REPO)
        return open()
      }
      return { r }
    })()
    const { code, out } = await r.prowlet('init', '--no-service')
    assert.equal(code, 0)
    assert.match(out, /acme\/api: the recorded id reads fine now; nothing was changed\./)
    assert.equal(store.getPin(REPO), '5001')
  })

  it('says so when the pin was removed between the read and the write', async () => {
    const r = await rig({
      store,
      github: found(),
      interactive: true,
      answers: ['y'],
      files: { [CONFIG]: CONFIG_TEXT },
    })
    const open = r.ports.app.openStore
    r.ports.app.openStore = async () => {
      await raw('DELETE FROM repo_pins WHERE repo = ?', REPO)
      return open()
    }
    const { code, out } = await r.prowlet('init', '--no-service')
    assert.equal(code, 0)
    assert.match(
      out,
      /acme\/api: the recorded id was removed in the meantime; nothing was changed\./,
    )
    assert.doesNotMatch(out, /reads fine now/)
    assert.equal(store.getPin(REPO), null)
  })

  it('asks after every read, so the time spent on a question is not counted against the reads', async () => {
    store.pinRepository('acme/web', '6', NOW)
    await damage('acme/web')
    const gh = new FakeGithub()
    gh.on('/repos/acme/api$', json(200, repoBody(9001)))
    gh.on('/repos/acme/web$', json(200, repoBody(77, { full_name: 'acme/web' })))
    const r = await rig({
      store,
      github: gh,
      interactive: true,
      answers: ['n', 'n'],
      files: { [CONFIG]: CONFIG_TEXT },
    })
    let released = (): void => undefined
    const late = new Promise<void>((resolve) => (released = resolve))
    r.ports.deadlines = {
      sleep: (ms, signal) =>
        ms === TOTAL_LIMIT_MS
          ? late
          : new Promise((resolve) =>
              signal.addEventListener('abort', () => resolve(), { once: true }),
            ),
    }
    const ask = r.terminal.ask.bind(r.terminal)
    r.terminal.ask = (question) => {
      released()
      return ask(question)
    }
    const { out } = await r.prowlet('init', '--no-service')
    assert.doesNotMatch(out, /out of time/)
    assert.equal(r.terminal.asked.length, 2)
    assert.match(out, /GitHub names it acme\/web/)
    assert.match(out, /GitHub names it Acme\/API/)
  })

  it('changes nothing for a renamed name, another full name, nothing there, a refusal, a rate limit or a body with no id', async () => {
    const cases: [HttpResponse, RegExp][] = [
      [
        json(301, null, { location: 'https://api.github.com/repositories/42' }),
        /sends that name somewhere else/,
      ],
      [json(302, null), /sends that name somewhere else/],
      [json(307, null), /sends that name somewhere else/],
      [json(308, null), /sends that name somewhere else/],
      [json(303, null), /could not be checked just now \(GitHub answered with status 303\)/],
      [
        json(304, null),
        /could not be checked just now \(GitHub answered 304 to a request with no ETag\)/,
      ],
      [
        json(200, repoBody(9001, { full_name: 'other/thing' })),
        /with a repository called other\/thing/,
      ],
      [json(404, { message: 'Not Found' }), /does not show a repository by that name now/],
      [
        json(403, { message: 'Resource not accessible' }),
        /could not be checked just now \(GitHub refused the request \(403\)/,
      ],
      [json(500, {}), /could not be checked just now \(GitHub had a problem \(500\)/],
      [
        json(
          403,
          { message: 'API rate limit exceeded' },
          { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '9999999999' },
        ),
        /could not be checked just now \(GitHub is rate limiting this token/,
      ],
      [json(200, repoBody('abc')), /GitHub sent something unexpected \(repo\.id\)/],
      [json(200, repoBody(-4)), /GitHub sent something unexpected \(repo\.id\)/],
    ]
    for (const [reply, expected] of cases) {
      const { code, out, asked } = await run({
        interactive: true,
        answers: ['y'],
        github: github(reply),
      })
      assert.equal(code, 0)
      assert.deepEqual(asked, [])
      assert.match(out, expected)
      assert.equal(store.getPin(REPO), null, out)
    }
  })

  it('treats the full name case-insensitively', async () => {
    const { out } = await run({
      interactive: true,
      answers: ['n'],
      github: github(json(200, repoBody(9001, { full_name: 'ACME/api' }))),
    })
    assert.match(out, /GitHub names it ACME\/api/)
  })

  it('shows no address or date it cannot vouch for', async () => {
    const { out } = await run({
      interactive: true,
      answers: ['n'],
      github: github(
        json(200, repoBody(9001, { html_url: 'https://evil.example/x', created_at: 'sometime' })),
      ),
    })
    assert.ok(out.includes('  GitHub names it Acme/API, id 9001.\n'), out)
  })

  it('does not fail init when GitHub is not available or the question cannot be asked', async () => {
    const none = await run({ interactive: true, answers: ['y'] })
    assert.equal(none.code, 0)
    assert.match(none.out, /Recorded repository ids could not be checked/)
    const r = await rig({
      store,
      github: found(),
      interactive: true,
      files: { [CONFIG]: CONFIG_TEXT },
    })
    r.terminal.ask = () => Promise.reject(new Error('terminal gone'))
    const asked = await r.prowlet('init', '--no-service')
    assert.equal(asked.code, 0)
    assert.match(asked.out, /Recorded repository ids could not be checked/)
    assert.equal(store.getPin(REPO), null)
  })
})

describe('init and a recorded repository id that reads fine', () => {
  beforeEach(() => store.pinRepository(REPO, '5001', NOW))

  it('that differs from GitHub is stated as a fact, never changed, even with --yes', async () => {
    const { code, out } = await run({ github: github(json(200, repoBody(9001))), flags: ['--yes'] })
    assert.equal(code, 0)
    assert.match(
      out,
      /acme\/api: the repository id PRowlet recorded \(5001\) is not the id GitHub gives this name now \(9001\)\. PRowlet changed nothing and does not approve there\./,
    )
    assert.doesNotMatch(out, /deleted|made again|Recorded id/)
    assert.equal(store.getPin(REPO), '5001')
    assert.equal(store.listPins()[0]?.pinnedAt, NOW)
    assert.equal(gate('9001'), 'not_opted_in')
  })

  it('that matches GitHub, or whose name answers with a redirect or another name, is not mentioned', async () => {
    for (const reply of [
      json(200, repoBody(5001)),
      json(301, null),
      json(200, repoBody(9001, { full_name: 'other/thing' })),
      json(404, {}),
    ]) {
      const { out } = await run({ github: github(reply) })
      assert.doesNotMatch(out, /acme\/api/)
    }
    assert.equal(store.getPin(REPO), '5001')
  })

  it('names, in one line and without reading, a recorded id for a repository that is not watched', async () => {
    store.pinRepository('gone/repo', '8', NOW)
    const gh = github(json(200, repoBody(5001)))
    const { out } = await run({ github: gh })
    assert.match(
      out,
      /Recorded ids for repositories PRowlet does not watch were not checked: gone\/repo\./,
    )
    assert.deepEqual(gh.paths('/repos/gone'), [])
  })
})

describe('init and GitHub that does not answer', () => {
  const hung: GithubHttp = { get: () => new Promise(() => undefined) }

  /** Deadlines that pass at once for the lengths named, and never for any other. */
  const passing = (...lengths: number[]) => ({
    sleep: (ms: number, signal: AbortSignal): Promise<void> =>
      new Promise((resolve) => {
        if (lengths.includes(ms) || signal.aborted) return resolve()
        signal.addEventListener('abort', () => resolve(), { once: true })
      }),
  })

  async function many(count: number, deadlines: ReturnType<typeof passing>) {
    const repos = Array.from({ length: count }, (_, i) => `acme/r${i}`)
    for (const repo of repos) store.pinRepository(repo, '5', NOW)
    const text = [
      '[watch]',
      'allow = "list"',
      '[schedule]',
      'wait_for_interactive = false',
      '[notify]',
      `webhook = "${HOOK}"`,
      '[github]',
      'account = "octo-cat"',
      ...repos.map((r) => `[repos."${r}"]`),
      '',
    ].join('\n')
    let reads = 0
    const r = await rig({
      store,
      github: {
        get: () => {
          reads++
          return hung.get('/')
        },
      },
      files: { [CONFIG]: text },
    })
    r.ports.deadlines = deadlines
    const result = await r.prowlet('init', '--no-service')
    return { ...result, reads: () => reads }
  }

  it('gives up on each read at the per-read limit and says once what it could not check', async () => {
    const { code, out, reads } = await many(8, passing(READ_LIMIT_MS))
    assert.equal(code, 0)
    assert.equal(reads(), 8)
    assert.match(
      out,
      /Could not check 8 recorded repository ids against GitHub \(acme\/r0, acme\/r1, acme\/r2, acme\/r3, acme\/r4, acme\/r5 and 2 more\); nothing was changed\./,
    )
  })

  it('stops reading at the overall limit', async () => {
    const { code, out, reads } = await many(8, passing(TOTAL_LIMIT_MS))
    assert.equal(code, 0)
    assert.ok(reads() <= 1, `${reads()} reads`)
    assert.match(out, /Could not check 8 recorded repository ids/)
  })

  it('says so for an unreadable id too, and keeps it', async () => {
    store.pinRepository(REPO, '5001', NOW)
    await damage(REPO)
    const r = await rig({
      store,
      github: hung,
      files: { [CONFIG]: CONFIG_TEXT },
    })
    r.ports.deadlines = passing(READ_LIMIT_MS)
    const { code, out } = await r.prowlet('init', '--no-service')
    assert.equal(code, 0)
    assert.match(
      out,
      /acme\/api: PRowlet cannot read the GitHub id it recorded for this repository, and GitHub could not be checked just now \(GitHub did not answer in time\)/,
    )
    assert.equal(store.getPin(REPO), null)
  })
})

describe('init with no recorded repository ids', () => {
  it('asks GitHub nothing about repositories', async () => {
    const gh = github(json(200, repoBody(9001)))
    const { code } = await run({ github: gh, flags: ['--yes'] })
    assert.equal(code, 0)
    assert.deepEqual(gh.paths(`/repos/`), [])
  })
})

describe('init and a cancelled question about a recorded id', () => {
  beforeEach(async () => {
    store.pinRepository(REPO, '5001', NOW)
    await damage(REPO)
  })

  it('stops init there, with 130 for Ctrl-C and 1 for Ctrl-D, and records nothing', async () => {
    for (const [interrupted, expected] of [
      [true, 130],
      [false, 1],
    ] as const) {
      const r = await rig({
        store,
        github: github(json(200, repoBody(9001))),
        interactive: true,
        files: { [CONFIG]: CONFIG_TEXT },
      })
      r.ports.setup.terminal.interrupted = () => interrupted
      const { code, out, err } = await r.prowlet('init', '--no-service')
      assert.equal(code, expected)
      assert.equal(err, 'prowlet: stopped at a question. Nothing was written.\n')
      assert.ok(!out.includes('What leaves this machine'), out)
      assert.equal(store.getPin(REPO), null)
    }
  })
})
