// `prowlet remember` and `prowlet memory`, end to end through the router with the notes in memory.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { NOTE_MAX_CHARS, REPO_NOTES_MAX, SENTENCES } from '../../src/core/memory.js'
import { PROFILE, commandPorts, notesRig } from '../memoryRig.js'

const CONFIG = '[github]\naccount = "octocat"\n\n[repos."acme/api"]\n'

async function run(ports: ReturnType<typeof commandPorts>['ports'], ...argv: string[]) {
  const out: string[] = []
  const err: string[] = []
  const code = await main(argv, { out: (t) => out.push(t), err: (t) => err.push(t) }, ports, {
    version: '0',
  })
  return { code, out: out.join(''), err: err.join('') }
}

describe('prowlet remember', () => {
  it('keeps a note for a repository on the allow-list and says reviews do not use it yet', async () => {
    const { ports, rig } = commandPorts(CONFIG)
    const result = await run(ports, 'remember', 'Acme/API', 'SQL migrations are applied by hand')
    assert.equal(result.code, 0)
    assert.match(
      result.out,
      /^noted m-[0-9a-f]{8} for acme\/api; the next review of a pull request in it is told about it\n$/,
    )
    assert.ok(rig.files.files.has(`${PROFILE}/repos/acme__api.md`))
    assert.equal(result.err, '')
  })

  it('refuses a repository PRowlet does not watch, writing nothing', async () => {
    const { ports, rig } = commandPorts(CONFIG)
    const result = await run(ports, 'remember', 'acme/web', 'a fact')
    assert.equal(result.code, 2)
    assert.equal(result.err, `prowlet: ${SENTENCES.notWatched('acme/web')}\n`)
    assert.equal(rig.files.writes.length, 0)
  })

  it('covers a repository an owner/* entry watches', async () => {
    const { ports } = commandPorts('[github]\naccount = "octocat"\n\n[repos."acme/*"]\n')
    assert.equal((await run(ports, 'remember', 'acme/web', 'a fact')).code, 0)
  })

  it('prints a usage line for a missing or extra argument and for something that is not a repository', async () => {
    const { ports, rig } = commandPorts(CONFIG)
    for (const args of [
      [],
      ['acme/api'],
      ['acme/api', 'a', 'b'],
      ['acme', 'a fact'],
      ['acme/api#4', 'a fact'],
    ]) {
      const result = await run(ports, 'remember', ...args)
      assert.equal(result.code, 2, args.join(' '))
      assert.equal(result.err, 'prowlet: usage: prowlet remember <owner/repo> "<fact>"\n')
    }
    assert.equal(rig.files.writes.length, 0)
  })

  it('refuses a long note and one with a line break, with exit 1', async () => {
    const { ports, rig } = commandPorts(CONFIG)
    const long = await run(ports, 'remember', 'acme/api', 'x'.repeat(NOTE_MAX_CHARS + 1))
    assert.deepEqual([long.code, long.err], [1, `prowlet: ${SENTENCES.tooLong}\n`])
    const broken = await run(ports, 'remember', 'acme/api', 'one\ntwo')
    assert.deepEqual([broken.code, broken.err], [1, `prowlet: ${SENTENCES.hiddenAt(0x0a, 4)}\n`])
    assert.equal(rig.files.writes.length, 0)
  })

  it('answers with the error code, never its text, when the folder cannot be written', async () => {
    const { ports } = commandPorts(CONFIG)
    const failing = {
      ...ports,
      app: {
        ...ports.app,
        profile: {
          ...ports.app.profile,
          write: () => Promise.reject(Object.assign(new Error('/secret/path'), { code: 'EACCES' })),
        },
      },
    }
    const result = await run(failing, 'remember', 'acme/api', 'a fact')
    assert.equal(result.code, 1)
    assert.equal(result.err, 'prowlet: the notes could not be read or written (EACCES)\n')
  })
})

