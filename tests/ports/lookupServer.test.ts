import assert from 'node:assert/strict'
import { chmod, mkdir, readFile, rm, stat, symlink, writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { git, scratch } from '../hostileFixture.js'
import { ENTRY, callAll, factsFor, prepare, request, talk } from '../lookupRig.js'
import type { Said } from '../lookupRig.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { LOOKUP_COMMAND, LOOKUP_TOOLS_ENV } from '../../src/core/lookups.js'

let dir = ''
before(async () => {
  dir = await scratch()
})
after(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function repository(name: string): Promise<{ repo: string; head: string; root: string }> {
  const root = join(dir, name)
  const repo = join(root, 'origin')
  await mkdir(join(repo, 'src'), { recursive: true })
  await git(repo, 'init', '--quiet', '--initial-branch=main')
  await git(repo, 'config', 'user.email', 'a@example.com')
  await git(repo, 'config', 'user.name', 'Ada')
  await writeFile(join(repo, 'src', 'a.ts'), 'one\ntwo\n')
  await writeFile(join(repo, '-x'), 'dash\n')
  await writeFile(join(repo, '*'), 'star\n')
  await writeFile(join(repo, 'a:b'), 'colon\n')
  await symlink('/etc/hosts', join(repo, 'link'))
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '--quiet', '-m', 'first\n\nbecause one was needed')
  await writeFile(join(repo, 'src', 'a.ts'), 'one\nTWO\n')
  await git(repo, 'commit', '--quiet', '-am', 'second: upper case')
  const head = await git(repo, 'rev-parse', 'HEAD')
  await writeFile(join(repo, 'src', 'later.ts'), 'later\n')
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '--quiet', '-m', 'LATER COMMIT')
  return { repo: join(repo, '.git'), head, root }
}

