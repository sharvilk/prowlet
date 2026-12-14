// The notes store over an in-memory folder: adding, listing and removing, the log, the limits, and the files it
// will not overwrite.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { REPO_NOTES_MAX, NOTE_MAX_CHARS, SENTENCES } from '../../src/core/memory.js'
import { notesForReview, notesStore } from '../../src/core/memoryStore.js'
import type { ProfilePort } from '../../src/core/ports.js'
import { PROFILE, lcg, notesRig } from '../memoryRig.js'

function build(initial: Record<string, string> = {}) {
  const rig = notesRig(initial)
  const store = notesStore({ profile: rig.profile, clock: rig.clock, rng: lcg() })
  return { ...rig, store }
}

const file = (name: string) => `${PROFILE}/repos/${name}`

describe('adding a note', () => {
  it('writes the repository file and a log line, private to the owner', async () => {
    const { store, files } = build()
    const added = await store.add('acme/api', '  SQL migrations are applied by hand.  ', 'remember')
    assert.ok(added.ok)
    if (!added.ok) return
    const written = files.files.get(file('acme__api.md'))
    assert.ok(written)
    assert.equal(written.mode, 0o600)
    assert.ok(
      written.text.includes(
        `## ${added.note.id}\nfact: SQL migrations are applied by hand.\nfrom: remember\n`,
      ),
    )
    assert.equal(added.note.added, '2026-12-11T18:02:11Z')
    const log = files.files.get(`${PROFILE}/log.md`)?.text ?? ''
    assert.ok(
      log.includes(
        `2026-12-11T18:02:11Z added ${added.note.id} to acme/api (from remember): SQL migrations`,
      ),
    )
    const listed = await store.list('acme/api')
    assert.ok(listed.ok && listed.file.notes.length === 1)
  })

  it('refuses a note that says nothing about where it came from', async () => {
    const { store, files } = build()
    for (const from of ['', '  ']) {
      const result = await store.add('acme/api', 'a fact', from)
      assert.deepEqual(result, { ok: false, sentence: SENTENCES.noProvenance })
    }
    assert.equal(files.writes.length, 0)
  })

  it('refuses a note that is too long, empty or has hidden characters, and writes nothing', async () => {
    const { store, files } = build()
    assert.deepEqual(await store.add('acme/api', 'x'.repeat(NOTE_MAX_CHARS + 1), 'remember'), {
      ok: false,
      sentence: SENTENCES.tooLong,
    })
    assert.deepEqual(await store.add('acme/api', '', 'remember'), {
      ok: false,
      sentence: SENTENCES.empty,
    })
    assert.deepEqual(await store.add('acme/api', 'a\u202Eb', 'remember'), {
      ok: false,
      sentence: SENTENCES.hiddenAt(0x202e, 2),
    })
    assert.equal(files.writes.length, 0)
  })

  it('takes the note of exactly the limit, and refuses the one after the repository has the most', async () => {
    const { store } = build()
    assert.ok((await store.add('acme/api', 'x'.repeat(NOTE_MAX_CHARS), 'remember')).ok)
    for (let i = 1; i < REPO_NOTES_MAX; i += 1) {
      assert.ok((await store.add('acme/api', `note ${i}`, 'remember')).ok, `note ${i}`)
    }
    assert.deepEqual(await store.add('acme/api', 'one more', 'remember'), {
      ok: false,
      sentence: SENTENCES.tooMany('acme/api'),
    })
    assert.ok((await store.add('acme/web', 'another repository is not full', 'remember')).ok)
  })

  it('gives every note its own id, across repositories', async () => {
    const { store } = build()
    const ids = new Set<string>()
    for (const repo of ['acme/api', 'acme/web', 'acme/api']) {
      const added = await store.add(repo, 'a fact', 'remember')
      assert.ok(added.ok)
      if (added.ok) ids.add(added.note.id)
    }
    assert.equal(ids.size, 3)
  })

  it('keeps repositories whose names run together in two files', async () => {
    const { store, files } = build()
    assert.ok((await store.add('a-b/c', 'first', 'remember')).ok)
    assert.ok((await store.add('a/b-c', 'second', 'remember')).ok)
    assert.ok(files.files.has(file('a-b__c.md')))
    assert.ok(files.files.has(file('a__b-c.md')))
    const first = await store.list('a-b/c')
    const second = await store.list('a/b-c')
    assert.ok(first.ok && second.ok)
    if (first.ok && second.ok) {
      assert.deepEqual(
        first.file.notes.map((n) => n.fact),
        ['first'],
      )
      assert.deepEqual(
        second.file.notes.map((n) => n.fact),
        ['second'],
      )
    }
  })

  it('does not write over a file that names another repository', async () => {
    const copied =
      'repo: acme/web\n\n## m-11111111\nfact: kept\nfrom: remember\nadded: 2026-12-11T18:02:11Z\n'
    const { store, files } = build({ [file('acme__api.md')]: copied })
    assert.deepEqual(await store.add('acme/api', 'a fact', 'remember'), {
      ok: false,
      sentence: SENTENCES.otherRepo('acme__api.md'),
    })
    assert.deepEqual(await store.list('acme/api'), {
      ok: false,
      sentence: SENTENCES.otherRepo('acme__api.md'),
    })
    assert.equal(files.files.get(file('acme__api.md'))?.text, copied)
  })

  it('does not write over a file that does not parse', async () => {
    const { store, files } = build({ [file('acme__api.md')]: 'my own scribbles\n' })
    assert.deepEqual(await store.add('acme/api', 'a fact', 'remember'), {
      ok: false,
      sentence: SENTENCES.unreadable('acme__api.md'),
    })
    assert.equal(files.files.get(file('acme__api.md'))?.text, 'my own scribbles\n')
  })

  it('writes an entry it cannot use back as it found it', async () => {
    const odd = '## m-22222222\nfact: no origin\nadded: 2026-12-11T18:02:11Z'
    const { store, files } = build({ [file('acme__api.md')]: `repo: acme/api\n\n${odd}\n` })
    assert.ok((await store.add('acme/api', 'a fact', 'remember')).ok)
    assert.ok(files.files.get(file('acme__api.md'))?.text.endsWith(`${odd}\n`))
  })
})

