// `prowlet reset` on a real temporary state folder (real files, a real SQLite database, the real history port) with
// the service manager, the lock and the terminal faked: what moves and what stays, the pause switch, the lock, the
// service, the failures and the prompt.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { DEFAULT_RETRIES } from '../../src/core/giveUp.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import { watchOnce } from '../../src/core/watcher.js'
import { DEFAULT_WATCH_CONFIG, parseWatchConfig } from '../../src/core/watch-scope.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { INITIAL_WATCH_STATE } from '../../src/core/watch-types.js'
import { nodeHistory } from '../../src/ports/history.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { MIGRATIONS, openWatchStateReadOnly, openWatchStore } from '../../src/ports/watch-store.js'
import { FakeGithub, json } from '../fake-github.js'
import {
  OWNER,
  TEAM_CORE,
  pullJson,
  searchJson,
  teamsJson,
  viewerJson,
} from '../fixtures/github.js'
import { PLIST, UNIT, ran, rig } from '../setup-rig.js'
import type { Options } from '../setup-rig.js'

let folder: string
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'prowlet-reset-'))
})
afterEach(async () => {
  await rm(folder, { recursive: true, force: true })
})

const at = (name: string): string => join(folder, name)
const names = async (path = folder): Promise<string[]> => (await readdir(path)).sort()

const JOB = {
  repo: 'o/n',
  number: 1,
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  baseRef: 'main',
  title: 'old review',
  author: 'a',
  via: 'user' as const,
  state: 'queued' as const,
  source: 'notification' as const,
}
const CHECK = {
  repo: 'o/n',
  number: 1,
  seenUpdatedAt: null,
  verdict: 'accepted' as const,
  reason: null,
  baseline: false,
  checkedAt: 1,
  fingerprint: null,
  detail: null,
}

/** An old state folder: a database with a queued review and (when asked) a pause, its side files, a log, the settings, a clone, the window token. */
async function seedFolder(paused: { at: number } | null = null): Promise<void> {
  const old = await openWatchStore(at('state.db'))
  old.saveCheck(CHECK, JOB)
  if (paused !== null) old.patchState({ paused: true, pausedAt: paused.at })
  old.close()
  await writeFile(at('state.db-wal'), 'wal')
  await writeFile(at('state.db-shm'), 'shm')
  await writeFile(at('prowlet.log'), 'old log\n')
  await writeFile(at('config.toml'), '[github]\naccount = "x"\n')
  await writeFile(at('config.toml.bak'), 'older settings\n')
  await writeFile(at('window-token'), 'token')
  await mkdir(at('clones/o'), { recursive: true })
  await writeFile(at('clones/o/n.git'), 'clone')
}

async function plistOf(): Promise<string> {
  const first = await rig()
  await first.prowlet('service', 'install')
  return first.files.files.get(PLIST)?.text ?? ''
}

/** A rig whose state folder is the temporary one, with the real history port, real databases and a lock that records its use. */
async function machine(
  options: {
    rig?: Options
    answers?: string[]
    interactive?: boolean
    lockHeldBy?: number
    failRename?: number
    openFreshFails?: boolean
    passOnStart?: boolean
  } = {},
) {
  const r = await rig({
    answers: options.answers ?? [],
    interactive: options.interactive ?? false,
    ...options.rig,
  })
  const events: string[] = []
  const paths = {
    folder,
    config: at('config.toml'),
    state: at('state.db'),
    lock: at('prowlet.lock'),
    clones: at('clones'),
    log: at('prowlet.log'),
  }
  let renames = 0
  let lastOpened: WatchStore | undefined
  const history = nodeHistory(paths, {
    rename: (from, to) => {
      renames++
      if (renames === options.failRename) {
        return Promise.reject(Object.assign(new Error('refused'), { code: 'EACCES' }))
      }
      return rename(from, to)
    },
  })
  let opened = 0
  r.ports.app = {
    ...r.ports.app,
    paths,
    history: {
      present: () => history.present(),
      moveAside: (stamp) => {
        events.push('move')
        return history.moveAside(stamp)
      },
    },
    openStore: async () => {
      opened++
      if (options.openFreshFails === true && opened === 1) {
        throw Object.assign(new Error('disk'), { code: 'ENOSPC' })
      }
      const store = await openWatchStore(paths.state)
      const handle: WatchStore = {
        ...store,
        close: () => {
          if (lastOpened === handle) lastOpened = undefined
          store.close()
        },
      }
      lastOpened = handle
      return handle
    },
    openStateReadOnly: () => openWatchStateReadOnly(paths.state),
    lock: {
      inspect: () =>
        Promise.resolve(
          options.lockHeldBy === undefined
            ? { held: false as const }
            : { held: true as const, pid: options.lockHeldBy },
        ),
      acquire: () => {
        if (options.lockHeldBy !== undefined) {
          events.push('lock busy')
          return Promise.resolve({ ok: false as const, heldBy: options.lockHeldBy })
        }
        events.push('lock')
        return Promise.resolve({
          ok: true as const,
          release: () => {
            events.push('unlock')
            return Promise.resolve()
          },
        })
      },
    },
  }
  const run = r.ports.processes.run
  r.ports.processes = {
    run: (file, args, runOptions) => {
      const word = args[0] ?? ''
      if (/^(bootout|bootstrap|stop|start)$/.test(word)) events.push(`${word}`)
      if (word === '--user' && /^(stop|start)$/.test(args[1] ?? '')) events.push(args[1] as string)
      return run(file, args, runOptions)
    },
  }
  const sleep = r.ports.sleeper.sleep
  r.ports.sleeper = {
    sleep: (ms, signal) => {
      if (options.passOnStart !== false) lastOpened?.patchState({ lastPassAt: r.clock.now() + ms })
      return sleep(ms, signal)
    },
  }
  return { ...r, events, paths }
}

