// The notes file format: what is written reads back the same, a hand-edited file never throws, and the checks every
// note passes.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  NOTE_MAX_CHARS,
  checkFact,
  checkNewProvenance,
  isKnownOrigin,
  checkProvenance,
  isoSeconds,
  mintId,
  parseRepoNotes,
  repoFileName,
  repoKey,
  repoOfFileName,
  serializeRepoNotes,
} from '../../src/core/memory.js'
import type { OwnerNote } from '../../src/core/memory.js'
import { lcg } from '../memoryRig.js'

const note = (over: Partial<OwnerNote> = {}): OwnerNote => ({
  id: 'm-3f9a1c20',
  fact: 'SQL migrations are applied by hand before the code deploys.',
  from: 'remember',
  added: '2026-12-11T18:02:11Z',
  ...over,
})

describe('the notes file', () => {
  it('reads back what it wrote', () => {
    const file = {
      repo: 'acme/api',
      notes: [note(), note({ id: 'm-00000001', fact: 'a: b' })],
      ignored: [],
    }
    const text = serializeRepoNotes(file)
    assert.equal(
      text.split('\n').slice(0, 6).join('\n'),
      'repo: acme/api\n\n## m-3f9a1c20\nfact: SQL migrations are applied by hand before the code deploys.\nfrom: remember\nadded: 2026-12-11T18:02:11Z',
    )
    assert.deepEqual(parseRepoNotes(text, 'acme/api'), { kind: 'ok', file })
  })

  it('keeps an entry it cannot use exactly as it was, and says why', () => {
    const text =
      'repo: acme/api\n\n## m-3f9a1c20\nfact: kept\nfrom: remember\nadded: 2026-12-11T18:02:11Z\n\n' +
      '## m-11111111\nfact: written by hand\nadded: 2026-12-11T18:02:11Z\n\n' +
      '## not an id\nfact: x\nfrom: remember\nadded: 2026-12-11T18:02:11Z\n'
    const parsed = parseRepoNotes(text, 'acme/api')
    assert.equal(parsed.kind, 'ok')
    if (parsed.kind !== 'ok') return
    assert.deepEqual(
      parsed.file.notes.map((n) => n.id),
      ['m-3f9a1c20'],
    )
    assert.deepEqual(
      parsed.file.ignored.map((e) => [e.line, e.why]),
      [
        [8, 'no provenance'],
        [12, 'not a valid note'],
      ],
    )
    const again = serializeRepoNotes(parsed.file)
    assert.ok(again.includes('## m-11111111\nfact: written by hand\nadded: 2026-12-11T18:02:11Z'))
    assert.ok(again.includes('## not an id\nfact: x'))
  })

  it('treats an unknown line, a repeated field, a repeated id and a bad time as not a note', () => {
    for (const entry of [
      'fact: x\nfrom: remember\nadded: 2026-12-11T18:02:11Z\nextra: y',
      'fact: x\nfact: y\nfrom: remember\nadded: 2026-12-11T18:02:11Z',
      'fact: x\nfrom: remember\nadded: yesterday',
      'from: remember\nadded: 2026-12-11T18:02:11Z',
      `fact: ${'x'.repeat(NOTE_MAX_CHARS + 1)}\nfrom: remember\nadded: 2026-12-11T18:02:11Z`,
    ]) {
      const parsed = parseRepoNotes(`repo: acme/api\n\n## m-3f9a1c20\n${entry}\n`, 'acme/api')
      assert.equal(parsed.kind === 'ok' && parsed.file.notes.length, 0, entry)
      assert.equal(parsed.kind === 'ok' && parsed.file.ignored.length, 1, entry)
    }
    const twice = `repo: acme/api\n\n${['## m-3f9a1c20', '## m-3f9a1c20']
      .map((h) => `${h}\nfact: x\nfrom: remember\nadded: 2026-12-11T18:02:11Z\n`)
      .join('\n')}`
    const parsed = parseRepoNotes(twice, 'acme/api')
    assert.equal(parsed.kind === 'ok' && parsed.file.notes.length, 1)
    assert.equal(parsed.kind === 'ok' && parsed.file.ignored.length, 1)
  })

  it('reports a file that does not parse and does not throw on any junk', () => {
    for (const junk of [
      '',
      'hello',
      'repo:',
      'repo: not-a-repo',
      'repo: acme/api\nstray text\n## m-3f9a1c20',
      '\u0000\u0001',
      '## m-3f9a1c20\nfact: x',
    ]) {
      assert.deepEqual(
        parseRepoNotes(junk, 'acme/api'),
        { kind: 'unreadable' },
        JSON.stringify(junk),
      )
    }
    assert.deepEqual(parseRepoNotes(`repo: acme/api\n${'x'.repeat(1_000_001)}`, 'acme/api'), {
      kind: 'unreadable',
    })
  })

  it('keeps a note whose from line is empty as an ignored entry', () => {
    const parsed = parseRepoNotes(
      'repo: acme/api\n\n## m-3f9a1c20\nfact: x\nfrom:\nadded: 2026-12-11T18:02:11Z\n',
      'acme/api',
    )
    assert.ok(parsed.kind === 'ok')
    if (parsed.kind === 'ok') {
      assert.deepEqual(
        parsed.file.ignored.map((e) => e.why),
        ['no provenance'],
      )
      assert.deepEqual(parsed.file.notes, [])
    }
  })

  it('reads past a leading byte-order mark', () => {
    const parsed = parseRepoNotes('\uFEFFrepo: acme/api\n', 'acme/api')
    assert.equal(parsed.kind, 'ok')
  })

  it('reads a file with Windows line endings and an upper-case header', () => {
    const parsed = parseRepoNotes(
      'repo: Acme/API\r\n\r\n## m-3f9a1c20\r\nfact: x\r\nfrom: remember\r\nadded: 2026-12-11T18:02:11Z\r\n',
      'acme/api',
    )
    assert.equal(parsed.kind === 'ok' && parsed.file.notes.length, 1)
  })

  it('does not read a file that names another repository', () => {
    assert.deepEqual(parseRepoNotes('repo: acme/web\n', 'acme/api'), {
      kind: 'other-repo',
      repo: 'acme/web',
    })
  })
})

