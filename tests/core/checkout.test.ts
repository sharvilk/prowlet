import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  checkoutRefusal,
  lostToOneName,
  missingFromDisk,
  unquoteName,
} from '../../src/core/checkout.js'
import { leavesFolder } from '../../src/core/pathEnv.js'

describe('what a checkout may write', () => {
  const line = (name: string, size: string) => `100644 blob ${'a'.repeat(40)} ${size}\t${name}`
  const limits = { maxBytes: 100, maxFiles: 2 }

  it('adds up sizes and files, a submodule as none, and stays within a third of the free space', () => {
    const listing = `${line('a', '  60')}\n${line('b', '  40')}\n`
    assert.equal(checkoutRefusal(listing, limits, 300), null)
    assert.equal(checkoutRefusal(listing, limits, 299), 'low-disk')
    assert.equal(checkoutRefusal(`${listing}${line('c', '-')}\n`, limits, 300), 'files-too-large')
    assert.equal(
      checkoutRefusal(`${line('a', '101')}\n`, limits, Number.MAX_SAFE_INTEGER),
      'files-too-large',
    )
    assert.equal(checkoutRefusal(listing, limits, 0, new Set()), null)
  })

  it('calls a tree too large only when it is past the limit itself, whatever is free', () => {
    assert.equal(checkoutRefusal(line('a', '60'), limits, 0), 'low-disk')
    assert.equal(checkoutRefusal(line('a', '101'), limits, 0), 'files-too-large')
    const many = [line('a', '1'), line('b', '1'), line('c', '1')].join('\n')
    assert.equal(checkoutRefusal(many, limits, 0), 'files-too-large')
  })

  it('reads a quoted name back, and refuses bytes that are not UTF-8', () => {
    assert.equal(unquoteName('plain name'), 'plain name')
    assert.equal(unquoteName('"caf\\303\\251\\t\\"q\\\\"'), 'café\t"q\\')
    assert.equal(unquoteName('"b\\377f"'), null)
    assert.equal(checkoutRefusal(line('"b\\377f"', '1'), limits, 300), 'unreadable-tree')
  })

  it('tells a written path that is not in the folder under its own name', () => {
    assert.equal(missingFromDisk(['A', 'b'], ['A', 'b', 'c']), false)
    assert.equal(missingFromDisk(['A', 'a'], ['A']), true)
  })

  it('counts a name lost only when a file is gone, or a folder stands where one was written', () => {
    const at = (id: string, filled = false) => ({ id, filledFolder: filled })
    assert.equal(lostToOneName([at('1:1'), at('1:2')]), false)
    assert.equal(lostToOneName([at('1:1'), at('1:1')]), true)
    assert.equal(lostToOneName([at('1:1'), null]), true)
    assert.equal(lostToOneName([at('1:1', true)]), true)
  })

  it('a name beginning with two dots does not leave its folder', () => {
    assert.deepEqual(['..', '../x', '..x', '..d/.env'].map(leavesFolder), [
      true,
      true,
      false,
      false,
    ])
  })
})
