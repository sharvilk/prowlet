import assert from 'node:assert/strict'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import type { EarlierFinding } from '../../src/core/earlierFindings.js'
import { DEFAULT_TIMEOUTS } from '../../src/core/giveUp.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import type { Limits } from '../../src/core/limits.js'
import { DEFAULT_PANEL_OPTIONS } from '../../src/core/panel.js'
import type { PanelOptions } from '../../src/core/panel.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { nodeProgramFinder } from '../../src/ports/program.js'
import { settled } from '../../src/ports/cloneUse.js'
import { wouldApproveUnder } from '../../src/core/sinceLast.js'
import type { ApprovalOutlook } from '../../src/core/sinceLast.js'
import { gitReviewRunner } from '../../src/ports/reviewRunner.js'
import { nodeWorkspace } from '../../src/ports/workspace.js'
import type { ReviewJob } from '../../src/core/watch-types.js'
import { FakeGithub, json } from '../fake-github.js'
import { git, scratch } from '../hostileFixture.js'
import { pullJson } from '../fixtures/github.js'

let dir = ''
before(async () => {
  dir = await scratch()
})
after(async () => {
  await settled()
  await rm(dir, { recursive: true, force: true })
})

/**
 * A stand-in claude: every prompt is appended to `<record>.all`; each finder opens every file its prompt lists and
 * reports one finding on `finding` when the file at `<record>.finding` names a path (`path` is major, `path:minor` minor); the cross-examiner agrees,
 * the verifier confirms and the follow-up check says every earlier finding still holds.
 */
const STUB = (record: string): string => `#!${process.execPath}
const fs = require('node:fs')
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => (input += d)).on('end', () => {
  fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify(input) + '\\n')
  const lines = []
  const read = (path, i) => {
    lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'r' + i, name: 'Read', input: { file_path: process.cwd() + '/' + path } }] } })
    lines.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r' + i, is_error: false, content: 'x' }] } })
  }
  const listed = /The changed files[^\\n]*\\n(\`+)\\n([\\s\\S]*?)\\n\\1/.exec(input)
  const paths = listed === null ? [] : JSON.parse(listed[2])
  const shown = (label) => {
    const found = new RegExp(label + ' \\\\(untrusted data\\\\):\\\\n(\`+)\\\\n([\\\\s\\\\S]*?)\\\\n\\\\1').exec(input)
    return found === null ? [] : JSON.parse(found[2])
  }
  let answer = '{"findings":[]}'
  if (input.startsWith('Below are numbered findings that an earlier review')) {
    answer = JSON.stringify({ answers: shown('Earlier findings').map((f) => ({ id: f.id, answer: 'still', cited: 'x' })) })
    read('other.txt', 0)
  } else if (input.startsWith('Below are findings reported on one pull request')) {
    answer = JSON.stringify({ assessments: shown('Findings').map((f) => ({ id: f.id, stance: 'agree', severity: f.severity, reason: '' })) })
  } else if (input.startsWith('Below are numbered claims')) {
    answer = JSON.stringify({ verdicts: shown('Findings').map((f) => ({ id: f.id, verdict: 'confirmed', rests_on: 'code', reason: 'looked' })) })
    read('other.txt', 0)
  } else {
    // A finder that is told to read only what changed misbehaves as the test asks; a full review never does.
    const trouble = input.includes('only the files that changed since the last review') && fs.existsSync(${JSON.stringify(record + '.trouble')})
      ? fs.readFileSync(${JSON.stringify(record + '.trouble')}, 'utf8').trim() : ''
    if (trouble === 'hang') { setTimeout(() => process.exit(1), 20000); return }
    paths.forEach(read)
    if (trouble === 'bad') answer = 'this is not json'
    if (trouble === 'forbidden') {
      lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'ls' } }] } })
      lines.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b1', is_error: true, content: 'refused' }] } })
    }
    const flagged = fs.existsSync(${JSON.stringify(record + '.finding')}) && input.startsWith('You are reviewing one pull request for correctness')
      ? fs.readFileSync(${JSON.stringify(record + '.finding')}, 'utf8').trim() : ''
    const [path, severity = 'major'] = flagged.split(':')
    if (path !== '') answer = JSON.stringify({ findings: [{ id: 'f1', severity, category: 'correctness', path, title: 'A new problem', body: 'It breaks.' }] })
  }
  lines.push({ type: 'result', subtype: 'success', is_error: false, result: answer, total_cost_usd: 0.01 })
  process.stdout.write(lines.map((l) => JSON.stringify(l)).join('\\n'))
})
`