describe('file names', () => {
  it('give two repositories whose names run together two files', () => {
    assert.equal(repoFileName('a-b/c'), 'a-b__c.md')
    assert.equal(repoFileName('a/b-c'), 'a__b-c.md')
    assert.notEqual(repoFileName('a-b/c'), repoFileName('a/b-c'))
  })

  it('go back to the repository', () => {
    for (const repo of ['acme/api', 'a-b/c', 'a/b-c', 'a/b__c', 'a/b.js', 'a/.github']) {
      assert.equal(repoOfFileName(repoFileName(repo)), repo)
    }
    assert.equal(repoOfFileName('notes.md'), null)
    assert.equal(repoOfFileName('a__b.txt'), null)
  })

  it('refuse what is not a plain owner/name', () => {
    assert.equal(repoKey('Acme/Api'), 'acme/api')
    for (const bad of ['acme', 'acme/api/x', 'a/..', 'a/.', '/api', 'acme/a b', '-a/b', '']) {
      assert.equal(repoKey(bad), null, bad)
    }
  })
})

describe('the checks on a note', () => {
  it('accepts one line up to the limit and trims it', () => {
    assert.deepEqual(checkFact('  keep this  '), { ok: true, fact: 'keep this' })
    assert.equal(checkFact('x'.repeat(NOTE_MAX_CHARS)).ok, true)
  })

  it('refuses an empty note, a long one and one with control or hidden characters', () => {
    assert.equal(checkFact('x'.repeat(NOTE_MAX_CHARS + 1)).ok, false)
    assert.equal(checkFact('   ').ok, false)
    for (const bad of [
      'a\nb',
      'a\rb',
      'a\tb',
      'a\u0000b',
      'a\u202Eb',
      'a\u200Bb',
      'a\u2028b',
      'a\u001bb',
    ]) {
      const result = checkFact(bad)
      assert.equal(result.ok, false, JSON.stringify(bad))
    }
  })

  it('writes only the origins the program knows', () => {
    assert.equal(checkNewProvenance('remember').ok, true)
    assert.equal(checkNewProvenance('dismiss-finding acme/api#4 F2').ok, true)
    for (const bad of ['edited by hand', 'remembered', '', 'x']) {
      assert.equal(checkNewProvenance(bad).ok, false, bad)
    }
    assert.equal(isKnownOrigin('remember'), true)
    assert.equal(isKnownOrigin('window: Memory screen'), false)
  })

  it('requires where a note came from', () => {
    assert.equal(checkProvenance('').ok, false)
    assert.equal(checkProvenance('   ').ok, false)
    assert.equal(checkProvenance('x'.repeat(201)).ok, false)
    assert.equal(checkProvenance('a\nb').ok, false)
    assert.deepEqual(checkProvenance(' remember '), { ok: true, from: 'remember' })
  })
})

describe('hidden look-alikes', () => {
  // each one is invisible or looks like a plain space, so a note cannot hide text behind it
  const hidden: [string, string][] = [
    ['no-break space', '\u00A0'],
    ['em space', '\u2003'],
    ['ideographic space', '\u3000'],
    ['variation selector', '\uFE0F'],
    ['variation selector supplement', '\u{E0100}'],
    ['Mongolian variation selector', '\u180B'],
    ['combining grapheme joiner', '\u034F'],
    ['Hangul choseong filler', '\u115F'],
    ['Hangul jungseong filler', '\u1160'],
    ['Hangul filler', '\u3164'],
    ['halfwidth Hangul filler', '\uFFA0'],
    ['braille blank', '\u2800'],
    ['tag character', '\u{E0041}'],
  ]
  for (const [name, character] of hidden) {
    it(`refuses a ${name} in a note and in a from line`, () => {
      assert.equal(checkFact(`a${character}b`).ok, false)
      assert.equal(checkProvenance(`remember${character}x`).ok, false)
    })
  }

  it('keeps a plain space, an accent and a letter in another script', () => {
    assert.equal(
      checkFact('two words, caf\u00E9 and \u0928\u092E\u0938\u094D\u0924\u0947').ok,
      true,
    )
  })
})

describe('ids and times', () => {
  it('mints m- and eight hex digits, never one already taken', () => {
    const rng = lcg()
    const first = mintId(rng, new Set())
    assert.match(first ?? '', /^m-[0-9a-f]{8}$/)
    assert.notEqual(mintId(lcg(), new Set([first as string])), first)
    assert.equal(mintId({ next: () => 0.5 }, new Set(['m-88888888'])), null)
  })

  it('writes a time to the second in UTC', () => {
    assert.equal(isoSeconds(Date.parse('2026-12-11T18:02:11.789Z')), '2026-12-11T18:02:11Z')
  })
})