describe('removing a note', () => {
  it('takes it out of its file and keeps a line in the log with the text and the time', async () => {
    const { store, files, clock } = build()
    const added = await store.add('acme/api', 'to be removed', 'remember')
    const kept = await store.add('acme/api', 'to stay', 'remember')
    assert.ok(added.ok && kept.ok)
    if (!added.ok || !kept.ok) return
    clock.set(Date.parse('2026-12-12T09:00:00Z'))
    const removed = await store.remove(added.note.id)
    assert.ok(removed.ok)
    const listed = await store.list('acme/api')
    assert.ok(listed.ok)
    if (listed.ok)
      assert.deepEqual(
        listed.file.notes.map((n) => n.id),
        [kept.note.id],
      )
    assert.ok(!(files.files.get(file('acme__api.md'))?.text ?? '').includes('to be removed'))
    const log = files.files.get(`${PROFILE}/log.md`)?.text ?? ''
    assert.ok(
      log.includes(
        `- 2026-12-12T09:00:00Z removed ${added.note.id} from acme/api (written 2026-12-11T18:02:11Z, from remember): to be removed`,
      ),
    )
  })

  it('finds a note in any repository, and says so for an id nobody has', async () => {
    const { store } = build()
    const web = await store.add('acme/web', 'in web', 'remember')
    await store.add('acme/api', 'in api', 'remember')
    assert.ok(web.ok)
    if (web.ok) assert.equal((await store.remove(web.note.id)).ok, true)
    const missing = await store.remove('m-ffffffff')
    assert.deepEqual(missing, {
      ok: false,
      sentence: 'no note m-ffffffff; see prowlet memory <owner/repo>',
    })
  })
})

const note = (id: string, fact = 'a fact') =>
  `## ${id}\nfact: ${fact}\nfrom: remember\nadded: 2026-12-11T18:02:11Z\n`
const repoFile = (repo: string, ...blocks: string[]) => `repo: ${repo}\n\n${blocks.join('\n')}`

describe('ids across repositories', () => {
  it('never reuses an id that another repository file holds', async () => {
    const web = repoFile('acme/web', note('m-88888888'))
    const draws = [...Array(8).fill(0.5), ...Array(8).fill(0.25)]
    const rig = notesRig({ [file('acme__web.md')]: web })
    let i = 0
    const store = notesStore({
      profile: rig.profile,
      clock: rig.clock,
      rng: { next: () => draws[Math.min(i++, draws.length - 1)] as number },
    })
    const added = await store.add('acme/api', 'a fact', 'remember')
    assert.ok(added.ok)
    if (added.ok) assert.equal(added.note.id, 'm-44444444')
  })

  it('says no free id was made, and writes nothing, when every draw is taken', async () => {
    const rig = notesRig({ [file('acme__web.md')]: repoFile('acme/web', note('m-88888888')) })
    const store = notesStore({ profile: rig.profile, clock: rig.clock, rng: { next: () => 0.5 } })
    assert.deepEqual(await store.add('acme/api', 'a fact', 'remember'), {
      ok: false,
      sentence: SENTENCES.noFreeId,
    })
    assert.equal(rig.files.writes.length, 0)
  })
})

