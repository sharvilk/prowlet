import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { decideSince, patchesByPath } from '../../src/core/sinceLast.js'

/** One file's patch as git writes it; `blob` is the new blob id, which a moved base changes. */
function patch(path: string, line: string, blob = 'bbbbbbb'): string {
  return [
    `diff --git a/${path} b/${path}`,
    `index aaaaaaa..${blob} 100644`,
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1,2 +1,2 @@',
    ' keep',
    `-old`,
    `+${line}`,
    '',
  ].join('\n')
}

const FILES = ['a.ts', 'b.ts', 'c.ts']
const diffOf = (lines: Record<string, string>, blob?: string): string =>
  Object.entries(lines)
    .map(([path, line]) => patch(path, line, blob))
    .join('')

describe('patchesByPath', () => {
  it('cuts a diff into one patch per file and leaves the index line out of the comparison', () => {
    const patches = patchesByPath(diffOf({ 'a.ts': 'one', 'b.ts': 'two' }))
    assert.deepEqual([...patches.keys()], ['a.ts', 'b.ts'])
    assert.ok(patches.get('a.ts')?.raw.includes('index aaaaaaa..bbbbbbb'))
    assert.ok(!patches.get('a.ts')?.compared.includes('index '))
  })

  it('gives the same comparison for a patch whose blob changed with the base', () => {
    const one = patchesByPath(diffOf({ 'a.ts': 'one' }, 'bbbbbbb')).get('a.ts')
    const two = patchesByPath(diffOf({ 'a.ts': 'one' }, 'ccccccc')).get('a.ts')
    assert.equal(one?.compared, two?.compared)
  })

  it('keeps a file named in two sections as one patch, and an empty diff as none', () => {
    const twice = patch('a.ts', 'x') + patch('a.ts', 'y')
    assert.equal(patchesByPath(twice).size, 1)
    assert.equal(patchesByPath('').size, 0)
  })

  it('does not treat a hunk line that reads like a header as a file', () => {
    const odd = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,2 +1,2 @@',
      '+diff --git a/x b/x',
      ' keep',
      '',
    ].join('\n')
    assert.equal(patchesByPath(odd).size, 1)
  })
})

describe('decideSince', () => {
  const base = { sameBase: true, findingFiles: [] as string[], changedFiles: FILES }
  const before = diffOf({ 'a.ts': '1', 'b.ts': '2', 'c.ts': '3' })

  it('says unchanged when every patch and the base are the same', () => {
    assert.deepEqual(decideSince({ ...base, before, after: before }), { kind: 'unchanged' })
  })

  it('says unchanged when only the blob ids moved but the base commit is the same', () => {
    const after = diffOf({ 'a.ts': '1', 'b.ts': '2', 'c.ts': '3' }, 'ddddddd')
    assert.deepEqual(decideSince({ ...base, before, after }), { kind: 'unchanged' })
  })

  it('is not unchanged when the base moved, even with the same patches: the findings files are read', () => {
    const decision = decideSince({
      ...base,
      sameBase: false,
      findingFiles: ['b.ts'],
      before,
      after: before,
    })
    assert.equal(decision.kind, 'delta')
    assert.deepEqual(decision.kind === 'delta' && decision.files, ['b.ts'])
  })

  it('reads the files whose patch changed and the files the findings are about', () => {
    const after = diffOf({ 'a.ts': '1', 'b.ts': 'changed', 'c.ts': '3' })
    const decision = decideSince({ ...base, findingFiles: ['a.ts'], before, after })
    assert.equal(decision.kind, 'delta')
    if (decision.kind !== 'delta') return
    assert.deepEqual(decision.files, ['a.ts', 'b.ts'])
    assert.ok(decision.diff.includes('diff --git a/a.ts b/a.ts'))
    assert.ok(decision.diff.includes('+changed'))
    assert.ok(!decision.diff.includes('diff --git a/c.ts'))
    assert.ok(decision.diff.endsWith('\n'))
  })

  it('counts a file new since the earlier review as changed', () => {
    const after = diffOf({ 'a.ts': '1', 'b.ts': '2', 'c.ts': '3', 'd.ts': '4' })
    const decision = decideSince({
      ...base,
      changedFiles: [...FILES, 'd.ts'],
      findingFiles: ['a.ts'],
      before,
      after,
    })
    assert.equal(decision.kind === 'delta' && decision.files.join(','), 'a.ts,d.ts')
  })

  it('is not unchanged when a file left the pull request', () => {
    const after = diffOf({ 'a.ts': '1', 'b.ts': '2' })
    const decision = decideSince({
      ...base,
      changedFiles: ['a.ts', 'b.ts'],
      findingFiles: ['a.ts'],
      before,
      after,
    })
    assert.deepEqual(decision, {
      kind: 'delta',
      files: ['a.ts'],
      diff: decision.kind === 'delta' ? decision.diff : '',
    })
  })

  it('falls back to a full review when every file changed, or none is left to read', () => {
    const everything = diffOf({ 'a.ts': 'x', 'b.ts': 'y', 'c.ts': 'z' })
    assert.deepEqual(decideSince({ ...base, before, after: everything }), { kind: 'full' })
    assert.deepEqual(
      decideSince({ ...base, sameBase: false, before, after: before, findingFiles: [] }),
      { kind: 'full' },
    )
  })

  it('falls back to a full review for a listed file the diff text does not show', () => {
    const after = diffOf({ 'a.ts': 'x' })
    const decision = decideSince({
      ...base,
      changedFiles: ['a.ts', 'ghost.ts', 'c.ts'],
      findingFiles: ['ghost.ts'],
      before,
      after,
    })
    assert.deepEqual(decision, { kind: 'full' })
  })

  it('compares paths in one form, so a finding path with another Unicode form still matches', () => {
    const composed = 'caf\u00e9.ts'
    const decomposed = 'cafe\u0301.ts'
    const first = diffOf({ [composed]: '1', 'b.ts': '2', 'c.ts': '3' })
    const second = diffOf({ [composed]: '1', 'b.ts': 'new', 'c.ts': '3' })
    const decision = decideSince({
      sameBase: true,
      before: first,
      after: second,
      findingFiles: [decomposed],
      changedFiles: [composed, 'b.ts', 'c.ts'],
    })
    assert.equal(decision.kind === 'delta' && decision.files.length, 2)
  })
})
