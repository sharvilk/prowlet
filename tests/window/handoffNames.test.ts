// The window's design mockups carry the names of real repositories and accounts as sample data. None of them may reach
// this repository: not in source, comments, tests, fixtures or docs. The names are kept here only as SHA-256 hashes, so
// this file cannot be read as the list it guards. A text is cut into word pieces at spaces, dots, underscores, hyphens
// and camelCase humps; every run of one to three adjacent pieces, joined with nothing, a hyphen, an underscore, a dot or
// a space, is hashed and compared, and so is each whole word as written. So `name-k`, `nameK`, `name k`, `name.k` and
// `name_k` are one name. The scan reads src/, tests/, scripts/ and the markdown files at the repository root.
// Fixtures stay synthetic: acme/api, acme/web, octocat.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const FOLDERS = ['src', 'tests', 'scripts']
const MAX_RUN = 3
const JOINERS = ['', '-', '_', '.', ' ']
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

const hashed = new Map<string, boolean>()
const isDenied = (candidate: string): boolean => {
  let known = hashed.get(candidate)
  if (known === undefined) {
    known = DENIED.has(hash(candidate))
    hashed.set(candidate, known)
  }
  return known
}

/** The denied names in a text, by every spelling the rules above join. */
function deniedWords(text: string): string[] {
  const found: string[] = []
  for (const word of text.split(/[^A-Za-z0-9_-]+/)) {
    if (word === '') continue
    for (const part of [word, ...word.split('-')])
      if (part !== '' && isDenied(part)) found.push(part)
  }
  // a run of word pieces: separated by one space, dot, underscore or hyphen only, so a sentence break ends it
  for (const run of text.match(/[A-Za-z0-9]+(?:[ ._-][A-Za-z0-9]+)*/g) ?? []) {
    const pieces = run
      .split(/[ ._-]/)
      .flatMap((piece) => piece.match(/[A-Z]?[a-z0-9]+|[A-Z]+(?![a-z])|[A-Z]/g) ?? [])
      .map((piece) => piece.toLowerCase())
    for (let start = 0; start < pieces.length; start++) {
      for (let size = 1; size <= MAX_RUN && start + size <= pieces.length; size++) {
        const window = pieces.slice(start, start + size)
        for (const joiner of size === 1 ? [''] : JOINERS) {
          const candidate = window.join(joiner)
          if (isDenied(candidate)) found.push(candidate)
        }
      }
    }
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
  it('appear nowhere in src/, tests/, scripts/ or the root markdown files', () => {
    const hits: string[] = []
    let scanned = 0
    const rootDocs = readdirSync(ROOT, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => join(ROOT, entry.name))
    const paths = [...FOLDERS.flatMap((folder) => [...textFiles(join(ROOT, folder))]), ...rootDocs]
    for (const path of paths) {
      scanned++
      const found = deniedWords(readFileSync(path, 'utf8'))
      if (found.length > 0) hits.push(path.slice(ROOT.length + 1))
    }
    assert.ok(scanned > 100, `the scan reached ${scanned} files`)
    assert.ok(rootDocs.length >= 5, 'the root markdown files are scanned')
    assert.deepEqual(hits, [])
  })

  it('are a list of 64-character hashes; the control below cannot exercise each one, because the names are not stored', () => {
    // The control builds only some names from pieces at run time. The others are known only by their hashes, so a
    // spelling rule is proved on the names above and applies to every hash the same way.
    assert.ok(DENIED.size >= 11)
    for (const entry of DENIED) assert.match(entry, /^[0-9a-f]{64}$/)
  })

  it('are told apart from the synthetic names the fixtures use', () => {
    // Every word below is built at run time from pieces so this file never holds a denied name; the first group is
    // denied, the second is what fixtures use and must pass.
    const denied = ['server' + '_pray', 'pray' + 'com', 'pray' + 'com-agent[bot]', 'maria' + '-k']
    for (const word of denied)
      assert.ok(deniedWords(`a comment about ${word} here`).length > 0, word)
    // every spelling of the one name that is a hyphenated pair
    const spellings = [
      'maria' + '-k',
      'maria' + 'K',
      'Maria' + 'K',
      'maria' + ' k',
      'maria' + '.k',
      'maria' + '_k',
    ]
    for (const spelling of spellings)
      assert.ok(deniedWords(`see ${spelling}, thanks`).length > 0, spelling)
    assert.ok(deniedWords('x ' + 'server' + 'Pray' + ' y').length > 0, 'a camelCase pair')
    assert.deepEqual(deniedWords('maria. K is not it'), [], 'a sentence break ends a run')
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