async function freshState(): Promise<WatchStore> {
  return openWatchStore(at('state.db'))
}

describe('what moves and what stays', () => {
  it('moves the database, its side files and the log into a private backup folder and keeps everything else', async () => {
    await seedFolder()
    const m = await machine()
    const { code, out, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0, err)
    const backup = at('backups/reset-20261125-210000')
    assert.deepEqual(await names(backup), [
      'prowlet.log',
      'state.db',
      'state.db-shm',
      'state.db-wal',
    ])
    assert.equal(await readFile(join(backup, 'prowlet.log'), 'utf8'), 'old log\n')
    assert.equal((await stat(backup)).mode & 0o777, 0o700)
    // everything that is not history is untouched, byte for byte
    assert.equal(await readFile(at('config.toml'), 'utf8'), '[github]\naccount = "x"\n')
    assert.equal(await readFile(at('config.toml.bak'), 'utf8'), 'older settings\n')
    assert.equal(await readFile(at('window-token'), 'utf8'), 'token')
    assert.equal(await readFile(at('clones/o/n.git'), 'utf8'), 'clone')
    assert.deepEqual(await names(), [
      'backups',
      'clones',
      'config.toml',
      'config.toml.bak',
      'state.db',
      'window-token',
    ])
    assert.ok(out.includes(`moved to   ${backup}/`), out)
    assert.ok(out.includes('nothing; delete that folder by hand'), out)
  })

  it('keeps the old history in the backup: its database still holds the old review', async () => {
    await seedFolder()
    const m = await machine()
    await m.prowlet('reset', '--yes')
    const old = await openWatchStore(at('backups/reset-20261125-210000/state.db'))
    assert.equal(old.listJobs().length, 1)
    old.close()
  })

  it('a second reset in the same second gets its own folder and never overwrites the first', async () => {
    await seedFolder()
    const m = await machine()
    assert.equal((await m.prowlet('reset', '--yes')).code, 0)
    assert.equal((await m.prowlet('reset', '--yes')).code, 0)
    assert.deepEqual(await names(at('backups')), [
      'reset-20261125-210000',
      'reset-20261125-210000-2',
    ])
    const first = await openWatchStore(at('backups/reset-20261125-210000/state.db'))
    assert.equal(first.listJobs().length, 1, 'the first backup still holds the old review')
    first.close()
  })

  it('says so and changes nothing when there is no history yet', async () => {
    const m = await machine()
    const { code, out } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0)
    assert.ok(out.includes('Nothing to reset'), out)
    assert.deepEqual(await names(), [])
  })

  it('refuses an argument it does not know', async () => {
    const m = await machine()
    const { code, err } = await m.prowlet('reset', '--now')
    assert.equal(code, 2)
    assert.equal(err, 'prowlet: usage: prowlet reset [--yes]\n')
  })
})

describe('the fresh database', () => {
  it('opens with every migration and holds no rows', async () => {
    await seedFolder()
    const m = await machine()
    await m.prowlet('reset', '--yes')
    const sqlite = await loadSqlite()
    const db = new sqlite.DatabaseSync(at('state.db'), { readOnly: true })
    try {
      const version = db.prepare('PRAGMA user_version').get() as { user_version: number }
      assert.equal(version.user_version, MIGRATIONS.length)
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[]
      assert.ok(tables.length > 5)
      for (const { name } of tables) {
        const count = db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }
        assert.equal(count.n, 0, `${name} is empty`)
      }
    } finally {
      db.close()
    }
    const store = await freshState()
    assert.deepEqual(store.getState(), INITIAL_WATCH_STATE)
    assert.deepEqual(store.listJobs(), [])
    store.close()
  })
})