describe('what a change writes first', () => {
  it('stores nothing when the log cannot be written, so a retry makes no second copy', async () => {
    const rig = notesRig()
    const failing: ProfilePort = {
      ...rig.profile,
      append: () => Promise.reject(Object.assign(new Error('x'), { code: 'ENOSPC' })),
    }
    const store = notesStore({ profile: failing, clock: rig.clock, rng: lcg() })
    await assert.rejects(store.add('acme/api', 'a fact', 'remember'), { code: 'ENOSPC' })
    assert.equal(rig.files.files.has(file('acme__api.md')), false)
  })

  it('refuses an origin the program does not write', async () => {
    const { store, files } = build()
    for (const from of ['edited by hand', 'remembered', 'x']) {
      assert.deepEqual(await store.add('acme/api', 'a fact', from), {
        ok: false,
        sentence: SENTENCES.noProvenance,
      })
    }
    assert.equal(files.writes.length, 0)
  })

  it('appends to the log without rewriting what is there', async () => {
    const { store, files } = build({ [`${PROFILE}/log.md`]: '- earlier line\n' })
    await store.add('acme/api', 'a fact', 'remember')
    assert.ok(
      (files.files.get(`${PROFILE}/log.md`)?.text ?? '').startsWith(
        '- earlier line\n- 2026-12-11T18:02:11Z added ',
      ),
    )
    assert.deepEqual(
      files.writes.map((w) => w.path).filter((p) => p.endsWith('log.md')),
      [`${PROFILE}/log.md`],
    )
  })
})

describe('removing from files that cannot be used', () => {
  it('does not take an id out of a file whose header names another repository', async () => {
    const misnamed = repoFile('acme/web', note('m-11111111'))
    const proper = repoFile('acme/web', note('m-22222222'))
    const { store, files } = build({
      [file('acme__api.md')]: misnamed,
      [file('acme__web.md')]: proper,
    })
    const result = await store.remove('m-11111111')
    assert.deepEqual(result, {
      ok: false,
      sentence: SENTENCES.noSuchNote('m-11111111', ['acme__api.md']),
    })
    assert.equal(files.files.get(file('acme__api.md'))?.text, misnamed)
    assert.equal(files.files.get(file('acme__web.md'))?.text, proper)
    assert.equal(files.files.has(`${PROFILE}/log.md`), false)
  })

  it('names the files it could not read when the id is nowhere else', async () => {
    const { store } = build({
      [file('acme__api.md')]: 'scribbles about m-11111111\n',
      [file('acme__web.md')]: repoFile('acme/web', note('m-22222222')),
    })
    const result = await store.remove('m-11111111')
    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.sentence, /\(could not be read: acme__api\.md\)$/)
  })

  it('still finds an id in a good file next to a bad one', async () => {
    const { store } = build({
      [file('acme__api.md')]: 'scribbles\n',
      [file('acme__web.md')]: repoFile('acme/web', note('m-22222222')),
    })
    assert.equal((await store.remove('m-22222222')).ok, true)
  })

  it('writes the ignored entries of a file back with their text when it removes a note', async () => {
    const ignored = '## m-33333333\nfact: no origin\nadded: 2026-12-11T18:02:11Z'
    const { store, files } = build({
      [file('acme__api.md')]: `${repoFile('acme/api', note('m-11111111'))}\n${ignored}\n`,
    })
    assert.equal((await store.remove('m-11111111')).ok, true)
    assert.equal(files.files.get(file('acme__api.md'))?.text, `repo: acme/api\n\n${ignored}\n`)
  })

  it('refuses an id two files hold, and changes neither', async () => {
    const one = repoFile('acme/api', note('m-11111111'))
    const two = repoFile('acme/web', note('m-11111111'))
    const { store, files } = build({ [file('acme__api.md')]: one, [file('acme__web.md')]: two })
    const result = await store.remove('m-11111111')
    assert.deepEqual(result, {
      ok: false,
      sentence: SENTENCES.ambiguousId('m-11111111', ['acme__api.md', 'acme__web.md']),
    })
    assert.equal(files.files.get(file('acme__api.md'))?.text, one)
    assert.equal(files.files.get(file('acme__web.md'))?.text, two)
  })
})

