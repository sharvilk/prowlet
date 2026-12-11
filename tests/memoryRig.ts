// A notes folder in memory and a random source that does not repeat, for the tests of the owner's notes.

import type { Ports, ProfilePort } from '../src/core/ports.js'
import type { NoteUse } from '../src/core/watch-ports.js'
import { nodeProfile } from '../src/ports/profile.js'
import { fakePorts, fixedClock, memoryFiles } from './fakes.js'
import type { MemoryFiles } from './fakes.js'

export const STATE = '/home/test/.prowlet'
export const PROFILE = `${STATE}/profile`
export const T0 = Date.parse('2026-12-11T18:02:11Z')

/** A seeded generator: the same numbers every run, none repeated in a row. */
export function lcg(seed = 7): { next(): number } {
  let x = seed
  return {
    next: () => {
      x = (x * 1103515245 + 12345) % 2147483648
      return x / 2147483648
    },
  }
}

export function notesRig(initial: Record<string, string> = {}): {
  files: MemoryFiles
  profile: ProfilePort
  clock: ReturnType<typeof fixedClock>
} {
  const files = memoryFiles(initial)
  return { files, profile: nodeProfile(STATE, files), clock: fixedClock(T0) }
}

/** Ports for the commands: the config text, the notes in memory, nothing else. */
export function commandPorts(
  config: string,
  rig = notesRig(),
  uses: readonly NoteUse[] | 'unreadable' = [],
): { ports: Ports; rig: ReturnType<typeof notesRig> } {
  const base = fakePorts({ clock: rig.clock, rng: lcg() })
  return {
    rig,
    ports: {
      ...base,
      app: {
        ...base.app,
        readConfig: () => Promise.resolve({ kind: 'text' as const, text: config }),
        profile: rig.profile,
        openStateReadOnly: () =>
          uses === 'unreadable'
            ? Promise.reject(new Error('the state database could not be opened'))
            : Promise.resolve({
                listNoteUse: () => [...uses],
                close: () => undefined,
              } as unknown as Awaited<ReturnType<Ports['app']['openStateReadOnly']>>),
      },
    },
  }
}