const github = (): FakeGithub => {
  const gh = new FakeGithub()
  gh.on('/repos/acme/api/pulls/7$', () => {
    const body = pullJson({ number: 7 }) as Record<string, unknown>
    body['body'] = 'Changes three files.'
    body['commits'] = 1
    return json(200, body)
  })
  gh.on('/repos/acme/api/pulls/7/commits', () => json(200, [{ commit: { message: 'change' } }]))
  return gh
}

/** An origin whose pull request has a head A (all three files changed), then pushes of the kinds the tests need. */
async function world(name: string, limits: Limits = NO_LIMITS) {
  const root = join(dir, name)
  const origin = join(root, 'origin')
  await mkdir(origin, { recursive: true })
  await git(origin, 'init', '--quiet', '--initial-branch=main')
  await git(origin, 'config', 'user.email', 'a@example.com')
  await git(origin, 'config', 'user.name', 'a')
  const put = async (files: Record<string, string | Buffer>) => {
    for (const [file, text] of Object.entries(files)) await writeFile(join(origin, file), text)
    await git(origin, 'add', '-A')
  }
  await put({ 'app.txt': 'one\n', 'other.txt': 'x\n', 'third.txt': 'y\n' })
  await git(origin, 'commit', '--quiet', '-m', 'base')
  const base = await git(origin, 'rev-parse', 'HEAD')
  await git(origin, 'checkout', '--quiet', '-b', 'pr')
  await put({ 'app.txt': 'one\nA\n', 'other.txt': 'x\nA\n', 'third.txt': 'y\nA\n' })
  await git(origin, 'commit', '--quiet', '-m', 'change')
  const headA = await git(origin, 'rev-parse', 'HEAD')
  const push = async (files: Record<string, string | Buffer> | null): Promise<string> => {
    await git(origin, 'checkout', '--quiet', 'pr')
    if (files === null) await git(origin, 'commit', '--quiet', '--allow-empty', '-m', 'empty')
    else {
      await put(files)
      await git(origin, 'commit', '--quiet', '-m', 'more')
    }
    const head = await git(origin, 'rev-parse', 'HEAD')
    await git(origin, 'update-ref', 'refs/pull/7/head', head)
    await git(origin, 'checkout', '--quiet', 'main')
    return head
  }
  await git(origin, 'update-ref', 'refs/pull/7/head', headA)
  await git(origin, 'checkout', '--quiet', 'main')
  const record = join(root, 'prompts.txt')
  const claude = join(root, 'claude')
  await writeFile(claude, STUB(record))
  await chmod(claude, 0o755)
  const env = { HOME: root, PATH: process.env.PATH }
  const diffArgs: string[][] = []
  const runner = gitReviewRunner({
    processes: {
      run: (file, args, startOptions) => {
        if (
          args.includes('diff') &&
          args.includes('--no-textconv') &&
          !args.includes('--name-only')
        ) {
          diffArgs.push([...args])
        }
        return nodeProcesses.run(file, args, startOptions)
      },
    },
    workspace: nodeWorkspace(nodeProcesses, env, root),
    programs: {
      find: (program, pathValue, excludeRoot) =>
        program === 'gh'
          ? Promise.resolve('/opt/fake/gh')
          : nodeProgramFinder.find(program, pathValue, excludeRoot),
    },
    env,
    clonesDir: join(root, 'clones'),
    maxClonesBytes: 1024 ** 3,
    limits,
    timeouts: DEFAULT_TIMEOUTS,
    claudeFile: claude,
    remoteUrl: () => `file://${origin}`,
    github,
    account: () => 'octo-owner',
    rng: { next: () => 0 },
  })
  const job = (headSha: string): ReviewJob => ({
    jobId: 1,
    repo: { owner: 'Acme', name: 'API' },
    number: 7,
    headSha,
    baseSha: base,
    baseRef: 'main',
    title: 'Change three files',
    author: 'sam',
    via: 'user',
    asked: 0,
    defaultBranch: 'main',
  })
  const prompts = async (): Promise<string[]> =>
    (await readFile(record, 'utf8').catch(() => ''))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as string)
  const flag = (path: string) => writeFile(`${record}.finding`, path)
  const trouble = (kind: 'bad' | 'forbidden' | 'hang') => writeFile(`${record}.trouble`, kind)
  /** The arguments of every `git diff` the runner made, in order (the file list excluded). */
  const diffs = (): string[][] => diffArgs
  return { origin, base, headA, push, runner, job, prompts, flag, trouble, root, diffs }
}

