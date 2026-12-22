// Every git call on one of PRowlet's clones names the clone's git directory with `--git-dir`. `git -C <clone>` on a
// damaged or missing clone folder lets git walk up the folders above it, find some other repository and run
// there. This gate keeps the way in closed in the source: no `-C` anywhere in code, and git is started only in
// the two files that build its arguments with the clone named (a third one fails by being new). The calls
// themselves are checked at run time in tests/ports/cloneGitDir.test.ts. It reads code, not comments, so a
// sentence that explains why is fine; it sees names, not values, so a `-C` built from pieces is out of its scope.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, it } from 'node:test'

import { codeLines } from './code-lines.js'

const SRC = join(import.meta.dirname, '..', '..', '..', 'src')

/** The files allowed to start git; each names the clone with `--git-dir` (repoAccess) or runs in its own scratch repository (workspace). */
export const GIT_STARTERS = [join('ports', 'repoAccess.ts'), join('ports', 'workspace.ts')]

const DASH_C = /(['"`])-C\1/
const STARTS_GIT = /\.run\(\s*(['"`])git\1/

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
  if (code.some((line) => STARTS_GIT.test(line)) && !GIT_STARTERS.includes(relativePath)) {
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
})