describe('prowlet memory', () => {
  it('lists the notes with their ids, time, origin and last use', async () => {
    const { ports } = commandPorts(CONFIG)
    await run(ports, 'remember', 'acme/api', 'first fact')
    await run(ports, 'remember', 'acme/api', 'second fact')
    const result = await run(ports, 'memory', 'acme/api')
    assert.equal(result.code, 0)
    const lines = result.out.split('\n')
    assert.equal(lines[0], 'acme/api: 2 notes')
    assert.match(lines[1] ?? '', /^m-[0-9a-f]{8} {2}first fact$/)
    assert.equal(lines[2], '    written 2026-12-11T18:02:11Z · from remember · last used never')
    assert.match(lines[3] ?? '', /^m-[0-9a-f]{8} {2}second fact$/)
  })

  it('shows when a note was last given to a review, and says so when the state database cannot be read', async () => {
    const first = commandPorts(CONFIG)
    const noted = await run(first.ports, 'remember', 'acme/api', 'a fact')
    const id = /noted (m-[0-9a-f]{8})/.exec(noted.out)?.[1] as string
    const T1 = Date.parse('2026-12-12T09:30:00Z')
    const used = commandPorts(CONFIG, first.rig, [
      { noteId: id, lastUsedAt: T1, timesShown: 3, timesSetAside: 0 },
    ])
    const listed = await run(used.ports, 'memory', 'acme/api')
    assert.match(listed.out, / · last used 2026-12-12T09:30:00Z \(3 reviews\)\n$/)
    const one = commandPorts(CONFIG, first.rig, [
      { noteId: id, lastUsedAt: T1, timesShown: 1, timesSetAside: 0 },
    ])
    assert.match((await run(one.ports, 'memory', 'acme/api')).out, /\(1 review\)\n$/)
    const broken = commandPorts(CONFIG, first.rig, 'unreadable')
    const unknown = await run(broken.ports, 'memory', 'acme/api')
    assert.equal(unknown.code, 0)
    assert.match(unknown.out, / · last used unknown \(the state database could not be read\)\n$/)
  })

  it('says never, not unknown, before any state database exists', async () => {
    const first = commandPorts(CONFIG)
    await run(first.ports, 'remember', 'acme/api', 'a fact')
    const result = await run(first.ports, 'memory', 'acme/api')
    assert.equal(result.code, 0)
    assert.match(result.out, / · last used never\n$/)
  })

  it('shows how many findings a note has set aside, and the scope a note was written with', async () => {
    const text =
      'repo: acme/api\n\n## m-3f9a1c20\nfact: has scope\nfrom: remember\nadded: 2026-12-11T18:02:11Z\ncategories: reliability, tests\npaths: src/models/**\n\n## m-11111111\nfact: plain\nfrom: remember\nadded: 2026-12-11T18:02:11Z\n'
    const first = commandPorts(CONFIG, notesRig({ [`${PROFILE}/repos/acme__api.md`]: text }))
    const T1 = Date.parse('2026-12-12T09:30:00Z')
    const used = commandPorts(CONFIG, first.rig, [
      { noteId: 'm-3f9a1c20', lastUsedAt: T1, timesShown: 3, timesSetAside: 2 },
      { noteId: 'm-11111111', lastUsedAt: T1, timesShown: 3, timesSetAside: 1 },
    ])
    const out = (await run(used.ports, 'memory', 'acme/api')).out
    assert.ok(out.includes('(3 reviews) · set aside 2 findings\n'))
    assert.ok(out.includes('(3 reviews) · set aside 1 finding\n'))
    assert.ok(
      out.includes('    may set aside only: categories reliability, tests · paths src/models/**\n'),
    )
    const never = (await run(first.ports, 'memory', 'acme/api')).out
    assert.ok(!never.includes('· set aside'))
  })

  it('says a note whose categories name security is ignored, and leaves it in the file', async () => {
    const text =
      'repo: acme/api\n\n## m-3f9a1c20\nfact: no\nfrom: remember\nadded: 2026-12-11T18:02:11Z\ncategories: security\n'
    const { ports, rig } = commandPorts(
      CONFIG,
      notesRig({ [`${PROFILE}/repos/acme__api.md`]: text }),
    )
    const result = await run(ports, 'memory', 'acme/api')
    assert.ok(
      result.out.includes('ignored: line 3 (names security); it stays in the file as it is\n'),
    )
    assert.equal(rig.files.files.get(`${PROFILE}/repos/acme__api.md`)?.text, text)
  })

  it('says there are none, and lists an unwatched repository without asking for the settings', async () => {
    const { ports } = commandPorts('')
    const result = await run(ports, 'memory', 'acme/web')
    assert.equal(result.code, 0)
    assert.equal(
      result.out,
      'acme/web: no notes; add one with prowlet remember acme/web "<fact>"\n',
    )
  })

  it('reports an entry it ignores, with its line, and leaves the file alone', async () => {
    const text =
      'repo: acme/api\n\n## m-3f9a1c20\nfact: has origin\nfrom: remember\nadded: 2026-12-11T18:02:11Z\n\n## m-11111111\nfact: no origin\nadded: 2026-12-11T18:02:11Z\n'
    const { ports, rig } = commandPorts(
      CONFIG,
      notesRig({ [`${PROFILE}/repos/acme__api.md`]: text }),
    )
    const result = await run(ports, 'memory', 'acme/api')
    assert.equal(result.code, 0)
    assert.ok(result.out.includes('m-3f9a1c20  has origin'))
    assert.ok(
      result.out.includes('ignored: line 8 (no provenance); it stays in the file as it is\n'),
    )
    assert.equal(rig.files.files.get(`${PROFILE}/repos/acme__api.md`)?.text, text)
  })

  it('answers a file that does not parse with its fixed sentence and exit 1', async () => {
    const { ports } = commandPorts(
      CONFIG,
      notesRig({ [`${PROFILE}/repos/acme__api.md`]: '<<<<<<< merge\n' }),
    )
    const result = await run(ports, 'memory', 'acme/api')
    assert.deepEqual(
      [result.code, result.err],
      [1, `prowlet: ${SENTENCES.unreadable('acme__api.md')}\n`],
    )
  })

  it('removes a note by id and says the log keeps its text', async () => {
    const { ports, rig } = commandPorts(CONFIG)
    const added = await run(ports, 'remember', 'acme/api', 'to go')
    const id = /m-[0-9a-f]{8}/.exec(added.out)?.[0] ?? ''
    const removed = await run(ports, 'memory', 'remove', id)
    assert.equal(removed.code, 0)
    assert.equal(
      removed.out,
      `removed ${id} from acme/api; profile/log.md keeps a line with its text\n`,
    )
    assert.ok(!(rig.files.files.get(`${PROFILE}/repos/acme__api.md`)?.text ?? '').includes('to go'))
    assert.ok(
      (rig.files.files.get(`${PROFILE}/log.md`)?.text ?? '').includes(
        `removed ${id} from acme/api`,
      ),
    )
    const again = await run(ports, 'memory', 'remove', id)
    assert.deepEqual(
      [again.code, again.err],
      [1, `prowlet: no note ${id}; see prowlet memory <owner/repo>\n`],
    )
  })

  it('prints the usage line for every command line it does not understand', async () => {
    const { ports } = commandPorts(CONFIG)
    const usageLine = 'prowlet: usage: prowlet memory <owner/repo> | memory remove <id>\n'
    for (const args of [
      [],
      ['remove'],
      ['remove', 'nope'],
      ['remove', 'm-3f9a1c20', 'x'],
      ['acme'],
      ['acme/api', 'x'],
    ]) {
      const result = await run(ports, 'memory', ...args)
      assert.deepEqual([result.code, result.err], [2, usageLine], args.join(' '))
    }
  })
})

