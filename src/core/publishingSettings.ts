// The `[publishing]` table: what a posted review lists, as opposed to what decides it.
//
//   [publishing]   fold_duplicates   true or false   findings that are the same issue are posted as one entry   true
//
// Folding changes only the lists a review shows (and the counts read from them). The verdict, and so every hold and
// the gate, is computed from every finding either way (foldDuplicates.ts).

import { rejectUnknownKeys } from './limits.js'
import type { Say } from './limits.js'
import type { TomlTable } from './toml.js'

export type PublishingSettings = {
  /** Post the findings of one group (the same issue seen by several lenses) as one entry. */
  foldDuplicates: boolean
}

export const DEFAULT_PUBLISHING: PublishingSettings = { foldDuplicates: true }

export const PUBLISHING_KEYS = { foldDuplicates: 'fold_duplicates' } as const

/** The `[publishing]` table (already known to be a table, or absent), each key checked; a wrong one is an issue and leaves the default. */
export function resolvePublishing(table: TomlTable | undefined, say: Say): PublishingSettings {
  if (table === undefined) return DEFAULT_PUBLISHING
  rejectUnknownKeys(table, Object.values(PUBLISHING_KEYS), 'publishing', say)
  const fold = table[PUBLISHING_KEYS.foldDuplicates]
  if (fold === undefined) return DEFAULT_PUBLISHING
  if (typeof fold === 'boolean') return { foldDuplicates: fold }
  say(`publishing.${PUBLISHING_KEYS.foldDuplicates}`, 'must be true or false (without quotes)')
  return DEFAULT_PUBLISHING
}

/** The setting as `key = value` text for `status` and `doctor`; empty while it is the default. */
export function describePublishing(settings: PublishingSettings): string[] {
  return settings.foldDuplicates === DEFAULT_PUBLISHING.foldDuplicates
    ? []
    : [`publishing.${PUBLISHING_KEYS.foldDuplicates} = ${settings.foldDuplicates}`]
}
