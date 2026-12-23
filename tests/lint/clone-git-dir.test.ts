// Every git call on one of PRowlet's clones names the clone's git directory with `--git-dir`. `git -C <clone>` on a
// clone folder that exists but is not a repository lets git walk up the folders above it, find some other
// repository and run there. This gate keeps the way in closed in the source: no `-C` anywhere in code, and git is started only in
// the two files that build its arguments with the clone named (a third one fails by being new). The calls
// themselves are checked at run time in tests/ports/cloneGitDir.test.ts. It reads code, not comments, so a
// sentence that explains why is fine; it sees names, not values, so a `-C` built from pieces is out of its scope.
//
// What it does not see, plainly:
//   - A git start through a variable (`.run(GIT, ...)` or a path held in a variable) is not seen; only a literal
//     'git' as the first argument of `spawn` (any `spawn...` name, so `spawnSync` too), `execFile`,
//     `execFileSync` or `run` is. The whole comment-stripped file is tested at once, so a call that prettier
//     wrapped (`run(` ending a line, `'git',` on the next) is seen.
//   - `DASH_C` sees a `-C` that is a quoted string of its own, not one inside a shell string such as
//     execSync(`git -C ${dir} status`), and a shell string that starts git (`exec('git status')`) is not seen
//     as a start either.
//   - `git(null, args, { cwd })` walking up is closed in `createRepoAccess`'s `git()` (it rejects a `cwd` on any
//     command but clone, tested in tests/ports/cloneGitDir.test.ts), not in this gate.
//   - Inside the two allowed files, a second start that bypasses `git()` is caught only when it has a literal
//     `-C`; nothing here checks that `--git-dir` is present. The run-time recorder in tests/ports/cloneGitDir.test.ts
//     covers the calls the tests make.
//   - Any `-C` literal in src that is not git's, such as `tar -C`, trips the `-C` check. The rule is to rename the
//     collision, not to loosen the gate.
//   - The run-time recorder accepts `GIT_DIR` in a call's environment as naming the git directory, so an ambient
//     `GIT_DIR` would satisfy it.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, it } from 'node:test'

import { codeLines } from './code-lines.js'

const SRC = join(import.meta.dirname, '..', '..', '..', 'src')

/** The files allowed to start git; each names the clone with `--git-dir` (repoAccess) or runs in its own scratch repository (workspace). */
export const GIT_STARTERS = [join('ports', 'repoAccess.ts'), join('ports', 'workspace.ts')]

const DASH_C = /(['"`])-C\1/
const STARTS_GIT = /\b(?:spawn\w*|execFile\w*|run)\(\s*(['"`])git\1/

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(dir, entry.name))
      : /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name)
        ? [join(dir, entry.name)]
        : [],
  )
}

/** What a file does that this gate forbids, or nothing. */
export function strays(relativePath: string, source: string): string[] {
  const code = codeLines(source)
  const found: string[] = []
  if (code.some((line) => DASH_C.test(line))) found.push('-C')
  if (STARTS_GIT.test(code.join('\n')) && !GIT_STARTERS.includes(relativePath)) {
    found.push('starts git')
  }
  return found
}

describe('git on a clone', () => {
  it('is never run with -C, and is started only where the clone is named with --git-dir', () => {
    const found = sources(SRC).flatMap((file) => {
      const name = relative(SRC, file)
      return strays(name, readFileSync(file, 'utf8')).map((what) => `${name}: ${what}`)
    })
    assert.deepEqual(found, [])
  })

  it('catches a -C call and a new file that starts git, and passes the look-alikes', () => {
    assert.deepEqual(strays('ports/x.ts', "const where = ['-C', dir]"), ['-C'])
    assert.deepEqual(strays('ports/x.ts', 'const where = ["-C", dir]'), ['-C'])
    assert.deepEqual(strays('ports/x.ts', "await processes.run('git', args, {})"), ['starts git'])
    assert.deepEqual(strays(GIT_STARTERS[0] as string, "await processes.run('git', args, {})"), [])
    // A comment, a longer flag and a different program are not it.
    assert.deepEqual(
      strays('ports/x.ts', "// git -C dir is not allowed\nconst a = ['--git-dir', d]"),
      [],
    )
    assert.deepEqual(strays('ports/x.ts', "const flags = ['-Cx', '--color']"), [])
    assert.deepEqual(strays('ports/x.ts', "await processes.run('gh', args, {})"), [])
  })

  it('sees spawn, execFile, execFileSync and a bare run of git, and not their look-alikes', () => {
    assert.deepEqual(strays('ports/x.ts', "spawn('git', args)"), ['starts git'])
    assert.deepEqual(strays('ports/x.ts', "const c = child.spawn( 'git', args)"), ['starts git'])
    assert.deepEqual(strays('ports/x.ts', 'await execFile("git", args)'), ['starts git'])
    assert.deepEqual(strays('ports/x.ts', 'execFileSync(`git`, args)'), ['starts git'])
    assert.deepEqual(strays('ports/x.ts', "await run('git', args)"), ['starts git'])
    assert.deepEqual(strays('ports/x.ts', "spawn('git', args)\nconst a = ['-C', d]"), [
      '-C',
      'starts git',
    ])
    assert.deepEqual(strays(GIT_STARTERS[1] as string, "execFileSync('git', args)"), [])
    assert.deepEqual(strays('ports/x.ts', "run('github', args)"), [])
    assert.deepEqual(strays('ports/x.ts', "spawn('gitignore', args)"), [])
    assert.deepEqual(strays('ports/x.ts', "const f = 'gitignore'"), [])
    assert.deepEqual(strays('ports/x.ts', "// run('git', args) is not allowed here"), [])
    assert.deepEqual(strays('ports/x.ts', "await processes.spawn('gh', args)"), [])
    assert.deepEqual(strays('ports/x.ts', "await rerun('git', args)"), [])
  })

  it('sees a call prettier wrapped, and spawnSync', () => {
    assert.deepEqual(
      strays('ports/x.ts', "const ran = await deps.processes.run(\n  'git',\n  args,\n  {},\n)"),
      ['starts git'],
    )
    assert.deepEqual(strays('ports/x.ts', "spawn(\n    'git',\n    args)"), ['starts git'])
    assert.deepEqual(strays('ports/x.ts', "const r = spawnSync('git', args)"), ['starts git'])
    assert.deepEqual(
      strays(GIT_STARTERS[0] as string, "await deps.processes.run(\n  'git',\n  args)"),
      [],
    )
    // A `run(` that ends a line with something other than git after it, and a comment between, are not it.
    assert.deepEqual(strays('ports/x.ts', "await processes.run(\n  'gh',\n  ['git'],\n)"), [])
    assert.deepEqual(strays('ports/x.ts', "run(\n  // 'git'\n  file,\n)"), [])
  })
})
