// The words for the passes that ran, shared by the text of a review: the parts of a large one, why a pass that only
// runs when something calls for it ran, and the kinds of risk-listed files. All of them are PRowlet's own: no file
// name and no text of the pull request or a model is ever part of one.

import type { FileKind } from './fileKinds.js'

/** The passes of a large review, named for what they read. */
export const PART_LABELS: Readonly<Record<string, string>> = {
  lighter: 'tests and documents, lighter',
  skimmed: 'recorded data, samples',
  across: 'across the parts',
}

export const unfinishedLists = (count: number): string =>
  `${count} ${count === 1 ? 'list' : 'lists'} did not finish`

const BIG = 'a big pull request'

/** The name and the reason of each pass that runs only when something calls for it. */
export const TRIGGERED: Readonly<Record<string, readonly [string, string]>> = {
  'top-up': ['top-up', 'files were still unread'],
  followup: ['follow-up', 'an earlier review left findings to check'],
  tiebreak: ['tie-break', 'two passes disagreed'],
  'deep-trace': ['second trace', 'before an approval'],
  lighter: ['tests and documents, lighter', BIG],
  skimmed: ['recorded data, samples', BIG],
  across: ['across the parts', BIG],
}

export const KIND_WORDS: Readonly<Record<FileKind, string>> = {
  ci: 'a CI file',
  dependency_manifest: 'a dependency file',
  lockfile: 'a lockfile',
  migration: 'a migration',
  secrets: 'a secrets file',
  repo_settings: 'a repository settings file',
  agent_instructions: 'an agent instructions file',
  infrastructure: 'an infrastructure file',
  access_policy: 'an access policy file',
  auto_run: 'a file that runs by itself',
}

export const isFileKind = (value: unknown): value is FileKind =>
  typeof value === 'string' && Object.hasOwn(KIND_WORDS, value)

export function listed(items: readonly string[]): string {
  const last = items.at(-1) ?? ''
  return items.length < 2 ? last : `${items.slice(0, -1).join(', ')} and ${last}`
}
