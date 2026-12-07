// The two review events PRowlet must never send, APPROVE and REQUEST_CHANGES, are named in `src` only
// where the code that could send them lives: the GitHub writer and the file that types it. The policy
// decides without naming them. A later change that adds one anywhere else fails here.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const SRC = join(import.meta.dirname, '..', '..', '..', 'src')

/** The whole words, so `APPROVED`, `NO_APPROVE_LABEL` and lower-case prose do not count. */
const EVENT_WORDS = /\b(?:APPROVE|REQUEST_CHANGES)\b/

/** The files that may name them. */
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

export function namesAnEvent(relative: string, source: string): boolean {
  return !ALLOWED.has(relative) && EVENT_WORDS.test(source)
}

describe('the review events that must never be sent are named only where they can be handled', () => {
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
    for (const name of ALLOWED) assert.equal(namesAnEvent(name, "'APPROVE'"), false, name)
  })

  it('finds the words in the writer and its type, so the allow-list is not vacuous', () => {
    for (const name of ALLOWED) {
      assert.ok(EVENT_WORDS.test(readFileSync(join(SRC, name), 'utf8')), name)
    }
  })
})