describe('the pause switch', () => {
  it('carries a pause over: the fresh database starts paused, from the same moment', async () => {
    await seedFolder({ at: 1_700_000_000_000 })
    const m = await machine()
    const { code, out } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0)
    const store = await freshState()
    assert.equal(store.getState().paused, true)
    assert.equal(store.getState().pausedAt, 1_700_000_000_000)
    store.close()
    assert.ok(out.includes('reviews    paused, as before'), out)
  })

  it('does not pause when reviews were running', async () => {
    await seedFolder()
    const m = await machine()
    const { out } = await m.prowlet('reset', '--yes')
    const store = await freshState()
    assert.equal(store.getState().paused, false)
    assert.equal(store.getState().pausedAt, null)
    store.close()
    assert.ok(out.includes('reviews    not paused'), out)
  })

  it('refuses, moving nothing, when the old database cannot be read to find out', async () => {
    await seedFolder()
    await writeFile(at('state.db'), 'this is not a database')
    const m = await machine()
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('could not be read to find out whether reviews are paused'), err)
    assert.ok(err.includes('so nothing was moved'), err)
    assert.equal(await readFile(at('state.db'), 'utf8'), 'this is not a database')
    assert.ok(!(await names()).includes('backups'))
    assert.ok(m.events.includes('unlock'), 'the lock is released')
  })
})

describe('the first run after a reset', () => {
  it('turns the pull requests already waiting into the backlog and reviews none of them', async () => {
    await seedFolder()
    const m = await machine()
    await m.prowlet('reset', '--yes')
    const gh = new FakeGithub()
    gh.on('/user', json(200, viewerJson()))
    gh.on('/repos/acme/api$', json(200, { default_branch: 'main' }))
    gh.on('/user/teams', json(200, teamsJson([TEAM_CORE])))
    gh.on('/notifications?all=true&per_page=1', json(200, [], { etag: 'W/"v1"' }))
    gh.on('/search/issues', json(200, searchJson([{ number: 1 }, { number: 2 }])))
    gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1 })))
    gh.on('/repos/acme/api/pulls/2', json(200, pullJson({ number: 2 })))
    const parsed = parseWatchConfig({ watch: { allow: 'all' } })
    assert.ok(parsed.ok)
    const store = await freshState()
    const report = await watchOnce({
      http: gh,
      store,
      clock: m.clock,
      config: parsed.config ?? DEFAULT_WATCH_CONFIG,
      retries: DEFAULT_RETRIES,
      limits: NO_LIMITS,
      account: OWNER,
      forgetToken: () => undefined,
    })
    assert.deepEqual(
      report.outcomes.map((o) => `${o.number} ${o.result}`),
      ['1 backlog', '2 backlog'],
    )
    assert.deepEqual(store.listJobs(['queued', 'reviewing']), [])
    assert.equal(store.listJobs(['backlog']).length, 2)
    store.close()
  })
})

describe('the lock', () => {
  it('takes the lock before it moves anything and releases it after the fresh database is made', async () => {
    await seedFolder()
    const m = await machine()
    await m.prowlet('reset', '--yes')
    assert.deepEqual(m.events, ['lock', 'move', 'unlock'])
  })

  it('a PRowlet in a terminal holds it: nothing changes, and the sentence names the process and how to stop it', async () => {
    await seedFolder()
    const m = await machine({ lockHeldBy: 4242 })
    const { code, out, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.equal(out, '')
    assert.ok(err.includes('process 4242'), err)
    assert.ok(err.includes('kill 4242'), err)
    assert.ok(err.includes('nothing was changed'), err)
    assert.ok(!m.events.includes('move'))
    assert.deepEqual(await names(), [
      'clones',
      'config.toml',
      'config.toml.bak',
      'prowlet.log',
      'state.db',
      'state.db-shm',
      'state.db-wal',
      'window-token',
    ])
  })

  it('a foreground holder beside an installed, running service: the service is not stopped either', async () => {
    await seedFolder()
    const m = await machine({
      rig: { files: { [PLIST]: await plistOf() }, loaded: true, servicePid: 900 },
      lockHeldBy: 4242,
    })
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('process 4242'), err)
    assert.ok(!m.calls.some((c) => /bootout|bootstrap/.test(c)), m.calls.join('\n'))
    assert.ok(!m.events.includes('move'))
    assert.ok(await m.files.exists(PLIST))
  })
})