describe('refusals through the commands', () => {
  const file = (name: string) => `${PROFILE}/repos/${name}`

  it('refuses an empty note and the fifty-first, exit 1, and writes nothing more', async () => {
    const { ports, rig } = commandPorts(CONFIG)
    const empty = await run(ports, 'remember', 'acme/api', '   ')
    assert.deepEqual([empty.code, empty.err], [1, `prowlet: ${SENTENCES.empty}\n`])
    for (let i = 0; i < REPO_NOTES_MAX; i += 1) {
      assert.equal((await run(ports, 'remember', 'acme/api', `note ${i}`)).code, 0, `note ${i}`)
    }
    const before = rig.files.writes.length
    const over = await run(ports, 'remember', 'acme/api', 'one more')
    assert.deepEqual([over.code, over.err], [1, `prowlet: ${SENTENCES.tooMany('acme/api')}\n`])
    assert.equal(rig.files.writes.length, before)
  })

  it('says a file that does not parse or names another repository cannot be used, on remember', async () => {
    const bad = commandPorts(CONFIG, notesRig({ [file('acme__api.md')]: 'scribbles\n' }))
    const first = await run(bad.ports, 'remember', 'acme/api', 'a fact')
    assert.deepEqual(
      [first.code, first.err],
      [1, `prowlet: ${SENTENCES.unreadable('acme__api.md')}\n`],
    )
    const other = commandPorts(CONFIG, notesRig({ [file('acme__api.md')]: 'repo: acme/web\n' }))
    const second = await run(other.ports, 'remember', 'acme/api', 'a fact')
    assert.deepEqual(
      [second.code, second.err],
      [1, `prowlet: ${SENTENCES.otherRepo('acme__api.md')}\n`],
    )
  })

  it('names the files it could not read when memory remove finds no such note', async () => {
    const { ports } = commandPorts(
      CONFIG,
      notesRig({
        [file('acme__api.md')]: 'scribbles\n',
        [file('acme__web.md')]: 'repo: acme/api\n',
      }),
    )
    const result = await run(ports, 'memory', 'remove', 'm-3f9a1c20')
    assert.equal(result.code, 1)
    assert.equal(
      result.err,
      `prowlet: ${SENTENCES.noSuchNote('m-3f9a1c20', ['acme__api.md', 'acme__web.md'])}\n`,
    )
  })

  it('prints the settings problem and exit 1 for remember with a bad config.toml', async () => {
    const { ports, rig } = commandPorts('[github\n')
    const result = await run(ports, 'remember', 'acme/api', 'a fact')
    assert.equal(result.code, 1)
    assert.match(result.err, /^prowlet: \/home\/test\/\.prowlet\/config\.toml: line 1: /)
    assert.equal(rig.files.writes.length, 0)
  })

  it('lists only the ignored entries when a file has no usable note', async () => {
    const text =
      'repo: acme/api\n\n## m-11111111\nfact: no origin\nfrom:\nadded: 2026-12-11T18:02:11Z\n'
    const { ports } = commandPorts(CONFIG, notesRig({ [file('acme__api.md')]: text }))
    const result = await run(ports, 'memory', 'acme/api')
    assert.equal(result.code, 0)
    assert.equal(
      result.out,
      'acme/api: no notes; add one with prowlet remember acme/api "<fact>"\nignored: line 3 (no provenance); it stays in the file as it is\n',
    )
  })

  it('marks a note whose origin this version does not write, and keeps it', async () => {
    const text =
      'repo: acme/api\n\n## m-11111111\nfact: typed in\nfrom: edited by hand\nadded: 2026-12-11T18:02:11Z\n'
    const { ports } = commandPorts(CONFIG, notesRig({ [file('acme__api.md')]: text }))
    const result = await run(ports, 'memory', 'acme/api')
    assert.ok(
      result.out.includes(
        'from edited by hand (not an origin this version writes) · last used never',
      ),
    )
  })
})

describe('prowlet memory, a file with more notes than a review is given', () => {
  it('says on each note past the newest 50 that a review is not given it', async () => {
    const notes = Array.from(
      { length: REPO_NOTES_MAX + 1 },
      (_, i) =>
        `## m-${String(i).padStart(8, '0')}\nfact: fact ${i}\nfrom: remember\nadded: 2026-12-${i === 0 ? '01' : '02'}T10:00:00Z\n`,
    )
    const { ports } = commandPorts(
      CONFIG,
      notesRig({ [`${PROFILE}/repos/acme__api.md`]: `repo: acme/api\n\n${notes.join('\n')}` }),
    )
    const out = (await run(ports, 'memory', 'acme/api')).out
    const marked = out.split('\n').filter((line) => line.includes('not given to reviews'))
    assert.equal(marked.length, 1)
    assert.ok(marked[0]?.includes('only the newest 50 notes are'))
    assert.ok(out.indexOf('m-00000000') < out.indexOf('not given to reviews'))
  })
})
