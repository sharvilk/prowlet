// PRowlet writes a private draft, or a Comment where the owner says so, through two create calls and
// nothing else: no code outside the review writer's own file (and the file that declares its type) may
// name the three calls that submit, dismiss or delete a review. It reads code, not comments, so a
// sentence that explains why is fine.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const SRC = join(import.meta.dirname, '..', '..', '..', 'src')

/** The source without comments, as lines. */
function codeLines(source: string): string[] {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('//'))
    .map((l) => l.replace(/\s\/\/.*$/, ''))
}

const FORBIDDEN = /\b(submitReview|dismissReview|deletePendingReview)\b/

/** The files that may name them: the writer, and the file that declares the writer's type. */
const ALLOWED = new Set([join('ports', 'githubWriter.ts'), join('core', 'review-writer-types.ts')])

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(dir, entry.name))
      : /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name)
        ? [join(dir, entry.name)]
        : [],
  )
}

export function namesForbiddenCall(relative: string, source: string): string[] {
  if (ALLOWED.has(relative)) return []
  return codeLines(source).filter((l) => FORBIDDEN.test(l))
}

describe('no code but the writer names submit, dismiss or delete', () => {
  it('holds for every file under src', () => {
    for (const file of sources(SRC)) {
      const relative = file.slice(SRC.length + 1)
      assert.deepEqual(
        namesForbiddenCall(relative, readFileSync(file, 'utf8')),
        [],
        `${relative} names a review call that only the writer may name`,
      )
    }
  })

  it('catches every way of naming one in an ordinary file', () => {
    for (const bad of [
      'await writer.submitReview({ reviewId: 1, event: "APPROVE" })',
      'const f = writer.dismissReview',
      "writer['deletePendingReview'](x)",
      'const { submitReview } = writer',
    ]) {
      assert.equal(namesForbiddenCall('core/other.ts', bad).length, 1, bad)
    }
  })

  it('leaves honest code, comments and the two allowed files alone', () => {
    for (const fine of [
      'await writer.createPendingReview(input)',
      '// never calls submitReview or deletePendingReview',
      '/* dismissReview is not used */',
      'const submitted = 1',
    ]) {
      assert.deepEqual(namesForbiddenCall('core/other.ts', fine), [], fine)
    }
    assert.deepEqual(
      namesForbiddenCall(join('ports', 'githubWriter.ts'), 'submitReview(input) {}'),
      [],
    )
    assert.deepEqual(
      namesForbiddenCall(join('core', 'review-writer-types.ts'), 'submitReview(i): X'),
      [],
    )
  })

  it('finds the real writer and the type file, so the allow-list is not vacuous', () => {
    for (const name of ALLOWED) {
      assert.ok(FORBIDDEN.test(readFileSync(join(SRC, name), 'utf8')), name)
    }
  })
})

describe('only claimAndReview closes a reviewed job', () => {
  it('names the store call that closes a job in one file only: the turn that shares run and start', () => {
    const callers: string[] = []
    for (const file of sources(SRC)) {
      if (codeLines(readFileSync(file, 'utf8')).some((l) => /\.finish\(/.test(l))) {
        callers.push(file.slice(SRC.length + 1))
      }
    }
    assert.deepEqual(callers, [join('core', 'command-turn.ts')])
  })
})
