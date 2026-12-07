// PRowlet writes a private draft, a Comment where the owner says so, and (behind every gate) an approval,
// and takes its own approval back; nothing else. Each of the writer's calls that does more than leave a
// draft or a Comment is named only where it must be: the writer itself, the file that declares its type,
// and the one file of the path that uses it. It reads code, not comments, so a sentence that explains why
// is fine.
//
//   submitReview, deletePendingReview   the writer and its type only
//   createApprovalReview                + the publisher (the approval, and a held approval), + the port that hands it out
//   dismissReview                       + the withdrawal (core/withdraw.ts),                 + the port that hands it out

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

const WRITER_FILES = [join('ports', 'githubWriter.ts'), join('core', 'review-writer-types.ts')]

/** Each guarded call and the files that may name it. */
export const GUARDED: Record<string, ReadonlySet<string>> = {
  submitReview: new Set(WRITER_FILES),
  deletePendingReview: new Set(WRITER_FILES),
  createApprovalReview: new Set([
    ...WRITER_FILES,
    join('core', 'publisher.ts'),
    join('ports', 'app.ts'),
  ]),
  dismissReview: new Set([...WRITER_FILES, join('core', 'withdraw.ts'), join('ports', 'app.ts')]),
}

const FORBIDDEN = new RegExp(`\\b(${Object.keys(GUARDED).join('|')})\\b`)
const ALLOWED = new Set(WRITER_FILES)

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
  return codeLines(source).filter((line) =>
    Object.entries(GUARDED).some(
      ([call, files]) => !files.has(relative) && new RegExp(`\\b${call}\\b`).test(line),
    ),
  )
}

describe('no code but the writer and its one user each names submit, dismiss, delete or approve', () => {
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
      'await writer.createApprovalReview(input)',
      "writer['createApprovalReview']",
    ]) {
      assert.equal(namesForbiddenCall('core/other.ts', bad).length, 1, bad)
    }
  })

  it('lets the approval and the withdrawal be named only by their own files', () => {
    assert.deepEqual(
      namesForbiddenCall(join('core', 'publisher.ts'), 'await writer.createApprovalReview(x)'),
      [],
    )
    assert.equal(
      namesForbiddenCall(join('core', 'publisher.ts'), 'await writer.dismissReview(x)').length,
      1,
    )
    assert.deepEqual(
      namesForbiddenCall(join('core', 'withdraw.ts'), 'await writer.dismissReview(x)'),
      [],
    )
    assert.equal(
      namesForbiddenCall(join('core', 'withdraw.ts'), 'await writer.createApprovalReview(x)')
        .length,
      1,
    )
    for (const file of [join('core', 'headMovePass.ts'), join('core', 'publishStep.ts')]) {
      assert.equal(namesForbiddenCall(file, 'writer.createApprovalReview(x)').length, 1, file)
      assert.equal(namesForbiddenCall(file, 'writer.dismissReview(x)').length, 1, file)
    }
  })

  it('leaves honest code, comments and the two allowed files alone', () => {
    for (const fine of [
      'await writer.createPendingReview(input)',
      '// never calls submitReview or deletePendingReview',
      '/* dismissReview is not used */',
      'const submitted = 1',
      'const approval = pick(writer, x)',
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

  it('finds every guarded call where it is allowed, so the allow-list is not vacuous', () => {
    for (const [call, files] of Object.entries(GUARDED)) {
      for (const name of files) {
        assert.ok(
          new RegExp(`\\b${call}\\b`).test(readFileSync(join(SRC, name), 'utf8')),
          `${name} names ${call}`,
        )
      }
    }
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
