// The owner's notes for the window's flows: invented notes in the state folder's `profile/`, and the rows of use the
// state database holds for them. acme/api has twelve notes (one scoped, one that looks like markup), acme/web one long
// note and an entry PRowlet does not use, acme/old a file that is not a notes file, and acme/empty no file at all.

import type { ProfilePort } from '../../../src/core/ports.js'
import type { WatchStore } from '../../../src/core/watch-ports.js'

const added = (day: number): string => `2026-12-${String(day).padStart(2, '0')}T10:00:00Z`
export const entry = (id: string, fact: string, day: number, extra = ''): string =>
  `## ${id}\nfact: ${fact}\nfrom: remember\nadded: ${added(day)}\n${extra}`

const API_FACTS = [
  'SQL migrations are applied by hand before the code deploys.',
  'The retry in uploader.ts is deliberate: the third attempt is the one that matters.',
  'Feature flags are read once at boot, so a flag change needs a restart.',
  'Tests under tests/legacy are slow on purpose; do not ask for them to be sped up.',
  'The <b>billing</b> module owns its tables; nothing else writes to them.',
  'Dates are stored in UTC and shown in the owner zone.',
  'We keep the old v1 routes until the mobile app drops support.',
  'Log lines carry public ids, never the numeric primary key.',
  'A hard delete is never right here; rows are soft-deleted.',
  'The queue worker is single threaded by design.',
  'Generated files under src/gen are not reviewed.',
  'Prefer the in-house container over adding a dependency.',
]

export const LONG_NOTE =
  'The settlement export runs overnight and reads the replica, so a lag of a few minutes is normal and a finding that ' +
  'calls it a stale read is a false alarm. The batch size of 500 is tuned to the replica memory limit and must not be ' +
  'raised without a load test. Idempotency is by the settlement id, not the row id, which is why the unique index sits ' +
  'on settlement_id. Anything about the retry count here is intentional: it matches the processor contract, which ' +
  'allows exactly three tries.'

export function apiFile(): string {
  const notes = API_FACTS.map((fact, i) =>
    entry(
      `m-a${String(i).padStart(7, '0')}`,
      fact,
      i + 1,
      i === 1 ? 'categories: reliability, tests\npaths: src/uploader.ts, src/jobs/**\n' : '',
    ),
  )
  return `repo: acme/api\n\n${notes.join('\n')}`
}

export function webFile(): string {
  return (
    'repo: acme/web\n\n' +
    entry('m-b0000001', LONG_NOTE.slice(0, 500), 3) +
    '\n## m-b0000002\nfact: written by hand with no source\nadded: 2026-12-04T10:00:00Z\n'
  )
}

/** Writes the notes and the rows of use. Times are relative to `now`. */
export async function seedNotes(
  profile: ProfilePort,
  store: WatchStore,
  now: number,
): Promise<void> {
  await profile.write('repos/acme__api.md', apiFile())
  await profile.write('repos/acme__web.md', webFile())
  await profile.write('repos/acme__old.md', 'this file is not a notes file\n')
  store.markNotesShown(
    ['m-a0000000', 'm-a0000001', 'm-a0000002', 'm-a0000004'],
    now - 3 * 3_600_000,
  )
  store.markNotesShown(['m-a0000000', 'm-a0000001', 'm-b0000001'], now - 20 * 60_000)
  store.markNotesSetAside(['m-a0000001', 'm-a0000001', 'm-b0000001'], now - 20 * 60_000)
}
