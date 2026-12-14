import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { MAX_COUNTED_BYTES, nodeFileLines } from '../../src/ports/fileLines.js'

let root = ''
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'prowlet-lines-'))
  await mkdir(join(root, 'src'))
  await writeFile(join(root, 'src', 'three.ts'), 'a\nb\nc\n')
  await writeFile(join(root, 'src', 'no-final-newline.ts'), 'a\nb')
  await writeFile(join(root, 'src', 'empty.ts'), '')
  await writeFile(join(root, 'src', 'binary.bin'), Buffer.from([1, 0, 2]))
  await writeFile(join(root, 'src', 'big.txt'), Buffer.alloc(MAX_COUNTED_BYTES + 1, 0x61))
  await symlink(join(root, 'src', 'three.ts'), join(root, 'src', 'link.ts'))
})
after(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('counting the lines of a checked-out file', () => {
  const lines = nodeFileLines()

  it('counts a file with and without a last newline, and an empty one as none', async () => {
    assert.equal(await lines.lineCount(root, 'src/three.ts'), 3)
    assert.equal(await lines.lineCount(root, 'src/no-final-newline.ts'), 2)
    assert.equal(await lines.lineCount(root, 'src/empty.ts'), 0)
  })

  it('says nothing about a missing file, a folder, a link, a binary file or one past the size bound', async () => {
    for (const path of ['src/missing.ts', 'src', 'src/link.ts', 'src/binary.bin', 'src/big.txt']) {
      assert.equal(await lines.lineCount(root, path), null, path)
    }
  })

  it('never leaves the checkout', async () => {
    assert.equal(await lines.lineCount(root, '../outside.ts'), null)
    assert.equal(await lines.lineCount(root, '/etc/hosts'), null)
  })
})