describe('the background service', () => {
  it('on macOS it is stopped, the files move under the lock, and it is started again and waited for', async () => {
    await seedFolder()
    const plist = await plistOf()
    const m = await machine({ rig: { files: { [PLIST]: plist }, loaded: true, servicePid: 900 } })
    const { code, out, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0, err)
    assert.deepEqual(m.events, ['bootout', 'lock', 'move', 'unlock', 'bootstrap'])
    assert.ok(m.calls.includes('launchctl bootout gui/501/dev.prowlet.service'))
    assert.equal(m.files.files.get(PLIST)?.text, plist, 'the startup file is left as it was')
    assert.ok(out.includes('service    The background service was stopped and started again.'), out)
    assert.ok(out.includes('PRowlet is running; its first check is done'), out)
  })

  it('on Linux it goes through systemd', async () => {
    await seedFolder()
    const linux = { platform: 'linux', files: { '/run/systemd/system': '' } }
    const first = await rig(linux)
    await first.prowlet('service', 'install')
    const unit = first.files.files.get(UNIT)?.text ?? ''
    const m = await machine({
      rig: { ...linux, files: { ...linux.files, [UNIT]: unit }, loaded: true, servicePid: 900 },
    })
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0, err)
    assert.deepEqual(m.events, ['stop', 'lock', 'move', 'unlock', 'start'])
    assert.ok(m.calls.includes('systemctl --user stop prowlet.service'))
    assert.ok(m.calls.includes('systemctl --user start prowlet.service'))
  })

  it('a start that fails is reported, with how to start it; the history is reset all the same', async () => {
    await seedFolder()
    const m = await machine({
      rig: {
        files: { [PLIST]: await plistOf() },
        loaded: true,
        servicePid: 900,
        bootstrapResults: [ran(1, '', 'Bootstrap failed: 1')],
      },
    })
    const { code, out, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(out.includes('The background service is stopped'), out)
    assert.ok(out.includes('`prowlet service install` starts it'), out)
    assert.ok(err.includes('the history was reset, but the background service is not running'), err)
    assert.deepEqual(await names(at('backups')), ['reset-20261125-210000'])
  })

  it('a service that does not show life within the wait is reported as not running yet', async () => {
    await seedFolder()
    const m = await machine({
      rig: {
        files: { [PLIST]: await plistOf() },
        loaded: true,
        servicePid: 900,
        heartbeat: { waitMs: 4000, pollMs: 2000 },
      },
      passOnStart: false,
    })
    const { code, out } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(out.includes('has not finished a check yet'), out)
  })

  it('a service that will not stop changes nothing and says to check status', async () => {
    await seedFolder()
    const m = await machine({
      rig: { files: { [PLIST]: await plistOf() }, loaded: true, servicePid: 900 },
    })
    const run = m.ports.processes.run
    m.ports.processes = {
      run: (file, args, options) =>
        args[0] === 'bootout'
          ? Promise.resolve(ran(1, '', 'Boot-out failed'))
          : run(file, args, options),
    }
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('the service could not be stopped'), err)
    assert.ok(err.includes('nothing was moved'), err)
    assert.ok(!m.events.includes('move'))
    assert.ok((await names()).includes('state.db'))
  })

  it('an installed service that is not running is left stopped, and says so', async () => {
    await seedFolder()
    const m = await machine({ rig: { files: { [PLIST]: await plistOf() } } })
    const { code, out } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0)
    assert.ok(!m.calls.some((c) => /bootout|bootstrap/.test(c)))
    assert.ok(out.includes('installed but was not running, and still is not'), out)
  })

  it('with no service installed nothing is stopped or started', async () => {
    await seedFolder()
    const m = await machine()
    const { out } = await m.prowlet('reset', '--yes')
    assert.ok(!m.calls.some((c) => c.startsWith('launchctl')))
    assert.ok(out.includes('No background service is set up here'), out)
  })
})