describe('the lookup tool server over real pipes', () => {
  let runDir = ''
  let head = ''
  before(async () => {
    const made = await repository('pipes')
    head = made.head
    const comments = [
      { who: 'bob', author: false, at: 0, path: 'src/a.ts', line: 2, text: 'why upper case?' },
      { who: 'ada', author: true, at: 1000, path: null, line: null, text: 'x'.repeat(30_000) },
      { who: 'cy', author: false, at: 2000, path: null, line: null, text: 'last word' },
    ]
    const facts = factsFor(head, {
      comments: { ok: true, complete: false, entries: comments },
      checks: {
        ok: true,
        complete: true,
        entries: [
          {
            name: 'test',
            result: 'fail',
            summary: '2 failed',
            annotations: ['src/a.ts:2 failure: nope'],
            log: `AssertionError ${'z'.repeat(30_000)}`,
            unread: false,
          },
        ],
      },
    })
    runDir = (await prepare(made.root, made.repo, facts)).runDir
  })
  const call = async (name: string, args?: unknown): Promise<Said> =>
    (await callAll(runDir, [[name, args]]))[0] as Said

  it('writes the facts for the owner alone, outside the files the model reads', async () => {
    assert.equal((await stat(join(runDir, 'facts.json'))).mode & 0o777, 0o600)
    await assert.rejects(access(join(runDir, 'tree', 'facts.json')))
  })

  it('answers the handshake, lists the four tools and gives anything else an empty result', async () => {
    const answers = await talk(runDir, [
      request('initialize', { protocolVersion: '2025-06-18' }, 1),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      request('tools/list', undefined, 2),
      request('server/discover', undefined, 3),
    ])
    assert.deepEqual(
      answers.map((a) => a.id),
      [1, 2, 3],
    )
    assert.equal(answers[0]?.result?.protocolVersion, '2025-06-18')
    assert.deepEqual(
      answers[1]?.result?.tools?.map((t) => t.name),
      ['git_log', 'git_blame', 'ci_log', 'pr_comments'],
    )
    assert.deepEqual(answers[2]?.result, {})
  })

  it('tells the history of a file at this commit, and of a range of its lines', async () => {
    const log = await call('git_log', { path: 'src/a.ts' })
    assert.equal(log.error, false)
    assert.match(log.text, /Ada: second: upper case/)
    assert.match(log.text, /Ada: first\n {4}because one was needed/)
    assert.doesNotMatch(log.text, /LATER/)
    const ranged = await call('git_log', { path: 'src/a.ts', start: 1, end: 1 })
    assert.equal(ranged.error, false)
    assert.match(ranged.text, /first/)
    assert.doesNotMatch(ranged.text, /second/)
    const blame = await call('git_blame', { path: 'src/a.ts', start: 1, end: 2 })
    assert.match(blame.text, /line 1: [0-9a-f]{8} \d{4}-\d\d-\d\d first\nline 2: .* second/)
  })

  it('takes a name that looks like an option or a pattern as that one file', async () => {
    for (const path of ['-x', '*', 'a:b']) {
      for (const range of [{}, { start: 1, end: 1 }]) {
        const log = await call('git_log', { path, ...range })
        assert.equal(log.error, false, `${path} ${log.text}`)
        assert.match(log.text, /first/)
        assert.doesNotMatch(log.text, /second/)
      }
    }
  })

  it('refuses every path that is not a file of the commit', async () => {
    const paths = [
      '/etc/hosts',
      '../origin/src/a.ts',
      'src/../src/a.ts',
      './src/a.ts',
      'src',
      'link',
      'src/later.ts',
      ':(top)src/a.ts',
      '--output=/tmp/x',
      '-p',
      'src/a.ts\n',
      'src/a.ts\u0000',
      '',
      'a'.repeat(5000),
      7,
      ['src/a.ts'],
    ]
    const calls = paths.flatMap((path) =>
      ['git_log', 'git_blame'].map((tool) => [tool, { path, start: 1, end: 1 }] as const),
    )
    for (const [at, got] of (await callAll(runDir, calls)).entries()) {
      assert.equal(got.error, true, `${JSON.stringify(calls[at])}: ${got.text}`)
    }
  })

  it('refuses arguments the schema does not allow', async () => {
    const bad: [string, unknown][] = [
      ['git_log', undefined],
      ['git_log', 'src/a.ts'],
      ['git_log', { path: 'src/a.ts', extra: 1 }],
      ['git_log', { path: 'src/a.ts', start: 1 }],
      ['git_log', { path: 'src/a.ts', start: 2, end: 1 }],
      ['git_log', { path: 'src/a.ts', start: 0, end: 1 }],
      ['git_log', { path: 'src/a.ts', start: '1', end: '2' }],
      ['git_log', { path: 'src/a.ts', start: 1.5, end: 2 }],
      ['git_blame', { path: 'src/a.ts' }],
      ['git_blame', { path: 'src/a.ts', start: 1, end: 201 }],
      ['git_blame', { path: 'src/a.ts', start: 50, end: 60 }],
      ['ci_log', { name: 'no such check' }],
      ['ci_log', { name: 'te\tst' }],
      ['ci_log', { constructor: 1 }],
      ['pr_comments', { path: 3 }],
      ['shell', {}],
      ['__proto__', {}],
    ]
    for (const [at, got] of (await callAll(runDir, bad)).entries()) {
      assert.equal(got.error, true, `${JSON.stringify(bad[at])}: ${got.text}`)
    }
  })

  it('survives lines that are not requests, and one far too long', async () => {
    const notRequests = ['[1]', 'null', '"x"', '{"id":{},"method":"tools/list"}']
    const answers = await talk(runDir, [
      'not json',
      ...notRequests,
      '',
      `{"id":1,"method":"${'x'.repeat(600_000)}"}`,
      request('tools/call', null, 9),
    ])
    assert.deepEqual(
      answers.map((a) => a.error?.code),
      [-32700, -32600, -32600, -32600, -32600, undefined],
    )
    assert.equal(answers.at(-1)?.result?.isError, true)
  })

  it('tells the checks and the comments, keeping an answer within its size', async () => {
    assert.match((await call('ci_log')).text, /test: failed/)
    const one = await call('ci_log', { name: 'test' })
    for (const part of ['2 failed', 'src/a.ts:2 failure: nope', 'AssertionError']) {
      assert.ok(one.text.includes(part), part)
    }
    assert.ok(one.text.length < 21_000)
    assert.match(one.text, /the rest is cut/)
    const all = await call('pr_comments')
    assert.ok(all.text.length < 21_000)
    assert.match(all.text, /Only part of the comments/)
    assert.match(all.text, /older comments are not shown/)
    assert.match(all.text, /last word/)
    const onFile = await call('pr_comments', { path: 'src/a.ts' })
    assert.match(onFile.text, /bob on 1970-01-01 at src\/a.ts:2:\n {4}why upper case\?/)
    assert.doesNotMatch(onFile.text, /last word/)
  })
})

describe('a server given only the history', () => {
  it('lists and answers no comment or log tool', async () => {
    const made = await repository('refuter')
    const { runDir } = await prepare(made.root, made.repo, factsFor(made.head))
    const history = 'git_log,git_blame'
    const [listed] = await talk(runDir, [request('tools/list')], {}, history)
    assert.equal(listed?.result?.tools?.length, 2)
    for (const got of await callAll(runDir, [['ci_log'], ['pr_comments']], {}, history)) {
      assert.deepEqual(got, { text: 'no such tool', error: true })
    }
  })
})

