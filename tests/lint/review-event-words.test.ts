// The review event APPROVE is named in `src` in one place only: the GitHub writer, where the approval call
// fixes it. Everything that decides to approve does so without naming the event. REQUEST_CHANGES is named
// nowhere in `src` at all, comments included: nothing in PRowlet can request changes. A later change that
// names either anywhere else fails here.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const SRC = join(import.meta.dirname, '..', '..', '..', 'src')

/** The whole words, so `APPROVED`, `NO_APPROVE_LABEL` and lower-case prose do not count. */
const APPROVE_WORD = /\bAPPROVE\b/
const REQUEST_CHANGES_WORD = /\bREQUEST_CHANGES\b/

/** The one file that may name APPROVE. */
const WRITER = join('ports', 'githubWriter.ts')

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(dir, entry.name))
      : /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name)
        ? [join(dir, entry.name)]
        : [],
  )
}

export function namesAnEvent(relative: string, source: string): boolean {
  return (relative !== WRITER && APPROVE_WORD.test(source)) || REQUEST_CHANGES_WORD.test(source)
}

describe('APPROVE is named only in the writer and REQUEST_CHANGES nowhere', () => {
  it('holds for every file under src, comments included', () => {
    const offenders = sources(SRC)
      .map((file) => file.slice(SRC.length + 1))
      .filter((relative) => namesAnEvent(relative, readFileSync(join(SRC, relative), 'utf8')))
    assert.deepEqual(offenders, [])
  })

  it('catches every way of naming one in an ordinary file', () => {
    for (const bad of [
      "await w.createReview({ event: 'APPROVE' })",
      'const e = "REQUEST_CHANGES"',
      '// then send APPROVE',
      '{ event: `APPROVE` }',
      'APPROVE',
    ]) {
      assert.equal(namesAnEvent(join('core', 'other.ts'), bad), true, bad)
    }
  })

  it('leaves look-alikes and the allowed files alone', () => {
    for (const fine of [
      "const NO_APPROVE_LABEL = 'no-ai-approve'",
      "review.state !== 'APPROVED'",
      'never approve a pull request',
      "kind: 'approved'",
      'REQUEST_CHANGESX',
    ]) {
      assert.equal(namesAnEvent(join('core', 'other.ts'), fine), false, fine)
    }
    assert.equal(namesAnEvent(WRITER, "'APPROVE'"), false)
  })

  it('names REQUEST_CHANGES nowhere, not even in the writer', () => {
    for (const name of [WRITER, join('core', 'review-writer-types.ts'), join('core', 'x.ts')]) {
      assert.equal(namesAnEvent(name, "const e = 'REQUEST_CHANGES'"), true, name)
    }
  })

  it('finds APPROVE in the writer, so the allow-list is not vacuous', () => {
    assert.ok(APPROVE_WORD.test(readFileSync(join(SRC, WRITER), 'utf8')))
  })

  it('does not find it in the type file or the publisher: they name the call, never the event', () => {
    for (const name of [join('core', 'review-writer-types.ts'), join('core', 'publisher.ts')]) {
      assert.equal(APPROVE_WORD.test(readFileSync(join(SRC, name), 'utf8')), false, name)
    }
  })
})
