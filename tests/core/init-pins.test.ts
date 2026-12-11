// `prowlet init` and a repository id PRowlet recorded but can no longer read: it shows the repository, asks,
// and records GitHub's current id; a recorded id that reads fine is never touched, even when it differs.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { approvalBlock, approvalFactsNow } from '../../src/core/approvalGates.js'
import type { ApprovalFactsInput } from '../../src/core/approvalGates.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { clearState } from '../approvalFixtures.js'
import { FakeGithub, json } from '../fake-github.js'
import { HOOK, rig } from '../setup-rig.js'

const HEAD = 'a'.repeat(40)
const REPO = 'acme/api'
const NOW = 1_000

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

async function damage(repo: string): Promise<void> {
  const { DatabaseSync } = await loadSqlite()
  const raw = new DatabaseSync(path)
  raw.prepare('UPDATE repo_pins SET repository_id = ? WHERE repo = ?').run('garbled', repo)
  raw.close()
}

function github(id: number | 'missing' | 'down'): FakeGithub {
  const gh = new FakeGithub()
  gh.on(
    `/repos/${REPO}$`,
    id === 'missing'
      ? json(404, { message: 'Not Found' })
      : id === 'down'
        ? json(500, {})
        : json(200, { id, default_branch: 'main' }),
  )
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
    pull: { headSha: HEAD, labels: [], authorLogin: 'sam', repositoryId, closed: false },
    viewerLogin: 'octo-cat',
    reviewedHead: HEAD,
    reviewedBaseRef: 'main',
    intentRan: true,
    state: clearState(HEAD),
  }
  return approvalBlock(approvalFactsNow(input))
}

const INIT = ['init', '--repos', REPO, '--no-service']

async function run(
  over: { id: number | 'missing' | 'down'; answers?: string[]; interactive?: boolean },
  ...flags: string[]
) {
  const gh = github(over.id)
  const r = await rig({
    store,
    github: gh,
    interactive: over.interactive ?? false,
    answers: over.answers ?? [],
    env: { PROWLET_WEBHOOK: HOOK },
  })
  const result = await r.prowlet(...INIT, ...flags)
  return { ...result, asked: r.terminal.asked, gh }
}

describe('init and an unreadable recorded repository id', () => {
  beforeEach(async () => {
    store.pinRepository(REPO, '5001', NOW)
    await damage(REPO)
  })

  it('with --yes records the id GitHub gives, and approvals are blocked before and allowed after', async () => {
    assert.equal(gate('9001'), 'not_opted_in')
    const { code, out } = await run({ id: 9001 }, '--yes')
    assert.equal(code, 0)
    assert.match(out, /acme\/api: PRowlet cannot read the GitHub id it recorded/)
    assert.match(out, /Recorded id 9001 for acme\/api\./)
    assert.equal(store.getPin(REPO), '9001')
    assert.equal(gate('9001'), null)
    assert.equal(gate('5001'), 'not_opted_in')
  })

  it('at a terminal asks, and y records it', async () => {
    const { code, asked } = await run({ id: 9001, interactive: true, answers: ['y'] })
    assert.equal(code, 0)
    assert.deepEqual(asked, ['Record id 9001 for acme/api? [y/N] '])
    assert.equal(store.getPin(REPO), '9001')
  })

  it('at a terminal, n or Enter or no answer leaves the id as it was', async () => {
    for (const answer of ['n', '', 'maybe']) {
      const { code, out } = await run({ id: 9001, interactive: true, answers: [answer] })
      assert.equal(code, 0)
      assert.match(out, /Left acme\/api as it was\./)
      assert.equal(store.getPin(REPO), null, `answer ${JSON.stringify(answer)}`)
    }
    const closed = await run({ id: 9001, interactive: true, answers: [] })
    assert.equal(store.getPin(REPO), null)
    assert.match(closed.out, /Left acme\/api as it was\./)
  })

  it('without a terminal and without --yes says what it found and the command that fixes it, and changes nothing', async () => {
    const { code, out, asked } = await run({ id: 9001 })
    assert.equal(code, 0)
    assert.deepEqual(asked, [])
    assert.match(out, /GitHub gives it id 9001\./)
    assert.match(out, /To record id 9001, run `prowlet init --yes` or answer at a terminal\./)
    assert.equal(store.getPin(REPO), null)
    assert.equal(gate('9001'), 'not_opted_in')
  })

  it('changes nothing when GitHub cannot be read or does not show the repository', async () => {
    const down = await run({ id: 'down' }, '--yes')
    assert.equal(down.code, 0)
    assert.match(down.out, /GitHub could not be read just now\. Nothing was changed/)
    const gone = await run({ id: 'missing' }, '--yes')
    assert.equal(gone.code, 0)
    assert.match(gone.out, /GitHub does not show the repository now\. Nothing was changed/)
    assert.equal(store.getPin(REPO), null)
  })
})

describe('init and a recorded repository id that reads fine', () => {
  beforeEach(() => store.pinRepository(REPO, '5001', NOW))

  it('that differs from GitHub is said to be another repository and is never changed, even with --yes', async () => {
    const { code, out } = await run({ id: 9001 }, '--yes')
    assert.equal(code, 0)
    assert.match(out, /different repository id \(9001\) from the one PRowlet recorded \(5001\)/)
    assert.doesNotMatch(out, /Recorded id/)
    assert.doesNotMatch(out, /cannot read/)
    assert.equal(store.getPin(REPO), '5001')
    assert.equal(store.listPins()[0]?.pinnedAt, NOW)
    assert.equal(gate('9001'), 'not_opted_in')
  })

  it('that matches GitHub is not mentioned', async () => {
    const { out } = await run({ id: 5001 }, '--yes')
    assert.doesNotMatch(out, /acme\/api:/)
    assert.equal(store.getPin(REPO), '5001')
  })

  it('is left alone, silently, when GitHub cannot be read', async () => {
    const { code, out } = await run({ id: 'down' }, '--yes')
    assert.equal(code, 0)
    assert.doesNotMatch(out, /acme\/api:/)
    assert.equal(store.getPin(REPO), '5001')
  })
})

describe('init with no recorded repository ids', () => {
  it('asks GitHub nothing about repositories', async () => {
    const { code, gh } = await run({ id: 9001 }, '--yes')
    assert.equal(code, 0)
    assert.deepEqual(gh.paths(`/repos/`), [])
  })
})
