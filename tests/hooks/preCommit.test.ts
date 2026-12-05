// The pre-commit hook (.githooks/pre-commit), run by a real `git commit` in a scratch repository. The
// tools it calls (pnpm, python3) are replaced by recording stand-ins on PATH, so this proves which
// checks the hook picks for which staged files, that a failing check stops the commit, that the hook
// refuses a commit whose files differ from the disk it would check, and that no git variable reaches a
// check; whether prettier, eslint and tsc pass is what every commit made through the real hook, and
// CI, exercise.

import assert from 'node:assert/strict'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { nodeProcesses } from '../../src/ports/process.js'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const HOOK = join(ROOT, '.githooks', 'pre-commit')

// Logs "<tool> [arg] [arg] ... index=<GIT_INDEX_FILE> dir=<GIT_DIR>" and fails when the tool word
// (prettier, eslint, typecheck, or the python script's name) is the one in $FAIL.
const STAND_IN = `#!/bin/sh
tool="$1"
[ "$tool" = exec ] && tool="$2"
tool="\${tool##*/}"
printf '%s' "$(basename "$0")" >> "$LOG"
for arg in "$@"; do printf ' [%s]' "\${arg##*/}" >> "$LOG"; done
printf ' index=%s dir=%s\\n' "\${GIT_INDEX_FILE:-unset}" "\${GIT_DIR:-unset}" >> "$LOG"
[ -n "$FAIL" ] && [ "$FAIL" = "$tool" ] && exit 1
exit 0
`

