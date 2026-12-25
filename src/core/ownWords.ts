// The words that differ on the owner's own pull request, and which of its notices leave the owner nothing to do. Pure:
// the publish step writes these sentences and the views and the store read them back.

export const OWN_NOTHING_POSTED_NOTICE = 'PRowlet posted nothing on your own pull request.'
export const OWN_NOT_POSTED_PREFIX = 'PRowlet did not post its review of your own pull request: '
export const OWN_NOT_POSTED_WHY = {
  paused: 'it is paused',
  setting_changed: 'own_pull_requests no longer says "post"',
  skipped: 'it has a skip label',
  unreadable: 'its settings could not be read',
  now_a_draft: 'it is a draft now',
  facts_failed: 'it could not be read again',
} as const

export const OWN_FIX_FIRST_PREFIX = 'Fix before merging: '
/** The same once the pull request is merged: there is nothing left to merge. */
export const OWN_FIX_FIRST_MERGED_PREFIX = 'Fix first: '

/** How a merged pull request's notice starts. */
export const MERGED_SUMMARY = 'Merged while PRowlet was reading it'

/** Whether a notice about the owner's own pull request says that something in it should be fixed. */
export const saysFixFirst = (summary: string): boolean =>
  summary.includes(OWN_FIX_FIRST_PREFIX) || summary.includes(OWN_FIX_FIRST_MERGED_PREFIX)

const NOTHING_TO_DO = [
  OWN_NOTHING_POSTED_NOTICE,
  ...Object.values(OWN_NOT_POSTED_WHY).map((why) => `${OWN_NOT_POSTED_PREFIX}${why}.`),
]

/**
 * The notices that only say nothing was posted: no finding to fix and no warning. They are told once, and never wait on
 * the owner, are never reminded and are not counted as left to them.
 */
export const OWN_IDLE_SUMMARIES: readonly string[] = [
  ...NOTHING_TO_DO,
  ...NOTHING_TO_DO.map((said) => `${MERGED_SUMMARY}. ${said}`),
]

/** Added to a notice once every finding it asked to be fixed has been dismissed; it then waits on nobody. */
export const OWN_DISMISSED_SINCE = ' Since dismissed.'

export const isIdleOwnNotice = (n: { kind: string; summary: string | null }): boolean =>
  n.kind === 'needs_you' &&
  n.summary !== null &&
  (OWN_IDLE_SUMMARIES.includes(n.summary) || n.summary.endsWith(OWN_DISMISSED_SINCE))

const FIX_FIRST_SENTENCE = /(?:Fix before merging|Fix first): \d+ findings?\./

/** Whether findings to fix are all a notice asks of the owner: a warning beside them keeps it waiting. */
export function onlySaysFixFirst(summary: string): boolean {
  if (!saysFixFirst(summary)) return false
  const rest = [`${MERGED_SUMMARY}. `, ...NOTHING_TO_DO].reduce(
    (left, said) => left.replace(said, ''),
    summary.replace(FIX_FIRST_SENTENCE, ''),
  )
  return rest.trim() === ''
}

/** Nobody else will review the owner's own pull request, so no sentence about one sends them to review it. */
const REVIEW_IT_YOURSELF =
  /(?:,? (?:so|and) it needs your own review|[;,] (?:or )?review it yourself)/g

export const ownWording = (sentence: string): string => sentence.replace(REVIEW_IT_YOURSELF, '')

/** How the sentence of a review PRowlet could not make of the owner's own pull request starts. */
export const OWN_CANNOT_PREFIX = 'PRowlet could not review it: '