describe('failures roll back', () => {
  it('a move that fails part-way puts back what moved, restarts the service and says so', async () => {
    await seedFolder()
    const m = await machine({
      rig: { files: { [PLIST]: await plistOf() }, loaded: true, servicePid: 900 },
      failRename: 3,
    })
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('the history could not be moved (EACCES)'), err)
    assert.ok(err.includes('what was moved was put back and nothing changed'), err)
    assert.ok(err.includes('The background service is running again'), err)
    assert.deepEqual(m.events, ['bootout', 'lock', 'move', 'unlock', 'bootstrap'])
    assert.deepEqual(await names(), [
      'backups',
      'clones',
      'config.toml',
      'config.toml.bak',
      'prowlet.log',
      'state.db',
      'state.db-shm',
      'state.db-wal',
      'window-token',
    ])
    const old = await openWatchStore(at('state.db'))
    assert.equal(old.listJobs().length, 1)
    old.close()
  })

  it('a fresh database that cannot be made puts the old history back', async () => {
    await seedFolder({ at: 5 })
    const m = await machine({ openFreshFails: true })
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('a fresh state database could not be made (ENOSPC)'), err)
    assert.ok(err.includes('the old history was put back and nothing changed'), err)
    assert.equal(await readFile(at('prowlet.log'), 'utf8'), 'old log\n')
    const old = await openWatchStore(at('state.db'))
    assert.equal(old.getState().paused, true)
    assert.equal(old.listJobs().length, 1)
    old.close()
    assert.ok(m.events.includes('unlock'))
  })

  it('a lock that cannot be taken at all changes nothing and brings the service back', async () => {
    await seedFolder()
    const m = await machine({
      rig: { files: { [PLIST]: await plistOf() }, loaded: true, servicePid: 900 },
    })
    m.ports.app = {
      ...m.ports.app,
      lock: {
        inspect: () => Promise.resolve({ held: false as const }),
        acquire: () => Promise.reject(Object.assign(new Error('x'), { code: 'EACCES' })),
      },
    }
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('the state folder cannot be written (permission denied)'), err)
    assert.ok(m.calls.some((c) => c.startsWith('launchctl bootstrap')))
    assert.ok((await names()).includes('state.db'))
  })
})

describe('the question', () => {
  const asked = async (answers: string[], interactive = true) => {
    await seedFolder()
    const m = await machine({ answers, interactive })
    const result = await m.prowlet('reset')
    return { m, ...result }
  }
  const moved = async (): Promise<boolean> => (await names()).includes('backups')

  it('tells what moves, where to and what stays, then asks', async () => {
    const { m, out } = await asked(['y'])
    assert.deepEqual(m.terminal.asked, ['Reset? [y/N] '])
    assert.ok(out.includes('moves   state.db, state.db-wal, state.db-shm, prowlet.log'), out)
    assert.ok(out.includes(`from    ${folder}`), out)
    assert.ok(out.includes(`to      ${folder}/backups/reset-20261125-210000/`), out)
    assert.ok(
      out.includes('stays   config.toml and its .bak files, clones/, the window token'),
      out,
    )
  })

  for (const answer of ['y', 'Y', 'yes', ' YES ']) {
    it(`goes ahead on ${JSON.stringify(answer)}`, async () => {
      const { code } = await asked([answer])
      assert.equal(code, 0)
      assert.equal(await moved(), true)
    })
  }

  for (const answer of ['n', 'no', '', 'yep', 'sure', 'y es']) {
    it(`changes nothing on ${JSON.stringify(answer)}`, async () => {
      const { code, out } = await asked([answer])
      assert.equal(code, 0)
      assert.ok(out.includes('Left everything as it was.'), out)
      assert.equal(await moved(), false)
      const store = await freshState()
      assert.equal(store.listJobs().length, 1, 'the old history is still there')
      store.close()
    })
  }

  it('changes nothing when the input ends', async () => {
    const { code } = await asked([])
    assert.equal(code, 0)
    assert.equal(await moved(), false)
  })

  it('stops nothing before the answer: a no touches neither the service nor the lock', async () => {
    await seedFolder()
    const m = await machine({
      answers: ['n'],
      interactive: true,
      rig: { files: { [PLIST]: await plistOf() }, loaded: true, servicePid: 900 },
    })
    await m.prowlet('reset')
    assert.deepEqual(m.events, [])
    assert.ok(!m.calls.some((c) => /bootout|bootstrap/.test(c)))
  })

  it('not at a terminal and without --yes it refuses and says to add --yes', async () => {
    const { code, out, err } = await asked([], false)
    assert.equal(code, 1)
    assert.equal(out, '')
    assert.ok(err.includes('not at a terminal; add --yes'), err)
    assert.equal(await moved(), false)
  })

  it('with --yes it asks nothing, at a terminal or not', async () => {
    for (const interactive of [true, false]) {
      await rm(folder, { recursive: true, force: true })
      await mkdir(folder)
      await seedFolder()
      const m = await machine({ interactive, answers: ['n'] })
      const { code } = await m.prowlet('reset', '--yes')
      assert.equal(code, 0)
      assert.deepEqual(m.terminal.asked, [])
      assert.equal(await moved(), true)
    }
  })
})