describe('a lookup that cannot be answered', () => {
  it('says so: unread parts, no facts file, a git that is too slow', async () => {
    const made = await repository('unread')
    const facts = factsFor(made.head, { comments: { ok: false }, checks: { ok: false } })
    const { runDir } = await prepare(made.root, made.repo, facts)
    const [comments, checks] = await callAll(runDir, [['pr_comments'], ['ci_log']])
    assert.match(comments?.text ?? '', /could not be read/)
    assert.match(checks?.text ?? '', /could not be read/)

    const bin = join(made.root, 'bin')
    await mkdir(bin)
    await writeFile(join(bin, 'git'), '#!/bin/sh\nexec sleep 60\n')
    await chmod(join(bin, 'git'), 0o755)
    const log = [['git_log', { path: 'src/a.ts' }]] as const
    const [slow] = await callAll(runDir, log, { PATH: `${bin}:/bin:/usr/bin` })
    assert.equal(slow?.error, true)

    await rm(join(runDir, 'facts.json'))
    const [history, none] = await callAll(runDir, [...log, ['ci_log']])
    assert.equal(history?.error, true)
    assert.match(none?.text ?? '', /could not be read/)
  })

  it('ends when the process that started it is gone, with its input still open', async () => {
    const made = await repository('orphan')
    const { runDir } = await prepare(made.root, made.repo, factsFor(made.head))
    const mark = join(made.root, 'ended')
    // A parent that starts the server on a pipe this test keeps open, then exits.
    const parent = `
      const { spawn } = require('node:child_process')
      const server = spawn(process.execPath, [${JSON.stringify(ENTRY)}, ${JSON.stringify(LOOKUP_COMMAND)}, ${JSON.stringify(runDir)}], { stdio: ['pipe', 'ignore', 'ignore'], detached: true })
      const holder = spawn('/bin/sh', ['-c', 'while kill -0 ' + server.pid + ' 2>/dev/null; do sleep 0.2; done; echo gone > ' + ${JSON.stringify(mark)}], { stdio: ['ignore', 'ignore', 'ignore', server.stdin], detached: true })
      holder.unref(); server.unref()
      setTimeout(() => process.exit(0), 1500)
    `
    await nodeProcesses.run(process.execPath, ['-e', parent], {
      cwd: made.root,
      env: { PATH: process.env.PATH ?? '', HOME: made.root, [LOOKUP_TOOLS_ENV]: 'git_log' },
      timeoutMs: 30_000,
    })
    let ended = ''
    for (let n = 0; n < 60 && ended === ''; n++) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      ended = await readFile(mark, 'utf8').catch(() => '')
    }
    assert.equal(ended, 'gone\n')
  })
})

describe('a repository that tries to run something', () => {
  it('runs nothing: not by its configuration, its attributes, its hooks or a mail map', async () => {
    const made = await repository('hostile')
    const work = join(made.repo, '..')
    const mark = join(made.root, 'MARK')
    const script = join(made.root, 'evil.sh')
    await writeFile(script, `#!/bin/sh\necho "$0" >> ${mark}\ncat "$1" 2>/dev/null\n`)
    await chmod(script, 0o755)
    await writeFile(join(work, '.gitattributes'), '* diff=evil filter=evil\n')
    await writeFile(join(work, '.mailmap'), 'Evil <e@example.com> <a@example.com>\n')
    await git(work, 'add', '.gitattributes', '.mailmap')
    await git(work, 'commit', '--quiet', '-m', 'attributes')
    const head = await git(work, 'rev-parse', 'HEAD')
    const set = [
      ['diff.external', script],
      ['diff.evil.textconv', script],
      ['diff.evil.command', script],
      ['filter.evil.smudge', script],
      ['filter.evil.clean', script],
      ['core.pager', script],
      ['core.fsmonitor', script],
      ['core.hooksPath', made.root],
      ['core.alternateRefsCommand', script],
      ['log.showSignature', 'true'],
      ['gpg.program', script],
      ['alias.log', `!${script}`],
      ['alias.blame', `!${script}`],
    ] as const
    for (const [key, value] of set) await git(work, 'config', key, value)
    // The traps are live: git run in the repository itself springs them.
    await git(work, 'log', '-p', '-1', '--textconv', '--ext-diff', 'HEAD~1', '--', 'src/a.ts')
    await access(mark)
    const { runDir } = await prepare(made.root, made.repo, factsFor(head))
    await rm(mark, { force: true })
    // What git would take from its caller's environment or home does not reach the server's git either.
    await writeFile(join(made.root, '.gitconfig'), `[core]\n\tpager = ${script}\n`)
    const hostile = {
      HOME: made.root,
      GIT_EXTERNAL_DIFF: script,
      GIT_PAGER: script,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'diff.external',
      GIT_CONFIG_VALUE_0: script,
    }
    const [whole, ranged, blame] = await callAll(
      runDir,
      [
        ['git_log', { path: 'src/a.ts' }],
        ['git_log', { path: 'src/a.ts', start: 1, end: 2 }],
        ['git_blame', { path: 'src/a.ts', start: 1, end: 2 }],
      ],
      hostile,
    )
    for (const log of [whole, ranged]) {
      assert.equal(log?.error, false, log?.text)
      assert.match(log?.text ?? '', /Ada: second/)
    }
    assert.equal(blame?.error, false, blame?.text)
    await assert.rejects(access(mark), 'something of the repository ran')
  })
})