describe('the pre-commit hook', () => {
  let scratch: string
  let repo: string
  let log: string
  let failing = ''

  const run = (file: string, args: string[], cwd = repo) =>
    nodeProcesses.run(file, args, {
      cwd,
      env: {
        PATH: `${join(scratch, 'bin')}:${process.env.PATH ?? ''}`,
        HOME: scratch,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        LOG: log,
        FAIL: failing,
      },
      timeoutMs: 30_000,
    })
  const git = (...args: string[]) =>
    run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args])
  const write = (path: string, text = 'x\n') => {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), text)
  }
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [])
  const hasCommit = async () => (await git('rev-parse', '--verify', 'HEAD')).exit.code === 0
  /** Commits files with the hook off, as the starting point of a case. */
  const baseline = async (...files: string[]) => {
    for (const file of files) write(file)
    await git('add', '--', ...files)
    await git('-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'base')
    rmSync(log, { force: true })
  }
  /** Stages the files and commits; returns what ran, one line per tool call, and whether it committed. */
  const commit = async (...files: string[]) => {
    for (const file of files) write(file)
    await git('add', '--', ...files)
    const done = await git('commit', '-m', 'x')
    return { done, ran: calls(), committed: await hasCommit() }
  }
  const tools = (ran: string[]) => ran.map((line) => line.split(' ')[0])

  beforeEach(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'prowlet-hook-test-'))
    repo = join(scratch, 'repo')
    log = join(scratch, 'calls.log')
    failing = ''
    mkdirSync(join(scratch, 'bin'))
    for (const name of ['pnpm', 'python3']) {
      writeFileSync(join(scratch, 'bin', name), STAND_IN)
      chmodSync(join(scratch, 'bin', name), 0o755)
    }
    mkdirSync(repo)
    await git('init', '-q')
    mkdirSync(join(repo, '.githooks'))
    cpSync(HOOK, join(repo, '.githooks', 'pre-commit'))
    await git('config', 'core.hooksPath', '.githooks')
    mkdirSync(join(repo, 'node_modules'))
    // The doc checkers exist only in the repository that has scripts/checks/; ignored here so a staged-code
    // commit does not see them as untracked files.
    write('scripts/checks/links.py')
    write('scripts/checks/decisions.py')
    writeFileSync(join(repo, '.git', 'info', 'exclude'), 'scripts/checks/\n')
  })
  afterEach(() => rmSync(scratch, { recursive: true, force: true }))

  it('runs the doc checks, prettier, eslint and typecheck for a staged .ts file', async () => {
    const { done, ran, committed } = await commit('src/a b.ts')
    assert.equal(done.exit.code, 0, done.stderr)
    assert.ok(committed)
    assert.deepEqual(ran, [
      'python3 [links.py] index=unset dir=unset',
      'python3 [decisions.py] index=unset dir=unset',
      'pnpm [exec] [prettier] [--check] [--ignore-unknown] [a b.ts] index=unset dir=unset',
      'pnpm [exec] [eslint] [--max-warnings] [0] [--no-warn-ignored] [a b.ts] index=unset dir=unset',
      'pnpm [typecheck] index=unset dir=unset',
    ])
  })

  it('runs no doc check, and still the other checks, in a repository without scripts/checks/', async () => {
    rmSync(join(repo, 'scripts', 'checks'), { recursive: true })
    const { done, ran, committed } = await commit('src/a.ts')
    assert.equal(done.exit.code, 0, done.stderr)
    assert.ok(committed)
    assert.deepEqual(tools(ran), ['pnpm', 'pnpm', 'pnpm'])
    rmSync(log, { force: true })
    const docs = await commit('docs/notes/NOTES.md')
    assert.equal(docs.done.exit.code, 0, docs.done.stderr)
    assert.deepEqual(docs.ran, [], 'a docs-only commit runs nothing at all')
  })

  it('control: git does export its variables to a hook, so the unset above proves something', async () => {
    mkdirSync(join(repo, 'probe'))
    const probe = join(repo, 'probe', 'pre-commit')
    writeFileSync(probe, '#!/bin/sh\nprintf "%s" "${GIT_INDEX_FILE:-unset}" > "$LOG"\n')
    chmodSync(probe, 0o755)
    await git('config', 'core.hooksPath', 'probe')
    write('a.txt')
    await git('add', 'a.txt')
    await git('commit', '-m', 'x')
    assert.notEqual(readFileSync(log, 'utf8'), 'unset')
  })

  it('checks only formatting for a non-code formatted file', async () => {
    const { ran } = await commit('.github/workflows/ci.yml')
    assert.deepEqual(tools(ran), ['python3', 'python3', 'pnpm'])
    assert.ok(ran[2]?.includes('[prettier]'))
  })

  it('runs the typecheck for a tsconfig or package.json change, with no eslint', async () => {
    for (const file of ['tsconfig.json', 'package.json']) {
      rmSync(log, { force: true })
      const { ran } = await commit(file)
      assert.equal(ran.filter((l) => l.includes('[typecheck]')).length, 1, file)
      assert.equal(
        ran.some((l) => l.includes('[eslint]')),
        false,
        file,
      )
    }
  })

  it('needs no node_modules, and runs no tool but the doc checks, for a commit with no formatted or code file', async () => {
    rmSync(join(repo, 'node_modules'), { recursive: true })
    const docs = await commit(
      'docs/notes/NOTES.md',
      'docs/notes/a.json',
      'README.md',
      'LICENSE',
      'NOTICE',
      'scripts/x.py',
      'scripts/x.sh',
    )
    assert.equal(docs.done.exit.code, 0, docs.done.stderr)
    assert.deepEqual(tools(docs.ran), ['python3', 'python3'])
  })

  it('refuses a code commit without node_modules and says to install, installing nothing', async () => {
    rmSync(join(repo, 'node_modules'), { recursive: true })
    for (const file of ['src/a.ts', 'pnpm-lock.yaml', 'a.json']) {
      rmSync(log, { force: true })
      const { done, ran, committed } = await commit(file)
      assert.equal(done.exit.code, 1, file)
      assert.match(done.stderr, /node_modules is missing.*pnpm install/, file)
      assert.equal(committed, false, file)
      assert.equal(
        ran.some((l) => l.startsWith('pnpm')),
        false,
        file,
      )
      await git('reset', '-q')
      rmSync(join(repo, file))
    }
  })

  it('stops the commit at the tool that fails, and each failure is reached', async () => {
    for (const fail of ['prettier', 'eslint', 'typecheck']) {
      failing = fail
      rmSync(log, { force: true })
      const { done, ran, committed } = await commit('src/a.ts')
      assert.equal(done.exit.code, 1, fail)
      assert.equal(committed, false, fail)
      assert.ok(ran.at(-1)?.includes(`[${fail}]`), `${fail} is the last call: ${ran.at(-1)}`)
      await git('reset', '-q')
    }
  })

  it('stops the commit when a doc check fails', async () => {
    failing = 'decisions.py'
    const { done, committed } = await commit('docs/notes/NOTES.md')
    assert.equal(done.exit.code, 1)
    assert.equal(committed, false)
  })

  it('refuses a commit whose new import was never added, naming the cause', async () => {
    write('src/new.ts')
    const { done, ran, committed } = await commit('src/use.ts')
    assert.equal(done.exit.code, 1)
    assert.match(done.stderr, /unstaged or untracked/)
    assert.equal(committed, false)
    assert.equal(
      ran.some((l) => l.startsWith('pnpm')),
      false,
    )
  })

  it('refuses a staged file that was changed again on disk', async () => {
    write('src/a.ts', 'const n: number = "x"\n')
    await git('add', 'src/a.ts')
    write('src/a.ts', 'const n = 1\n')
    const done = await git('commit', '-m', 'x')
    assert.equal(done.exit.code, 1)
    assert.match(done.stderr, /staged file also has unstaged changes/)
    assert.equal(await hasCommit(), false)
    write('a.json', '{}\n')
    await git('add', 'a.json')
    write('a.json', '{"a":1}\n')
    assert.equal((await git('commit', '-m', 'x')).exit.code, 1, 'a formatted non-code file too')
  })

  it('refuses unstaged changes to other code while code is staged, and allows them for a docs commit', async () => {
    await baseline('src/a.ts', 'src/b.ts')
    write('src/b.ts', 'changed\n')
    const refused = await commit('src/c.ts')
    assert.equal(refused.done.exit.code, 1)
    assert.match(refused.done.stderr, /unstaged or untracked/)
    await git('reset', '-q')
    rmSync(join(repo, 'src', 'c.ts'))
    const docs = await commit('docs/notes/NOTES.md')
    assert.equal(docs.done.exit.code, 0, docs.done.stderr)
  })

  it('typechecks a commit that only deletes a module, because it may still be imported', async () => {
    await baseline('src/a.ts', 'src/b.ts')
    await git('rm', '-q', 'src/b.ts')
    const done = await git('commit', '-m', 'x')
    assert.equal(done.exit.code, 0, done.stderr)
    const ran = calls()
    assert.equal(ran.filter((l) => l.includes('[typecheck]')).length, 1)
    assert.equal(
      ran.some((l) => l.includes('[prettier]') || l.includes('[eslint]')),
      false,
      'nothing left to format or lint',
    )
    failing = 'typecheck'
    await baseline('src/c.ts')
    await git('rm', '-q', 'src/c.ts')
    assert.equal((await git('commit', '-m', 'y')).exit.code, 1, 'a failing typecheck stops it')
  })

  it('reads the staged lists from the temporary index of `git commit -a`', async () => {
    await baseline('src/a.ts')
    write('src/a.ts', 'changed\n')
    const done = await git('commit', '-a', '-m', 'x')
    assert.equal(done.exit.code, 0, done.stderr)
    const ran = calls()
    for (const tool of ['prettier', 'eslint', 'typecheck']) {
      assert.ok(
        ran.some((l) => l.includes(`[${tool}]`)),
        tool,
      )
    }
  })
  it('runs the full lint and format check, not the staged-file ones, when a lint or format setting changes', async () => {
    await baseline('src/a.ts', 'src/other.ts')
    for (const file of [
      'eslint.config.js',
      '.prettierrc.json',
      '.prettierignore',
      'pnpm-lock.yaml',
    ]) {
      rmSync(log, { force: true })
      const { done, ran } = await commit(file)
      assert.equal(done.exit.code, 0, `${file}: ${done.stderr}`)
      assert.ok(
        ran.some((l) => l.startsWith('pnpm [lint]')),
        `${file} runs pnpm lint`,
      )
      assert.ok(
        ran.some((l) => l.startsWith('pnpm [format:check]')),
        `${file} runs format:check`,
      )
      assert.equal(
        ran.some((l) => l.includes('[prettier]') || l.includes('[eslint]')),
        false,
        `${file}: no staged-file checks`,
      )
    }
  })

  it('refuses a setting change when the full lint or format check fails on another file', async () => {
    await baseline('src/a.ts')
    for (const fail of ['lint', 'format:check']) {
      failing = fail
      rmSync(log, { force: true })
      const { done, committed } = await commit('eslint.config.js')
      assert.equal(done.exit.code, 1, fail)
      assert.equal(committed, true, 'only the baseline commit exists')
      assert.equal((await git('rev-list', '--count', 'HEAD')).stdout.trim(), '1', fail)
      await git('reset', '-q')
    }
  })

  it('keeps an ordinary code commit to the staged files', async () => {
    await baseline('src/a.ts')
    const { ran } = await commit('src/b.ts')
    assert.equal(
      ran.some((l) => l.startsWith('pnpm [lint]') || l.startsWith('pnpm [format:check]')),
      false,
    )
    assert.ok(ran.some((l) => l.includes('[prettier]') && l.includes('[b.ts]')))
  })

  it('does not let unstaged or untracked markdown under the code folders block a code commit', async () => {
    await baseline('src/a.ts', 'scripts/README.md')
    write('scripts/README.md', 'edited\n')
    write('src/README.md', 'new\n')
    const { done, committed } = await commit('src/b.ts')
    assert.equal(done.exit.code, 0, done.stderr)
    assert.equal((await git('rev-list', '--count', 'HEAD')).stdout.trim(), '2')
    assert.ok(committed)
  })

  it('passes every staged file type but the never-formatted ones to prettier, so a new type is not skipped', async () => {
    const { done, ran } = await commit('src/a.mts', 'src/b.tsx', 'styles/c.scss')
    assert.equal(done.exit.code, 0, done.stderr)
    const prettier = ran.find((l) => l.includes('[prettier]')) ?? ''
    for (const name of ['a.mts', 'b.tsx', 'c.scss']) assert.ok(prettier.includes(`[${name}]`), name)
    const eslint = ran.find((l) => l.includes('[eslint]')) ?? ''
    for (const name of ['a.mts', 'b.tsx']) assert.ok(eslint.includes(`[${name}]`), name)
    assert.equal(eslint.includes('c.scss'), false)
  })

  it('needs node_modules for a new file type, which prettier may check', async () => {
    rmSync(join(repo, 'node_modules'), { recursive: true })
    const { done, committed } = await commit('styles/c.scss')
    assert.equal(done.exit.code, 1)
    assert.equal(committed, false)
  })
  it('matches source files in any folder even when the root has files of the same type', async () => {
    await baseline('app.js', 'main.ts')
    const { done, ran } = await commit('src/deep/x.js', 'src/deep/y.ts')
    assert.equal(done.exit.code, 0, done.stderr)
    const eslint = ran.find((l) => l.includes('[eslint]')) ?? ''
    assert.ok(eslint.includes('[x.js]') && eslint.includes('[y.ts]'), eslint)
  })
})