describe('entries in repos/ that are not note files', () => {
  it('skips a name that is not a repository file and one the port cannot read as a file', async () => {
    const rig = notesRig({ [file('acme__web.md')]: repoFile('acme/web', note('m-22222222')) })
    const stray: ProfilePort = {
      ...rig.profile,
      list: async (folder) => [...(await rig.profile.list(folder)), '.editor-swap', 'a__b.md'],
      read: (name) =>
        name.endsWith('a__b.md')
          ? Promise.reject(Object.assign(new Error('x'), { code: 'ENOTFILE' }))
          : rig.profile.read(name),
    }
    const store = notesStore({ profile: stray, clock: rig.clock, rng: lcg() })
    assert.ok((await store.add('acme/api', 'a fact', 'remember')).ok)
    assert.equal((await store.remove('m-22222222')).ok, true)
    const missing = await store.remove('m-99999999')
    assert.equal(missing.ok === false && missing.sentence.includes('a__b.md'), true)
  })
})

describe('one bad file does not stop the others', () => {
  const denied = Object.assign(new Error('x'), { code: 'EACCES' })
  const readOnly = (rig: ReturnType<typeof notesRig>, bad: string): ProfilePort => ({
    ...rig.profile,
    read: (name) => (name.endsWith(bad) ? Promise.reject(denied) : rig.profile.read(name)),
  })

  it('still stores a note for one repository while another repository file cannot be read', async () => {
    const rig = notesRig({ [file('acme__web.md')]: repoFile('acme/web', note('m-22222222')) })
    const store = notesStore({
      profile: readOnly(rig, 'acme__web.md'),
      clock: rig.clock,
      rng: lcg(),
    })
    assert.ok((await store.add('acme/api', 'a fact', 'remember')).ok)
  })

  it('names the file it could not read when memory remove finds no such note', async () => {
    const rig = notesRig({ [file('acme__web.md')]: repoFile('acme/web', note('m-22222222')) })
    const store = notesStore({
      profile: readOnly(rig, 'acme__web.md'),
      clock: rig.clock,
      rng: lcg(),
    })
    assert.deepEqual(await store.remove('m-22222222'), {
      ok: false,
      sentence: SENTENCES.noSuchNote('m-22222222', ['acme__web.md']),
    })
  })

  it('is an error, not "no notes", when the folder itself cannot be read', async () => {
    const rig = notesRig()
    const store = notesStore({
      profile: { ...rig.profile, list: () => Promise.reject(denied) },
      clock: rig.clock,
      rng: lcg(),
    })
    await assert.rejects(store.add('acme/api', 'a fact', 'remember'), { code: 'EACCES' })
    await assert.rejects(store.remove('m-22222222'), { code: 'EACCES' })
  })

  it('answers an own file that cannot be read for a content reason with that reason, and does not touch it', async () => {
    const rig = notesRig({ [file('acme__api.md')]: 'x' })
    const bad = (code: string): ProfilePort => ({
      ...rig.profile,
      read: () => Promise.reject(Object.assign(new Error('x'), { code })),
    })
    for (const [code, why] of [
      ['EBADUTF8', 'it is not valid UTF-8'],
      ['ENOTFILE', 'it is not a plain file'],
      ['EMLINK', 'it has more than one hard link'],
    ]) {
      const store = notesStore({ profile: bad(code as string), clock: rig.clock, rng: lcg() })
      assert.deepEqual(await store.add('acme/api', 'a fact', 'remember'), {
        ok: false,
        sentence: SENTENCES.unreadable('acme__api.md', why as string),
      })
    }
    assert.equal(rig.files.writes.length, 0)
  })

  it('does not take an id out of a file named in another case, and reports no change', async () => {
    const text = repoFile('acme/api', note('m-11111111'))
    const { store, files } = build({ [file('Acme__API.md')]: text })
    assert.deepEqual(await store.remove('m-11111111'), {
      ok: false,
      sentence: SENTENCES.noSuchNote('m-11111111', ['Acme__API.md']),
    })
    assert.equal(files.files.get(file('Acme__API.md'))?.text, text)
    assert.equal(files.files.has(file('acme__api.md')), false)
    assert.equal(files.files.has(`${PROFILE}/log.md`), false)
  })
})

describe('the notes a review is given', () => {
  const NOTE = '## m-3f9a1c20\nfact: x\nfrom: remember\nadded: 2026-12-11T18:02:11Z\n'

  it('come with the repository the file itself names, as the review will check them against', async () => {
    const { profile } = build({ [file('acme__api.md')]: `repo: Acme/API\n\n${NOTE}` })
    const given = await notesForReview(profile, 'acme/api')
    assert.ok(given.ok)
    if (!given.ok) return
    assert.equal(given.repo, 'acme/api')
    assert.equal(given.notes.length, 1)
  })

  it('are not given at all from a file that names another repository', async () => {
    const { profile } = build({ [file('acme__api.md')]: `repo: acme/web\n\n${NOTE}` })
    assert.deepEqual(await notesForReview(profile, 'acme/api'), { ok: false })
  })
})
