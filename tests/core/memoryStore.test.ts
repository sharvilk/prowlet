// The notes store over an in-memory folder: adding, listing and removing, the log, the limits, and the files it
// will not overwrite.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { REPO_NOTES_MAX, NOTE_MAX_CHARS, SENTENCES } from '../../src/core/memory.js'
import { notesStore } from '../../src/core/memoryStore.js'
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
    assert.deepEqual(await store.add('acme/api', 'a‮b', 'remember'), {
      ok: false,
      sentence: SENTENCES.hidden,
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
