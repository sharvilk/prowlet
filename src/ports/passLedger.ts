// The notes of the `claude` runs in flight: one small file per run in `<state folder>/passes`, written the moment the
// program is spawned and removed when the run ends on any path. A service that is killed leaves its notes, and the next
// start reads them (`passReclaim.ts`) to end what the dead service left running. The notes are written synchronously, so
// a run is never in flight without one, and a failure to write one never fails the run. There is one file per run in
// flight, so the folder holds as many files as there are runs, and no more.
//
//   begin ──► passes/<startedAt>-<pgid>-<servicePid>.json   (0600, written whole beside it, then renamed)
//   end   ──► the file is removed

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { PassNote } from '../core/passRecovery.js'
import { DIR_MODE, FILE_MODE } from './state.js'

export const PASSES_FOLDER = 'passes'

/** What starting a run writes down, besides what the ledger knows itself. */
export type PassStart = { pgid: number; folder: string; jobId: number | null }

export type PassLedger = {
  /** Writes the note for a run that just started; returns the function that strikes it out. Never throws. */
  begin(start: PassStart): () => void
}

/** One file of the folder: its name and the note, or null when it cannot be read as a note. */
export type StoredNote = { file: string; note: PassNote | null }

function isNote(value: unknown): value is PassNote {
  if (typeof value !== 'object' || value === null) return false
  const n = value as Record<string, unknown>
  return (
    n['version'] === 1 &&
    typeof n['pgid'] === 'number' &&
    typeof n['startedAt'] === 'number' &&
    typeof n['servicePid'] === 'number' &&
    (n['jobId'] === null || typeof n['jobId'] === 'number') &&
    typeof n['folder'] === 'string'
  )
}

/** A removal that fails (a folder gone, a disk error) is never allowed to fail the run it belongs to. */
function quietly(work: () => void): void {
  try {
    work()
  } catch {
    // nothing to do: the next start finds the file and sorts it out
  }
}

export function nodePassLedger(deps: {
  /** `<state folder>/passes`. */
  dir: string
  now: () => number
  /** This service's process id. */
  servicePid: number
}): PassLedger & {
  /** Every file of the folder; an empty list when there is none. */
  list(): StoredNote[]
  /** Removes one file by name; a file already gone is not an error. */
  discard(file: string): void
} {
  return {
    begin(start) {
      const startedAt = deps.now()
      const name = `${startedAt}-${start.pgid}-${deps.servicePid}.json`
      const note: PassNote = {
        version: 1,
        pgid: start.pgid,
        startedAt,
        servicePid: deps.servicePid,
        jobId: start.jobId,
        folder: start.folder,
      }
      const final = join(deps.dir, name)
      const temp = `${final}.tmp`
      try {
        mkdirSync(deps.dir, { recursive: true, mode: DIR_MODE })
        writeFileSync(temp, JSON.stringify(note), { mode: FILE_MODE, flag: 'w' })
        renameSync(temp, final)
      } catch {
        quietly(() => rmSync(temp, { force: true }))
        return () => undefined
      }
      return () => quietly(() => rmSync(final, { force: true }))
    },

    list() {
      let names: string[]
      try {
        names = readdirSync(deps.dir)
      } catch {
        return []
      }
      return names
        .filter((name) => name.endsWith('.json') || name.endsWith('.tmp'))
        .map((file) => {
          if (file.endsWith('.tmp')) return { file, note: null }
          try {
            const parsed: unknown = JSON.parse(readFileSync(join(deps.dir, file), 'utf8'))
            return { file, note: isNote(parsed) ? parsed : null }
          } catch {
            return { file, note: null }
          }
        })
    },

    discard(file) {
      if (file.includes('/') || file === '' || file.startsWith('.')) return
      // Recursive, because a folder that got a note's name would otherwise stay and be tried at every start.
      quietly(() => rmSync(join(deps.dir, file), { force: true, recursive: true }))
    },
  }
}
