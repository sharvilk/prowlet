import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { CarryError, MoveAsideError, nodeHistory } from '../../src/ports/history.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { MIGRATIONS, openWatchStore } from '../../src/ports/watch-store.js'

let dir: string
const paths = () => ({
  folder: dir,
  state: join(dir, 'state.db'),
  log: join(dir, 'prowlet.log'),
})

async function populate(names: readonly string[]): Promise<void> {
  for (const name of names) await writeFile(join(dir, name), `old ${name}`)
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-history-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('what counts as history', () => {
  it('lists the history files that exist, and nothing else', async () => {
    await populate(['state.db', 'state.db-wal', 'prowlet.log', 'config.toml', 'window-token'])
    assert.deepEqual(await nodeHistory(paths()).present(), [
      'state.db',
      'state.db-wal',
      'prowlet.log',
    ])
  })
})

describe('moving the history aside', () => {
  it('moves the log’s newest part with the log, and present() names it', async () => {
    await populate(['state.db', 'prowlet.log', 'prowlet.log.1', 'config.toml'])
    assert.deepEqual(await nodeHistory(paths()).present(), [
      'state.db',
      'prowlet.log',
      'prowlet.log.1',
    ])
    const moved = await nodeHistory(paths()).moveAside('20261210-101500')
    assert.deepEqual(moved.moved, ['state.db', 'prowlet.log', 'prowlet.log.1'])
    assert.deepEqual((await readdir(dir)).sort(), ['backups', 'config.toml'])
  })

  it('moves the history files into a private backup folder and leaves everything else', async () => {
    await populate([
      'state.db',
      'state.db-wal',
      'state.db-shm',
      'prowlet.log',
      'config.toml',
      'config.toml.bak',
      'window-token',
    ])
    const moved = await nodeHistory(paths()).moveAside('20261210-101500')
    assert.equal(moved.folder, join(dir, 'backups', 'reset-20261210-101500'))
    assert.deepEqual(moved.moved, ['state.db', 'state.db-wal', 'state.db-shm', 'prowlet.log'])
    assert.deepEqual((await readdir(moved.folder)).sort(), [
      'manifest.txt',
      'prowlet.log',
      'state.db',
      'state.db-shm',
      'state.db-wal',
    ])
    assert.equal(await readFile(join(moved.folder, 'state.db'), 'utf8'), 'old state.db')
    assert.deepEqual((await readdir(dir)).sort(), [
      'backups',
      'config.toml',
      'config.toml.bak',
      'window-token',
    ])
    assert.equal((await stat(moved.folder)).mode & 0o777, 0o700)
    assert.equal((await stat(join(dir, 'backups'))).mode & 0o777, 0o700)
  })

  it('leaves the notes folder where it is', async () => {
    await populate(['state.db'])
    await mkdir(join(dir, 'profile', 'repos'), { recursive: true })
    await writeFile(join(dir, 'profile', 'repos', 'acme__api.md'), 'repo: acme/api\n')
    await nodeHistory(paths()).moveAside('s')
    assert.equal(
      await readFile(join(dir, 'profile', 'repos', 'acme__api.md'), 'utf8'),
      'repo: acme/api\n',
    )
  })

  it('moves only the files that are there', async () => {
    await populate(['state.db', 'config.toml'])
    const moved = await nodeHistory(paths()).moveAside('s')
    assert.deepEqual(moved.moved, ['state.db'])
    assert.deepEqual((await readdir(moved.folder)).sort(), ['manifest.txt', 'state.db'])
  })

  it('makes the folder private whatever the umask says', async () => {
    await populate(['state.db'])
    const old = process.umask(0o077)
    try {
      const moved = await nodeHistory(paths()).moveAside('s')
      assert.equal((await stat(moved.folder)).mode & 0o777, 0o700)
    } finally {
      process.umask(old)
    }
  })

  it('never reuses a backup folder: a second reset in the same second gets a suffix', async () => {
    const history = nodeHistory(paths())
    await populate(['state.db'])
    const first = await history.moveAside('20261210-101500')
    await populate(['state.db'])
    const second = await history.moveAside('20261210-101500')
    await populate(['state.db'])
    const third = await history.moveAside('20261210-101500')
    assert.deepEqual(
      [first.folder, second.folder, third.folder].map((f) => f.slice(dir.length)),
      [
        '/backups/reset-20261210-101500',
        '/backups/reset-20261210-101500-2',
        '/backups/reset-20261210-101500-3',
      ],
    )
    for (const moved of [first, second, third]) {
      assert.equal(await readFile(join(moved.folder, 'state.db'), 'utf8'), 'old state.db')
    }
  })

  it('puts back what was moved when a later move fails, and says so', async () => {
    await populate(['state.db', 'state.db-wal', 'prowlet.log'])
    let calls = 0
    const history = nodeHistory(paths(), {
      rename: (from, to) => {
        calls++
        if (calls === 3) return Promise.reject(Object.assign(new Error('x'), { code: 'EACCES' }))
        return rename(from, to)
      },
    })
    await assert.rejects(history.moveAside('s'), (error: unknown) => {
      assert.ok(error instanceof MoveAsideError)
      assert.equal(error.code, 'EACCES')
      assert.equal(error.restored, true)
      return true
    })
    assert.deepEqual((await readdir(dir)).sort(), [
      'backups',
      'prowlet.log',
      'state.db',
      'state.db-wal',
    ])
    assert.equal(await readFile(join(dir, 'state.db'), 'utf8'), 'old state.db')
    assert.deepEqual(await readdir(join(dir, 'backups')), [], 'the empty backup folder is not left')
  })

  it('a failed move leaves a file it never moved exactly where it was', async () => {
    await populate(['state.db', 'state.db-wal', 'state.db-shm'])
    let calls = 0
    const history = nodeHistory(paths(), {
      rename: (from, to) => {
        calls++
        if (calls === 3) return Promise.reject(Object.assign(new Error('x'), { code: 'EACCES' }))
        return rename(from, to)
      },
    })
    await assert.rejects(history.moveAside('s'))
    assert.equal(await readFile(join(dir, 'state.db-shm'), 'utf8'), 'old state.db-shm')
    assert.equal(await readFile(join(dir, 'state.db-wal'), 'utf8'), 'old state.db-wal')
  })

  it('says when what was moved could not all be put back', async () => {
    await populate(['state.db', 'prowlet.log'])
    let calls = 0
    const history = nodeHistory(paths(), {
      rename: (from, to) => {
        calls++
        if (calls >= 2) return Promise.reject(Object.assign(new Error('x'), { code: 'EIO' }))
        return rename(from, to)
      },
    })
    await assert.rejects(history.moveAside('s'), (error: unknown) => {
      assert.ok(error instanceof MoveAsideError)
      assert.equal(error.restored, false)
      assert.deepEqual(error.left, ['state.db'])
      assert.equal(error.folder, join(dir, 'backups', 'reset-s'))
      return true
    })
    assert.match(
      await readFile(join(dir, 'backups', 'reset-s', 'manifest.txt'), 'utf8'),
      /rolled back only in part[^]*state\.db/,
    )
    assert.equal(
      await readFile(join(dir, 'backups', 'reset-s', 'state.db'), 'utf8'),
      'old state.db',
    )
  })

  it('undo removes a fresh database made since and puts the old one back', async () => {
    await populate(['state.db', 'state.db-wal', 'prowlet.log'])
    const moved = await nodeHistory(paths()).moveAside('s')
    await writeFile(join(dir, 'state.db'), 'fresh')
    await writeFile(join(dir, 'state.db-shm'), 'fresh')
    assert.deepEqual(await moved.undo(), [])
    assert.equal(await readFile(join(dir, 'state.db'), 'utf8'), 'old state.db')
    assert.equal(await readFile(join(dir, 'state.db-wal'), 'utf8'), 'old state.db-wal')
    assert.equal(await readFile(join(dir, 'prowlet.log'), 'utf8'), 'old prowlet.log')
    assert.deepEqual((await readdir(dir)).sort(), [
      'backups',
      'prowlet.log',
      'state.db',
      'state.db-wal',
    ])
  })
})

describe('the old database is never left open', () => {
  const real = async (path: string): Promise<void> => {
    const store = await openWatchStore(path)
    store.close()
  }

  it('a database from a newer PRowlet is refused and leaves no handle: its -wal and -shm are gone', async () => {
    await real(join(dir, 'state.db'))
    const sqlite = await loadSqlite()
    const db = new sqlite.DatabaseSync(join(dir, 'state.db'))
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`)
    db.close()
    const old = await nodeHistory(paths()).readOld(() => undefined)
    assert.equal(old.kind, 'unreadable')
    assert.ok(old.kind === 'unreadable' && old.why === 'newer')
    assert.ok(
      !(await readdir(dir)).some((n) => n.endsWith('-wal') || n.endsWith('-shm')),
      String(await readdir(dir)),
    )
  })

  it('openWatchStore itself closes its handle when the migration refuses', async () => {
    await real(join(dir, 'state.db'))
    const sqlite = await loadSqlite()
    const db = new sqlite.DatabaseSync(join(dir, 'state.db'))
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`)
    db.close()
    await assert.rejects(openWatchStore(join(dir, 'state.db')), /newer PRowlet/)
    assert.ok(
      !(await readdir(dir)).some((n) => n.endsWith('-wal') || n.endsWith('-shm')),
      String(await readdir(dir)),
    )
  })

  it('the checkpoint empties the log even while another connection keeps the database open', async () => {
    const path = join(dir, 'state.db')
    const sqlite = await loadSqlite()
    const first = await openWatchStore(path)
    const other = new sqlite.DatabaseSync(path) // keeps the database open, so closing the store is not the last close
    other.exec('PRAGMA busy_timeout = 1000')
    other.prepare('SELECT count(*) AS n FROM jobs').get() // attaches it to the log
    first.pinRepository('a/b', '1', 1)
    first.close()
    try {
      assert.ok((await stat(join(dir, 'state.db-wal'))).size > 0, 'the log holds the write')
      const old = await nodeHistory(paths()).readOld(() => undefined)
      assert.equal(old.kind, 'read')
      assert.equal((await stat(join(dir, 'state.db-wal'))).size, 0)
    } finally {
      other.close()
    }
  })

  it('the history put aside holds no pass a big review had kept', async () => {
    const path = join(dir, 'state.db')
    const first = await openWatchStore(path)
    first.saveKeptPass('a/b', 1, {
      hash: 'h',
      pass: 'correctness',
      commit: 'c'.repeat(40),
      costUsd: 1,
      body: '{}',
      createdAt: 1,
    })
    first.close()
    assert.equal((await nodeHistory(paths()).readOld(() => undefined)).kind, 'read')
    const after = await openWatchStore(path)
    assert.equal(after.findKeptPass('a/b', 1, 'h'), null)
    after.close()
  })

  it('a copy that does not come to the approvals counted is refused, and nothing it wrote stays', async () => {
    const path = join(dir, 'state.db')
    await real(path)
    await assert.rejects(
      nodeHistory(paths()).carryOver({
        parts: [
          {
            table: 'repo_pins',
            columns: ['repo', 'repository_id', 'pinned_at'],
            rows: [['a/b', '1', 1]],
            pull: null,
          },
        ],
        pulls: [{ repo: 'acme/api', number: 1, approved: 1, requests: 0, watchesApproval: true }],
      }),
      (error: unknown) => {
        assert.ok(error instanceof CarryError)
        assert.equal(error.code, 'MISMATCH')
        assert.equal(error.pull, 'acme/api#1')
        return true
      },
    )
    const store = await openWatchStore(path)
    assert.deepEqual(store.listPins(), [])
    store.close()
  })
})
