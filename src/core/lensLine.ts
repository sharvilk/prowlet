// The words for the passes that ran, shared by the text of a review: the parts of a large one, why a pass that only
// runs when something calls for it ran, and the kinds of risk-listed files. All of them are PRowlet's own: no file
// name and no text of the pull request or a model is ever part of one.

import type { FileKind } from './fileKinds.js'
import type { LensRecord } from './panelResult.js'
import type { Unusable } from './passOutput.js'

/** The passes of a large review, named for what they read. */
export const PART_LABELS: Readonly<Record<string, string>> = {
  lighter: 'tests and documents, lighter',
  skimmed: 'recorded data, samples',
  across: 'across the parts',
}

const UNUSABLE = 'answer could not be used'
const UNREADABLE = 'could not be read'

/** Why an answer, or an entry of it, could not be used, in the words a person reads. */
const REASON_WORDS: Readonly<Record<Unusable, string>> = {
  'not-json': 'it was not in the agreed form',
  'not-an-object': 'it was not in the agreed form',
  'no-findings-list': 'it had no list of findings',
  'too-many-findings': 'it held too many findings',
  'bad-finding': 'an entry was not a finding',
  'missing-field': 'something was missing',
  'bad-field': 'a part was not in the agreed form',
  'unknown-severity': 'an unknown severity',
  'unknown-category': 'an unknown category',
  'duplicate-id': 'two findings had the same id',
  'text-too-long': 'a text was too long',
  'unstable-text': 'a text could not be cleaned safely',
  'unsafe-text': 'a text was not safe to post',
  'empty-text': 'a text was empty',
  'bad-line': 'a line that is not in the change',
  'path-not-in-diff': 'a file that is not in the change',
}

/** The words for a stored reason; one no version knows is said without its code. */
const reasonWords = (reason: string | undefined): string =>
  (REASON_WORDS as Readonly<Record<string, string | undefined>>)[reason ?? ''] ??
  'an unknown reason'

export const unfinishedLists = (count: number): string =>
  `${count} ${count === 1 ? 'list' : 'lists'} did not finish or ${UNREADABLE}`

const findingsWord = (count: number): string => (count === 1 ? 'finding' : 'findings')

/** Why a pass's record says less than the pass found: reason words and counts, never a word of the model's. */
export function lensWhy(record: LensRecord): string | null {
  const lost =
    record.leftOut === undefined
      ? null
      : `${record.leftOut.count} ${findingsWord(record.leftOut.count)} ${UNREADABLE} (${reasonWords(record.leftOut.reason)})`
  if (!record.ran) {
    if (record.unusable !== undefined) return `its ${UNUSABLE} (${reasonWords(record.unusable)})`
    return lost ?? record.why
  }
  const lists = record.unfinished === undefined ? null : unfinishedLists(record.unfinished)
  const said = [lists, lost].filter((part) => part !== null)
  return said.length === 0 ? null : said.join('; ')
}

/** Whether a stored `why` says that the pass ran and its answer was not read. */
export const isUnreadWhy = (why: string): boolean =>
  why.includes(UNUSABLE) || why.includes(UNREADABLE)

/** The passes a review goes on without, as a review and the history name them. */
const READINGS = { trace: 'first', 'deep-trace': 'second', 'top-up': 'extra' } as const

/**
 * A reading whose answer was not read whole; `count` is absent when none of it could be used. `readAgain`: a deeper
 * reading of the whole change finished and was read whole after it.
 */
export type UnreadAnswer = {
  reading: 'first' | 'second' | 'extra'
  count?: number
  readAgain?: true
}

export function unreadAnswers(lenses: readonly LensRecord[]): UnreadAnswer[] {
  const again = lenses.some((record) => record.lens === 'deep-trace' && record.ran)
    ? { readAgain: true as const }
    : {}
  return Object.entries(READINGS).flatMap(([lens, reading]) =>
    lenses
      .filter((record) => record.lens === lens)
      .flatMap((record): UnreadAnswer[] => {
        if (record.leftOut !== undefined) {
          return [{ reading, count: record.leftOut.count, ...again }]
        }
        return !record.ran && record.unusable !== undefined ? [{ reading, ...again }] : []
      }),
  )
}

