// The review events APPROVE and REQUEST_CHANGES are named in `src` in one place only: the GitHub writer, where
// the approval call fixes the first and `createChangesReview` fixes the second, once. Everything that decides
// to approve or to request changes does so without naming the event. A later change that names either anywhere
// else, comments included, or that writes REQUEST_CHANGES a second time in the writer, fails here.
//
// Limits, stated so nobody mistakes this for a proof: it matches the plain upper-case word. A word built from pieces
// (`'REQUEST_' + 'CHANGES'`, a template, an escape, `atob`) is deliberate disguise and out of scope. The lower-case
// `request_changes` is not matched on purpose: it is the name of a repository setting and appears in the code that
// reads it. Only `src` is scanned (not `tests`, `scripts` or `bin`), and a symlinked folder inside `src` is not
// followed. What stops a send from another file is the capability gate (no other file may make an HTTP request) and
// the writer's own per-call tests, which check that each event leaves only through the call that fixes it.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const SRC = join(import.meta.dirname, '..', '..', '..', 'src')

/** The whole words, so `APPROVED`, `NO_APPROVE_LABEL` and lower-case prose do not count. */
const APPROVE_WORD = /\bAPPROVE\b/
const REQUEST_CHANGES_WORD = /\bREQUEST_CHANGES\b/

/** The one file that may name APPROVE or REQUEST_CHANGES. */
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
  return relative !== WRITER && (APPROVE_WORD.test(source) || REQUEST_CHANGES_WORD.test(source))
}

describe('APPROVE and REQUEST_CHANGES are named only in the writer', () => {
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
      '// then send REQUEST_CHANGES',
      "await w.createChangesReview({ event: 'REQUEST_CHANGES' })",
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
      "review.state !== 'CHANGES_REQUESTED'",
      'the owner requests changes on the pull request',
      'await writer.createChangesReview(input)',
    ]) {
      assert.equal(namesAnEvent(join('core', 'other.ts'), fine), false, fine)
    }
    assert.equal(namesAnEvent(WRITER, "'APPROVE'"), false)
    assert.equal(namesAnEvent(WRITER, "'REQUEST_CHANGES'"), false)
  })

  it('names REQUEST_CHANGES in no file but the writer', () => {
    for (const name of [
      join('core', 'review-writer-types.ts'),
      join('core', 'publisher.ts'),
      join('core', 'publishStep.ts'),
      join('core', 'headMovePass.ts'),
      join('ports', 'app.ts'),
      join('core', 'x.ts'),
    ]) {
      assert.equal(namesAnEvent(name, "const e = 'REQUEST_CHANGES'"), true, name)
      assert.equal(namesAnEvent(name, '// REQUEST_CHANGES'), true, name)
    }
  })

  const countIn = (source: string): number =>
    [...source.matchAll(new RegExp(REQUEST_CHANGES_WORD, 'g'))].length

  it('writes REQUEST_CHANGES exactly once in the writer, in the table entry only createChangesReview passes', () => {
    const source = readFileSync(join(SRC, WRITER), 'utf8')
    assert.equal(
      countIn(source),
      1,
      'a second REQUEST_CHANGES in the writer is a second way to send it',
    )
    assert.match(
      source,
      /changes: \{ event: 'REQUEST_CHANGES', state: 'CHANGES_REQUESTED', textRequired: true \}/,
    )
    const passers = source.split('\n').filter((l) => /\bFIXED\.changes\b/.test(l))
    assert.equal(passers.length, 1, 'one call passes the request entry')
    assert.match(
      passers[0] ?? '',
      /^\s*createChangesReview: \(input\) => createReview\(input, FIXED\.changes\),$/,
    )
  })

  it('counts a second send path in the real writer: the same file with one more event word fails the count', () => {
    const source = readFileSync(join(SRC, WRITER), 'utf8')
    assert.equal(countIn(`${source}\nconst again = 'REQUEST_CHANGES'`), 2)
  })

  it('finds both events in the writer, so the allow-list is not vacuous', () => {
    const source = readFileSync(join(SRC, WRITER), 'utf8')
    assert.ok(APPROVE_WORD.test(source))
    assert.ok(REQUEST_CHANGES_WORD.test(source))
  })

  it('does not find either in the type file or the publisher: they name the call, never the event', () => {
    for (const name of [join('core', 'review-writer-types.ts'), join('core', 'publisher.ts')]) {
      const source = readFileSync(join(SRC, name), 'utf8')
      assert.equal(APPROVE_WORD.test(source), false, name)
      assert.equal(REQUEST_CHANGES_WORD.test(source), false, name)
    }
  })
})
