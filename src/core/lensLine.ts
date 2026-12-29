// The footer's line about the passes that ran, in PRowlet's own words. The reasons come from what the review
// itself recorded: which passes ran, the kinds of risk-listed files changed, and whether the reading pass opened
// anything. No file name and no text of the pull request or a model is ever part of one.
//
//   names   Lenses that ran: `correctness`, `intent`.
//   full    Lenses: correctness, intent, security (always); scrutiny (a lockfile and a CI file changed).

import type { FileKind } from './fileKinds.js'

/** How a name outside the lists below is shown: the caller's escaping. */
type Shown = (text: string) => string

/** The passes of a large review, named for what they read. */
export const PART_LABELS: Readonly<Record<string, string>> = {
  lighter: 'tests and documents, lighter',
  skimmed: 'recorded data, samples',
  across: 'across the parts',
}

export const unfinishedLists = (count: number): string =>
  `${count} ${count === 1 ? 'list' : 'lists'} did not finish`

export function namesLine(
  lensesRan: readonly string[],
  shown: Shown,
  unfinished: number | undefined = undefined,
): string {
  const names = lensesRan.map((lens) => {
    const name = shown(PART_LABELS[lens] ?? lens)
    return lens === 'top-up' && unfinished !== undefined
      ? `${name} (${unfinishedLists(unfinished)})`
      : name
  })
  return `Lenses that ran: ${names.length === 0 ? 'none' : names.join(', ')}.`
}

const ALWAYS: ReadonlySet<string> = new Set(['trace', 'correctness', 'intent', 'security'])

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

function whyRisky(kinds: readonly FileKind[]): string {
  const changed = (Object.keys(KIND_WORDS) as FileKind[]).filter((kind) => kinds.includes(kind))
  const named = changed.map((kind) => KIND_WORDS[kind])
  return `${named.length === 0 ? 'a file on the risk list' : listed(named)} changed`
}

export function whyLine(
  lensesRan: readonly string[],
  facts: { riskKinds: readonly FileKind[]; opened: boolean; unfinishedLists?: number | undefined },
  shown: Shown,
): string {
  // A second reading can break a tie again: each pass is said once.
  const ran = [...new Set(lensesRan)]
  // A big pull request of only documents, tests or data has no correctness pass, and a security pass only for a risky file.
  const forRisk = (lens: string): boolean =>
    lens === 'security' && !ran.includes('correctness') && facts.riskKinds.length > 0
  const always = ran.filter((lens) => ALWAYS.has(lens) && !forRisk(lens))
  const others = ran
    .filter((lens) => !always.includes(lens))
    .map((lens) => {
      if (lens === 'scrutiny' || lens === 'security')
        return `${lens} (${whyRisky(facts.riskKinds)})`
      const known = Object.hasOwn(TRIGGERED, lens) ? TRIGGERED[lens] : undefined
      if (known === undefined) return shown(lens)
      const missed =
        lens === 'top-up' && facts.unfinishedLists !== undefined
          ? `; ${unfinishedLists(facts.unfinishedLists)}`
          : ''
      return `${known[0]} (${known[1]}${missed})`
    })
  // The reading pass is no lens and has no record among them; it ran when it opened something.
  if (facts.opened) {
    const reading = 'reading (documents or tests were still unopened)'
    const second = others.findIndex((one) => one.startsWith('second trace'))
    others.splice(second < 0 ? others.length : second, 0, reading)
  }
  const parts = [...(always.length === 0 ? [] : [`${always.join(', ')} (always)`]), ...others]
  return `Lenses: ${parts.length === 0 ? 'none' : parts.join('; ')}.`
}
