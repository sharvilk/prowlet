// PRowlet's history for `prowlet reset`: reading what the old database says (under the lock, after a checkpoint), moving
// the history aside, and copying what must keep working into the fresh database. Nothing is deleted. Anything else in
// the state folder (the settings, the clones, the window token) is never named here, so it is never touched.
//
//   readOld   state.db ─► opened read-write (its migrations run, so the old and the new schema agree) ─► the owner's
//                         switches and the standing approvals read ─► WAL checkpoint (TRUNCATE) ─► closed, which
//                         removes the -wal and -shm files
//   moveAside state.db, state.db-wal, state.db-shm, prowlet.log, prowlet.log.1   (each only if present)
//                         │  a manifest first, then one rename each, in this order
//                         ▼
//             <state folder>/backups/reset-YYYYMMDD-HHMMSS[-2, -3 ...]/     mode 0700, made fresh, never reused
//   carryOver the standing approvals' rows, the live requests' rows (with the review record of the job that wrote each
//             and the live dismissals of its pull request) and the repository pins, copied from the backup's database
//             into the fresh one in one transaction
//
// When a rename fails part-way, what was already moved is moved back before the call rejects; `left` on the error lists
// what could not be put back. `undo` on a finished move does the same later (the fresh database failed to open): whatever
// now sits at the original names is removed first, because that is only what the failed attempt made.