/** Whether a finding is known to be lost and no clean reading of the whole change followed. */
export const findingLost = (answers: readonly UnreadAnswer[]): boolean =>
  answers.some(({ count, readAgain }) => count !== undefined && readAgain !== true)

/** Why an approval is held when the second reading finished and was not read whole; null when that is not why. */
export function secondUnread(answers: readonly UnreadAnswer[]): string | null {
  const second = answers.find(({ reading }) => reading === 'second')
  if (second === undefined) return null
  return second.count === undefined
    ? `the second, deeper reading's ${UNUSABLE}`
    : `a finding of the second, deeper reading ${UNREADABLE}`
}

/** One sentence for each reading not read whole; readings with no usable answer at all share one. */
export function unreadSentences(answers: readonly UnreadAnswer[]): string[] {
  const unusable = answers.flatMap(({ reading, count }) => (count === undefined ? [reading] : []))
  const whose =
    unusable.length === 1
      ? `${unusable[0]} reading's answer`
      : `${listed(unusable)} readings' answers`
  return [
    ...(unusable.length === 0
      ? []
      : [`The ${whose} could not be used, so this review rests on the other passes.`]),
    ...answers.flatMap(({ reading, count }) =>
      count === undefined ? [] : [`${count} of the ${reading} reading's findings ${UNREADABLE}.`],
    ),
  ]
}

/** What a check says of the findings of its readings that could not be read; empty when none was lost. */
export function unreadCount(answers: readonly UnreadAnswer[]): string {
  const lost = answers.reduce((total, { count }) => total + (count ?? 0), 0)
  const unusable = answers.filter(({ count }) => count === undefined).length
  return [
    ...(lost > 0 ? [`${lost} ${UNREADABLE}`] : []),
    ...(unusable > 0 ? [`${unusable} ${unusable === 1 ? 'answer' : 'answers'} ${UNREADABLE}`] : []),
  ].join(', ')
}

const PASS_NAMES: Readonly<Record<keyof typeof READINGS, string>> = {
  trace: 'the trace reading',
  'deep-trace': 'the deeper second reading',
  'top-up': 'the top-up reading',
}

/** What the history line needs of a lens record. */
export type NotedLens = {
  lens: string
  ran: boolean
  unusable?: string
  leftOut?: { count: number; reason: string }
}

/** The history line's words for the answers that were not read whole, one clause each. */
export function unreadNotes(lenses: readonly NotedLens[]): string {
  return lenses
    .flatMap((record) => {
      const { lens } = record
      if (lens !== 'trace' && lens !== 'deep-trace' && lens !== 'top-up') return []
      const lost = record.leftOut
      const unusable = record.ran ? undefined : record.unusable
      if (lost === undefined && unusable === undefined) return []
      const said =
        lost === undefined
          ? `${PASS_NAMES[lens]}'s ${UNUSABLE} (${reasonWords(unusable)})`
          : `${lost.count} ${findingsWord(lost.count)} of ${PASS_NAMES[lens]} ${UNREADABLE} (${reasonWords(lost.reason)})`
      if (lens === 'deep-trace') return [`; ${said}, so this review does not approve`]
      return [lost === undefined ? `; ${said}, so this review went on without it` : `; ${said}`]
    })
    .join('')
}

const BIG = 'a big pull request'

/** The name and the reason of each pass that runs only when something calls for it. */
export const TRIGGERED: Readonly<Record<string, readonly [string, string]>> = {
  'top-up': ['top-up', 'files were still unread'],
  followup: ['follow-up', 'an earlier review left findings to check'],
  tiebreak: ['tie-break', 'two passes disagreed'],
  'second-check': ['second check', 'before asking for changes'],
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
