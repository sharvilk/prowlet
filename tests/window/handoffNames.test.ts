// The window's design mockups carry the names of real repositories and accounts as sample data. None of them may reach
// this repository: not in source, comments, tests, fixtures or docs. The names are kept here only as SHA-256 hashes, so
// this file cannot be read as the list it guards; a word in src/ or tests/ is hashed (whole, and each hyphen-separated
// piece) and compared. Fixtures stay synthetic: acme/api, acme/web, octocat.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const FOLDERS = ['src', 'tests']
const TEXT = new Set([
  '.ts',
  '.js',
  '.mjs',
  '.json',
  '.html',
  '.css',
  '.svg',
  '.md',
  '.txt',
  '.toml',
  '.yml',
])

const DENIED = new Set([
  'd539161edf7131b6699b0e1838c8adae1421492dfb1ce235eacc5f12643383f9',
  '52d4ce23590af945ae2273f7256e9c877c15bc95aa828e7efeb57662e7844d29',
  '043b503e3dc230ce7ad14c5aa5f3038b5a878aaaf03f65e27da7b75d8d6baa85',
  '49f87172349dc82f4ba013783e53a93de0f66b77fae8f2fa31bd1af9293583c1',
  '6f14c4578d0551c7c1feeb29a04cef1a870039de9c44d736d083a31762c1fd10',
  '7e6bde7573f923cb0ed7b593434e6bcbd637b36dad73625c74be0d55ab5c9cdc',
  'a70e646c1d3aa22a4836789d0e28ff3850d6fa9ca40ddd5bb6ab318da7d402cf',
  '73cda2c1618a404bda774eec21474e877e688295f94ad65375ee70d485b9c27f',
  '35fa0a280ff784e0b47e7057b60237418883f48ce91225fa4bd3a0aebaff8ae7',
  '45711d3080a048b882021b7a70cc9d78e0a53784a623ad91848bb8e912178988',
  '85ecc64f65e0e3fb2e16d22f53921e8603507a11addcc6bcbb8f868772b0afd5',
])

const hash = (word: string): string => createHash('sha256').update(word.toLowerCase()).digest('hex')

/** The denied words in a text: each word (letters, digits, `_` and `-`) and each of its hyphen-separated pieces. */
function deniedWords(text: string): string[] {
  const found: string[] = []
  for (const word of text.split(/[^A-Za-z0-9_-]+/)) {
    if (word === '') continue
    for (const part of [word, ...word.split('-')])
      if (part !== '' && DENIED.has(hash(part))) found.push(part)
  }
  return found
}

function* textFiles(folder: string): Generator<string> {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const path = join(folder, entry.name)
    if (entry.isDirectory()) yield* textFiles(path)
    else if (TEXT.has(entry.name.slice(entry.name.lastIndexOf('.')))) yield path
  }
}

describe('the design mockups sample names', () => {
  it('appear nowhere in src/ or tests/', () => {
    const hits: string[] = []
    let scanned = 0
    for (const folder of FOLDERS) {
      for (const path of textFiles(join(ROOT, folder))) {
        scanned++
        const found = deniedWords(readFileSync(path, 'utf8'))
        if (found.length > 0) hits.push(path.slice(ROOT.length + 1))
      }
    }
    assert.ok(scanned > 100, `the scan reached ${scanned} files`)
    assert.deepEqual(hits, [])
  })

  it('are told apart from the synthetic names the fixtures use', () => {
    // Every word below is built at run time from pieces so this file never holds a denied name; the first group is
    // denied, the second is what fixtures use and must pass.
    const denied = ['server' + '_pray', 'pray' + 'com', 'pray' + 'com-agent[bot]', 'maria' + '-k']
    for (const word of denied)
      assert.ok(deniedWords(`a comment about ${word} here`).length > 0, word)
    assert.ok(deniedWords('see Pray' + 'Com/x'.toLowerCase()).length > 0, 'case does not matter')
    for (const ok of [
      'acme/api#412',
      'acme/web',
      'octocat',
      'dependabot[bot]',
      'pray',
      'servers',
      'a-b-c',
    ]) {
      assert.deepEqual(deniedWords(ok), [], ok)
    }
  })
})