import { chmod, lstat, mkdir, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import type {
  CarriedSwitches,
  CarryData,
  CarryPart,
  HistoryPort,
  MovedAside,
  OldHistory,
  UnrecordedApproval,
} from '../core/ports.js'
import type { WatchStore } from '../core/watch-ports.js'
import { loadSqlite } from './sqlite.js'
import { openWatchStore } from './watch-store.js'

export const BACKUPS_FOLDER = 'backups'
export const MANIFEST_NAME = 'manifest.txt'
const FOLDER_MODE = 0o700
const MAX_SUFFIX = 1000

/** A move that failed; `left` names the files that could not be put back (empty when everything is back). */
export class MoveAsideError extends Error {
  readonly left: readonly string[]
  readonly code: string
  readonly folder: string
  /** How many files had been moved when it failed (0: the failure came before the first). */
  readonly movedCount: number
  constructor(code: string, left: readonly string[], folder: string, movedCount: number) {
    super(`the history could not be moved (${code})`)
    this.name = 'MoveAsideError'
    this.code = code
    this.left = left
    this.folder = folder
    this.movedCount = movedCount
  }
  get restored(): boolean {
    return this.left.length === 0
  }
}

/** A history file or the backups folder is a symbolic link: reset never moves a link as if it were the file. */
export class MoveRefusedError extends Error {
  readonly path: string
  constructor(path: string) {
    super('a history path is a symbolic link')
    this.name = 'MoveRefusedError'
    this.path = path
  }
}

/** The standing approvals' rows or the pins could not be copied whole; `pull` names the pull request when one was being copied. */
export class CarryError extends Error {
  readonly code: string
  readonly pull: string | null
  constructor(code: string, pull: string | null) {
    super(`the approvals could not be copied (${code})`)
    this.name = 'CarryError'
    this.code = code
    this.pull = pull
  }
}

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? 'unknown'

/** SQLite's primary result code of a failure, from `errcode` or from the store's `sqlite-<n>` code. */
function sqliteCode(error: unknown): number | undefined {
  const e = error as { errcode?: unknown; code?: unknown }
  if (typeof e.errcode === 'number') return e.errcode & 0xff
  const m = typeof e.code === 'string' ? /^sqlite-(\d+)$/.exec(e.code) : null
  return m === null ? undefined : Number(m[1]) & 0xff
}

/** SQLITE_CORRUPT and SQLITE_NOTADB: the file is damaged, which is what a reset is for. Busy, permission and I/O errors are not. */
const isDamage = (error: unknown): boolean => [11, 26].includes(sqliteCode(error) ?? -1)

const describe = (error: unknown): string => {
  const code = sqliteCode(error)
  return code === undefined ? codeOf(error) : `sqlite-${code}`
}

type Step = Extract<OldHistory, { kind: 'failed' }>['step']

/** A failure while reading the old database: damage goes the unreadable way, anything else refuses. */
function failure(step: Step, error: unknown): OldHistory {
  return isDamage(error)
    ? { kind: 'unreadable', why: 'corrupt', code: describe(error) }
    : { kind: 'failed', step, code: describe(error) }
}

async function kindOf(path: string): Promise<'missing' | 'link' | 'other'> {
  try {
    return (await lstat(path)).isSymbolicLink() ? 'link' : 'other'
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return 'missing'
    throw error
  }
}

/** Makes `<parent>/<name>`, or `<name>-2`, `-3` ... when that exists; mode 0700. Returns its path. */
async function freshFolder(parent: string, name: string): Promise<string> {
  await mkdir(parent, { recursive: true, mode: FOLDER_MODE })
  await chmod(parent, FOLDER_MODE)
  for (let n = 1; n <= MAX_SUFFIX; n++) {
    const path = join(parent, n === 1 ? name : `${name}-${n}`)
    try {
      await mkdir(path, { mode: FOLDER_MODE })
      await chmod(path, FOLDER_MODE)
      return path
    } catch (error) {
      if (codeOf(error) !== 'EEXIST') throw error
    }
  }
  throw Object.assign(new Error('no free backup folder name'), { code: 'EEXIST' })
}

/**
 * An approval hold the service treats as an approval that may already be on GitHub: an approval write it could not
 * confirm, or a held Comment whose head already has an approval record (an attempt that died after the record and before
 * the outcome).
 */
const LIVE_HOLD = `(kind = 'unconfirmed' OR (kind = 'held' AND EXISTS (
  SELECT 1 FROM approval_log l WHERE l.repo = approval_holds.repo AND l.number = approval_holds.number AND l.head_sha = approval_holds.head_sha)))`

/**
 * The pull requests with a standing approval: an approved outcome not yet settled, or an approval hold that may be live.
 * This is a second copy, in SQL, of what the head-move pass watches (`outcomeStands` and `holdMayBeLive` in
 * `core/approvalHolds.ts`); a test runs both over the same rows so they cannot drift apart. Change one, change the other.
 */
const APPROVALS_STANDING = `SELECT repo, number FROM jobs WHERE outcome = 'approved' AND approval_settled_at IS NULL AND outcome_forgotten_at IS NULL
  UNION ALL
  SELECT repo, number FROM approval_holds WHERE settled_at IS NULL AND ${LIVE_HOLD}`

/** A request for changes of PRowlet's own that is live: its ledger row is `writing` or `standing` (`requestStands` in `core/changeRequests.ts` says the same). */
const LIVE_REQUEST = `state IN ('writing', 'standing')`

/** The pull requests with a standing approval or a live request for changes: everything a reset keeps watching. */
export const STANDING_SQL = `SELECT DISTINCT repo, number FROM (
  ${APPROVALS_STANDING}
  UNION ALL
  SELECT repo, number FROM change_requests WHERE ${LIVE_REQUEST}
) ORDER BY repo, number`

const APPROVAL_PULL_SQL = `SELECT count(*) AS n FROM (${APPROVALS_STANDING}) WHERE lower(repo) = lower(?) AND number = ?`
const REQUEST_PULL_SQL = `SELECT count(*) AS n FROM change_requests WHERE ${LIVE_REQUEST} AND lower(repo) = lower(?) AND number = ?`

const OPEN_APPROVED_SQL = `SELECT count(*) AS n FROM jobs WHERE outcome = 'approved' AND approval_settled_at IS NULL
  AND outcome_forgotten_at IS NULL AND lower(repo) = lower(?) AND number = ?`

type Db = {
  exec(sql: string): void
  prepare(sql: string): {
    all(...p: unknown[]): unknown[]
    get(...p: unknown[]): unknown
    run(...p: unknown[]): unknown
  }
  close(): void
}
type Row = Record<string, unknown>

function columnsOf(db: Db, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((r) => r['name'] as string)
}

/** The rows of `table` matching `where`, with their column names, read for `carryOver`. */
function collectRows(
  db: Db,
  table: string,
  where: string,
  params: unknown[],
  pull: string | null,
): CarryPart {
  const columns = columnsOf(db, table)
  const rows = (
    db
      .prepare(`SELECT ${columns.map((c) => `"${c}"`).join(', ')} FROM ${table} WHERE ${where}`)
      .all(...params) as Row[]
  ).map((row) => columns.map((c) => row[c]))
  return { table, columns, rows, pull }
}

const SWITCH_KEYS = [
  'paused',
  'pausedAt',
  'pausedFor',
  'usageLimit',
  'approvalsOff',
  'requestChangesOff',
  'login',
] as const

export function nodeHistory(
  paths: { folder: string; state: string; log: string },
  /** Replaces the rename, to make one fail; only tests pass it. */
  fs: { rename: typeof rename } = { rename },
): HistoryPort {
  const files = [
    paths.state,
    `${paths.state}-wal`,
    `${paths.state}-shm`,
    paths.log,
    `${paths.log}.1`,
  ]
  const backups = join(paths.folder, BACKUPS_FOLDER)

  /** Puts the moved files back; returns the names that could not be. */
  const putBack = async (
    from: string,
    moved: readonly string[],
    freshMade: boolean,
  ): Promise<string[]> => {
    const left: string[] = []
    if (freshMade) {
      // the fresh database, with whichever side files, must not sit beside the old one coming back
      for (const path of files.slice(0, 3)) {
        try {
          await rm(path, { force: true })
        } catch {
          // the rename below then fails for that name and says so
        }
      }
    }
    for (const name of [...moved].reverse()) {
      try {
        await fs.rename(join(from, name), join(dirname(paths.state), name))
      } catch {
        left.push(name)
      }
    }
    if (left.length === 0) {
      try {
        await rm(join(from, MANIFEST_NAME), { force: true })
        if ((await readdir(from)).length === 0) await rmdir(from)
      } catch {
        // an empty leftover folder is harmless
      }
    } else {
      try {
        await writeFile(
          join(from, MANIFEST_NAME),
          `prowlet reset was rolled back only in part; these files are still here and belong in ${paths.folder}:\n${left.join('\n')}\n`,
          { mode: 0o600 },
        )
      } catch {
        // the sentence on screen names them too
      }
    }
    return left
  }

  return {
    async present() {
      if ((await kindOf(backups)) === 'link') throw new MoveRefusedError(backups)
      const found: string[] = []
      for (const path of files) {
        const kind = await kindOf(path)
        if (kind === 'link') throw new MoveRefusedError(path)
        if (kind === 'other') found.push(basename(path))
      }
      return found
    },

    async readOld(recover): Promise<OldHistory> {
      let info
      try {
        info = await lstat(paths.state)
      } catch (error) {
        if (codeOf(error) === 'ENOENT') return { kind: 'none' }
        return { kind: 'failed', step: 'open', code: describe(error) }
      }
      if (info.size === 0) return { kind: 'unreadable', why: 'empty', code: 'EMPTY' }
      let store: WatchStore
      try {
        store = await openWatchStore(paths.state)
      } catch (error) {
        if (error instanceof Error && /newer PRowlet/.test(error.message)) {
          return { kind: 'unreadable', why: 'newer', code: 'newer-schema' }
        }
        return failure('open', error)
      }
      let db: Db | undefined
      try {
        // the same start-up recovery the service runs, so an approval in flight becomes the form the head-move pass watches
        let unrecorded: UnrecordedApproval[] = []
        try {
          const found = recover(store)
          if (Array.isArray(found)) unrecorded = [...found]
        } catch (error) {
          return failure('recovery', error)
        }
        // what a big review had kept is never carried over, and must not live on in the history either
        try {
          store.clearKeptPasses()
        } catch (error) {
          return failure('recovery', error)
        }
        const sqlite = await loadSqlite()
        try {
          db = new sqlite.DatabaseSync(paths.state) as unknown as Db
          db.exec('PRAGMA busy_timeout = 5000')
          const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as Row
          if (checkpoint['busy'] !== 0) return { kind: 'failed', step: 'checkpoint', code: 'BUSY' }
        } catch (error) {
          return failure('checkpoint', error)
        }
        try {
          // read last: after the lock, the recovery and the checkpoint, immediately before the move
          const state = store.getState()
          const switches = Object.fromEntries(
            SWITCH_KEYS.map((k) => [k, state[k]]),
          ) as CarriedSwitches
          const standing = (db.prepare(STANDING_SQL).all() as Row[]).map((r) => ({
            repo: r['repo'] as string,
            number: r['number'] as number,
          }))
          const parts: CarryPart[] = []
          const pulls: CarryData['pulls'] = []
          for (const p of standing) {
            const one = [p.repo, p.number]
            const pull = `${p.repo}#${p.number}`
            const holds = `settled_at IS NULL AND ${LIVE_HOLD}`
            parts.push(
              collectRows(
                db,
                'jobs',
                `lower(repo) = lower(?) AND number = ? AND ((outcome IS NOT NULL AND outcome_forgotten_at IS NULL) OR id IN (SELECT job_id FROM approval_holds WHERE ${holds}) OR id IN (SELECT job_id FROM change_requests WHERE ${LIVE_REQUEST}))`,
                one,
                pull,
              ),
              collectRows(
                db,
                'approval_holds',
                `lower(repo) = lower(?) AND number = ? AND ${holds}`,
                one,
                pull,
              ),
              collectRows(
                db,
                'change_requests',
                `lower(repo) = lower(?) AND number = ? AND ${LIVE_REQUEST}`,
                one,
                pull,
              ),
              collectRows(db, 'head_seen', 'lower(repo) = lower(?) AND number = ?', one, pull),
              // what a later review needs to show the request's problems gone: the record of the review that wrote the
              // request (the next review is asked about its findings) and the owner's live dismissals of the pull request
              collectRows(
                db,
                'review_records',
                `job_id IN (SELECT job_id FROM change_requests WHERE ${LIVE_REQUEST} AND lower(repo) = lower(?) AND number = ?)`,
                one,
                pull,
              ),
              collectRows(
                db,
                'dismissed_findings',
                `lower(repo) = lower(?) AND number = ? AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM change_requests WHERE ${LIVE_REQUEST} AND lower(repo) = lower(?) AND number = ?)`,
                [...one, ...one],
                pull,
              ),
            )
            const approved = (db.prepare(OPEN_APPROVED_SQL).get(...one) as Row)['n'] as number
            const watchesApproval =
              ((db.prepare(APPROVAL_PULL_SQL).get(...one) as Row)['n'] as number) > 0
            const requests = (db.prepare(REQUEST_PULL_SQL).get(...one) as Row)['n'] as number
            pulls.push({ ...p, approved, requests, watchesApproval })
          }
          // a job the recovery closed because its approval could not be watched: the job and its notice come across, so
          // the owner still hears of it and a later review of that head finds the record
          const closed = unrecorded.filter((u) => u.closed)
          if (closed.length > 0) {
            const ids = closed.map((u) => u.jobId).filter((id) => Number.isSafeInteger(id))
            const list = ids.join(', ')
            const pull = closed.map((u) => u.pull).join(', ')
            const jobs = collectRows(db, 'jobs', `id IN (${list})`, [], pull)
            // a closed job that still carries an earlier outcome on a standing pull request was collected above
            const idAt = jobs.columns.indexOf('id')
            const taken = new Set(
              parts
                .filter((part) => part.table === 'jobs')
                .flatMap((part) => part.rows.map((r) => r[part.columns.indexOf('id')])),
            )
            jobs.rows = jobs.rows.filter((row) => !taken.has(row[idAt]))
            parts.push(jobs, collectRows(db, 'notifications', `job_id IN (${list})`, [], pull))
          }
          // a request the owner dismissed by hand: only its row, so PRowlet still does not request again by itself there
          parts.push(collectRows(db, 'change_requests', 'dismissed_by_owner = 1', [], null))
          // every approval record, not only the standing ones: a later re-review must find that a head was already approved
          parts.push(
            collectRows(db, 'approval_log', '1 = 1', [], null),
            collectRows(db, 'repo_pins', '1 = 1', [], null),
          )
          return { kind: 'read', switches, standing, carry: { parts, pulls }, unrecorded }
        } catch (error) {
          return failure('approvals', error)
        }
      } finally {
        // no handle on the old database may stay open: a late close would touch the fresh database's -wal and -shm
        try {
          db?.close()
        } catch {
          // already closed
        }
        store.close()
      }
    },

    async moveAside(stamp) {
      if ((await kindOf(backups)) === 'link') throw new MoveRefusedError(backups)
      const names: string[] = []
      for (const path of files) {
        const kind = await kindOf(path)
        if (kind === 'link') throw new MoveRefusedError(path)
        if (kind === 'other') names.push(basename(path))
      }
      const target = await freshFolder(backups, `reset-${stamp}`)
      const moved: string[] = []
      try {
        await writeFile(
          join(target, MANIFEST_NAME),
          `prowlet reset in progress; these files are being moved here from ${paths.folder}:\n${names.join('\n')}\n`,
          { mode: 0o600 },
        )
        for (const name of names) {
          await fs.rename(join(paths.folder, name), join(target, name))
          moved.push(name)
        }
        await writeFile(
          join(target, MANIFEST_NAME),
          `prowlet reset complete; these files were moved here from ${paths.folder}:\n${names.join('\n')}\n`,
          { mode: 0o600 },
        )
      } catch (error) {
        const left = await putBack(target, moved, false)
        throw new MoveAsideError(codeOf(error), left, target, moved.length)
      }
      const result: MovedAside = {
        folder: target,
        moved,
        undo: () => putBack(target, moved, true),
      }
      return result
    },

    async carryOver(carry) {
      const sqlite = await loadSqlite()
      let to: Db | undefined
      let pull: string | null = null
      try {
        to = new sqlite.DatabaseSync(paths.state) as unknown as Db
        to.exec('PRAGMA busy_timeout = 5000')
        to.exec('BEGIN IMMEDIATE')
        for (const part of carry.parts) {
          pull = part.pull
          const there = new Set(columnsOf(to, part.table))
          const keep = part.columns.filter((c) => there.has(c))
          const insert = to.prepare(
            `INSERT INTO ${part.table} (${keep.map((c) => `"${c}"`).join(', ')}) VALUES (${keep.map(() => '?').join(', ')})`,
          )
          for (const row of part.rows) insert.run(...keep.map((c) => row[part.columns.indexOf(c)]))
        }
        for (const p of carry.pulls) {
          pull = `${p.repo}#${p.number}`
          const got = (to.prepare(OPEN_APPROVED_SQL).get(p.repo, p.number) as Row)['n']
          if (got !== p.approved)
            throw Object.assign(new Error('copy mismatch'), { code: 'MISMATCH' })
          const requests = (to.prepare(REQUEST_PULL_SQL).get(p.repo, p.number) as Row)['n']
          if (requests !== p.requests)
            throw Object.assign(new Error('copy mismatch'), { code: 'MISMATCH' })
        }
        to.exec('COMMIT')
        const pins = carry.parts.find((part) => part.table === 'repo_pins')?.rows.length ?? 0
        return {
          approvals: carry.pulls.filter((p) => p.watchesApproval).length,
          requests: carry.pulls.filter((p) => p.requests > 0).length,
          pins,
        }
      } catch (error) {
        try {
          to?.exec('ROLLBACK')
        } catch {
          // no transaction was open
        }
        throw new CarryError(codeOf(error), pull)
      } finally {
        to?.close()
      }
    },
  }
}