const earlier: EarlierFinding = {
  id: 'E1',
  key: 'other.txt|correctness|an earlier problem',
  severity: 'major',
  category: 'correctness',
  path: 'other.txt',
  title: 'An earlier problem',
  body: 'It breaks.',
  lens: 'correctness',
  claim: false,
  verified: true,
  kind: 'blocking',
  deletedBefore: false,
}

const options = (over: Partial<PanelOptions> = {}): PanelOptions => ({
  ...DEFAULT_PANEL_OPTIONS,
  trace: false,
  lensesDisagree: 'hold',
  ...over,
})
const since = (w: { headA: string; base: string }) => ({
  headSha: w.headA,
  baseSha: w.base,
  files: ['other.txt'],
})
const shortIds = /^index [0-9a-f]{7}\.\.[0-9a-f]{7} /m
const longIds = /^index [0-9a-f]{40}\.\.[0-9a-f]{40}/m
const finderPrompts = (all: string[]): string[] =>
  all.filter((prompt) => !prompt.startsWith('Below are'))

describe('the review runner in "reuse" mode', () => {
  it('reads only the files whose patch changed and the file the earlier finding is about, and marks the review delta', async () => {
    const w = await world('delta')
    await w.flag('app.txt')
    const headB = await w.push({ 'app.txt': 'one\nA\nB\n' })
    const result = await w.runner(w.job(headB), options({ earlier: [earlier], since: since(w) }))
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(result.panel.scope, 'delta')
    assert.equal(result.panel.gate, 'REVISE')
    const finders = finderPrompts(await w.prompts())
    assert.equal(finders.length, 3, 'correctness, intent and security')
    for (const prompt of finders) {
      assert.ok(prompt.includes('diff --git a/app.txt'))
      assert.ok(prompt.includes('diff --git a/other.txt'))
      // the intent lens reads the whole pull request, since the description covers all of it
      const intent = prompt.includes('You are checking one pull request for intent')
      assert.equal(prompt.includes('only the files that changed since the last review'), !intent)
      assert.equal(prompt.includes('diff --git a/third.txt'), intent)
    }
    assert.equal(
      result.panel.coverage.required.length,
      3,
      'the gate still sees the whole pull request',
    )
    await settled()
    assert.equal(
      await git(join(w.root, 'clones', 'acme', 'api.git'), 'for-each-ref', 'refs/prowlet/hold'),
      '',
      'the earlier head and base are let go with the review',
    )
  })

  it('runs no pass and carries the earlier finding when the patches and the base are the same (an empty push)', async () => {
    const w = await world('same')
    const headB = await w.push(null)
    const result = await w.runner(w.job(headB), options({ earlier: [earlier], since: since(w) }))
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(result.panel.scope, 'unchanged')
    assert.equal(result.panel.gate, 'REVISE')
    assert.equal(result.panel.blocking.length, 1)
    assert.equal(result.panel.costUsd, 0)
    assert.deepEqual(await w.prompts(), [], 'claude was not run')
  })

  it('follows a delta that holds nothing with a full review in the same job, and adds up what both cost', async () => {
    const w = await world('clears')
    const headB = await w.push({ 'app.txt': 'one\nA\nB\n' })
    const result = await w.runner(w.job(headB), options({ since: since(w) }))
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(
      result.panel.scope,
      undefined,
      'the review that stands read the whole pull request',
    )
    assert.equal(result.panel.gate, 'PASS')
    const finders = finderPrompts(await w.prompts())
    assert.equal(finders.length, 6, 'a delta review, then a full one')
    assert.ok(finders[0]?.includes('only the files that changed since the last review'))
    assert.ok(!(finders[3] ?? '').includes('only the files that changed'))
    assert.ok((finders[3] ?? '').includes('diff --git a/third.txt'))
    assert.equal(result.panel.passes, 6)
    assert.ok(Math.abs(result.panel.costUsd - 0.06) < 1e-9)
    assert.equal(result.passUsage?.length, 6)
  })

  it('follows an unchanged review that holds nothing with a full review too', async () => {
    const w = await world('same-clear')
    const headB = await w.push(null)
    const result = await w.runner(w.job(headB), options({ since: since(w) }))
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(result.panel.scope, undefined)
    assert.equal(finderPrompts(await w.prompts()).length, 3)
  })

  it('reviews in full when the earlier head cannot be had from the remote', async () => {
    const w = await world('gone')
    const headB = await w.push({ 'app.txt': 'one\nA\nB\n' })
    const result = await w.runner(
      w.job(headB),
      options({ earlier: [earlier], since: { ...since(w), headSha: 'e'.repeat(40) } }),
    )
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(result.panel.scope, undefined)
    const finders = finderPrompts(await w.prompts())
    assert.ok(finders.every((prompt) => !prompt.includes('only the files that changed')))
    assert.ok(finders.every((prompt) => prompt.includes('diff --git a/third.txt')))
  })

  it('reviews in full when the earlier record names a commit that is not an id', async () => {
    const w = await world('badid')
    const headB = await w.push({ 'app.txt': 'one\nA\nB\n' })
    const result = await w.runner(
      w.job(headB),
      options({ earlier: [earlier], since: { ...since(w), baseSha: 'main' } }),
    )
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(result.panel.scope, undefined)
  })

  it('reviews in full when every changed file is in the delta', async () => {
    const w = await world('everything')
    const headB = await w.push({ 'app.txt': '1\n', 'other.txt': '2\n', 'third.txt': '3\n' })
    const result = await w.runner(w.job(headB), options({ earlier: [earlier], since: since(w) }))
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(result.panel.scope, undefined)
  })

  it('follows a delta that fails with a full review in the same job', async () => {
    const w = await world('fails')
    await w.trouble('bad')
    const headB = await w.push({ 'app.txt': 'one\nA\nB\n' })
    const result = await w.runner(w.job(headB), options({ since: since(w) }))
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(result.panel.scope, undefined)
    assert.equal(result.panel.gate, 'PASS')
    const finders = finderPrompts(await w.prompts())
    assert.equal(finders.length, 4, 'the delta correctness pass that failed, then a full review')
    assert.ok(finders[0]?.includes('only the files that changed'))
    assert.ok(finders.slice(1).every((prompt) => !prompt.includes('only the files that changed')))
    assert.ok(finders[1]?.includes('diff --git a/third.txt'))
  })

  it('lets a delta that stops on a refused forbidden tool call stand, with no full review', async () => {
    const w = await world('stops')
    await w.trouble('forbidden')
    const headB = await w.push({ 'app.txt': 'one\nA\nB\n' })
    const result = await w.runner(w.job(headB), options({ since: since(w) }))
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(result.panel.scope, 'delta')
    assert.equal(result.panel.gate, 'STOP')
    assert.ok(result.panel.forbiddenRefused > 0)
    const finders = finderPrompts(await w.prompts())
    assert.equal(finders.length, 3, 'only the delta review ran')
    assert.ok(finders[0]?.includes('only the files that changed'))
  })

  describe('a delta that holds only a minor finding', () => {
    const outlook = (over: Partial<ApprovalOutlook> = {}) =>
      wouldApproveUnder({
        approve: true,
        publish: 'post',
        ownerSwitch: true,
        foldDuplicates: true,
        approvalMode: 'balanced',
        ...over,
      })
    const run = async (name: string, over: Partial<ApprovalOutlook>) => {
      const w = await world(name)
      await w.flag('app.txt:minor')
      const headB = await w.push({ 'app.txt': 'one\nA\nB\n' })
      const result = await w.runner(
        w.job(headB),
        options({ since: since(w), wouldApprove: outlook(over) }),
      )
      assert.ok(result.ok, JSON.stringify(result))
      return { result, finders: finderPrompts(await w.prompts()) }
    }

    it('is followed by a full review when approval is on and the mode accepts the minor', async () => {
      const { result, finders } = await run('minor-on', {})
      assert.equal(result.panel.scope, undefined, 'only a full review may approve')
      assert.equal(finders.length, 6, 'a delta review, then a full one')
      assert.equal(result.afterReduced, true)
    })

    it('stands as a Comment when approval is off for the repository', async () => {
      const { result, finders } = await run('minor-off', { approve: false })
      assert.equal(result.panel.scope, 'delta')
      assert.equal(result.panel.gate, 'REVISE')
      assert.equal(finders.length, 3)
      assert.equal(result.afterReduced, undefined)
    })

    it('stands as a Comment under the strict mode', async () => {
      const { result, finders } = await run('minor-strict', { approvalMode: 'strict' })
      assert.equal(result.panel.scope, 'delta')
      assert.equal(finders.length, 3)
    })
  })

  it('does not follow a delta the owner stopped with a full review', async () => {
    const w = await world('stopped')
    await w.trouble('hang')
    const headB = await w.push({ 'app.txt': 'one\nA\nB\n' })
    const controller = new AbortController()
    const running = w.runner(w.job(headB), options({ since: since(w) }), controller.signal)
    for (let waited = 0; (await w.prompts()).length === 0 && waited < 100; waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.equal((await w.prompts()).length, 1, 'the delta pass is running')
    controller.abort()
    const result = await running
    assert.ok(!result.ok)
    assert.equal(result.failure.kind, 'aborted')
    assert.equal((await w.prompts()).length, 1, 'no full review was started')
  })

  it('counts a binary file that was swapped by a push as a change, and reads it', async () => {
    const w = await world('binary')
    const first = await w.push({ 'img.bin': Buffer.from([0, 1, 2, 3, 0, 9]) })
    const headB = await w.push({ 'img.bin': Buffer.from([0, 1, 2, 3, 0, 7, 7]) })
    await w.flag('other.txt')
    const result = await w.runner(
      w.job(headB),
      options({ earlier: [earlier], since: { ...since(w), headSha: first } }),
    )
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(result.panel.scope, 'delta', 'a push that only swaps a binary is not "unchanged"')
    const finders = finderPrompts(await w.prompts())
    assert.ok(finders.length >= 1)
    assert.ok(finders[0]?.includes('diff --git a/img.bin'))
    assert.ok(!finders[0]?.includes('diff --git a/third.txt'))
  })

  it('makes both compared diffs with full-length blob ids: an unchanged binary stays unchanged', async () => {
    const w = await world('fullIndexSince')
    const first = await w.push({ 'img.bin': Buffer.from([0, 1, 2, 3, 0, 9]) })
    const headB = await w.push(null)
    const result = await w.runner(
      w.job(headB),
      options({ earlier: [earlier], since: { ...since(w), headSha: first } }),
    )
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(result.panel.scope, 'unchanged')
  })

  it('compares full-index diffs of both heads, but the model reads git default ids in every mode', async () => {
    const withSince = await world('indexSince')
    await withSince.flag('app.txt')
    const headB = await withSince.push({ 'app.txt': 'one\nA\nB\n' })
    const delta = await withSince.runner(
      withSince.job(headB),
      options({ earlier: [earlier], since: since(withSince) }),
    )
    assert.ok(delta.ok, JSON.stringify(delta))
    assert.equal(delta.panel.scope, 'delta')
    const shown = await withSince.prompts()
    assert.ok(finderPrompts(shown).some((prompt) => shortIds.test(prompt)))
    for (const prompt of shown) assert.doesNotMatch(prompt, longIds)
    const made = withSince.diffs()
    assert.equal(
      made.filter((args) => !args.includes('--full-index')).length,
      1,
      'one default diff',
    )
    assert.equal(made.filter((args) => args.includes('--full-index')).length, 2, 'the two compared')
    assert.ok(
      made[0] !== undefined && !made[0].includes('--full-index'),
      'the review diff comes first',
    )

    const without = await world('indexFull')
    const headC = await without.push({ 'app.txt': 'one\nA\nB\n' })
    const full = await without.runner(without.job(headC), options({ earlier: [earlier] }))
    assert.ok(full.ok, JSON.stringify(full))
    const prompts = finderPrompts(await without.prompts())
    assert.ok(prompts.length > 0)
    for (const prompt of prompts) {
      assert.match(prompt, shortIds)
      assert.doesNotMatch(prompt, longIds)
    }
    assert.equal(without.diffs().length, 1)
    assert.ok(without.diffs().every((args) => !args.includes('--full-index')))
  })

  it('reviews a follow-up whose default diff just fits max_diff_chars, though full ids would not', async () => {
    const limits: Limits = { ...NO_LIMITS }
    const w = await world('limitFits', limits)
    const head = await w.push({ 'app.txt': 'one\nA\nB\n' })
    const plain = (await git(w.origin, 'diff', `${w.base}...${head}`)).length + 1
    const wide = (await git(w.origin, 'diff', '--full-index', `${w.base}...${head}`)).length + 1
    assert.ok(wide > plain, 'full ids make the diff longer')
    limits.maxDiffChars = plain
    const result = await w.runner(w.job(head), options({ earlier: [earlier], since: since(w) }))
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(
      result.panel.scope,
      undefined,
      'the compared diffs are over the limit, so the review is full',
    )
  })

  it('without `since` (mode "full") reads the whole pull request and is told nothing of a follow-up', async () => {
    const w = await world('full')
    const headB = await w.push({ 'app.txt': 'one\nA\nB\n' })
    const result = await w.runner(w.job(headB), options({ earlier: [earlier] }))
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(result.panel.scope, undefined)
    for (const prompt of finderPrompts(await w.prompts())) {
      assert.ok(!prompt.includes('follow-up review'))
      assert.ok(prompt.includes('diff --git a/third.txt'))
    }
  })
})
