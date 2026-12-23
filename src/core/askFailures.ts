// Why a chat question ends `failed`, as a closed list of reason codes, and the one plain sentence the owner sees
// for each. The code is what the turn stores (`chat_turns.failure`); the sentence is made from it when it is shown,
// so the window, the terminal and the command all say the same thing.
//
//   engine failure kind ──askRun.ts──► reason ──askFailureSentence──► what the owner reads
//
// A failed question changes nothing else: no review, no job, no queue state and nothing on GitHub.

import { FAILURE_EXPIRED, FAILURE_RESTART } from './chatTurns.js'

/** Every reason a question can fail for. The first group is produced by the answer engine itself. */
export const ASK_FAILURE_REASONS = [
  'claude_unavailable',
  'usage_limit',
  'github_unreadable',
  'clone_unavailable',
  'no_review_record',
  'timed_out',
  'bad_answer',
  'outside_read',
  'forbidden_tool',
  'budget',
  'too_large',
  'internal_error',
  // Set by the service around the engine rather than by it.
  FAILURE_EXPIRED,
  FAILURE_RESTART,
  'stream_broken',
] as const

export type AskFailureReason = (typeof ASK_FAILURE_REASONS)[number]

/** What a sentence may need beyond the reason: the time a limit lifts, the minutes a run was given. */
export type FailureDetail = {
  /** When the usage limit lifts, as text; null when nothing says. */
  resetAt?: string | null
  /** The instant the usage limit lifts (ms), kept with the failed question; null when nothing says. */
  liftsAt?: number | null
  /** PRowlet is waiting the limit out, and checks for an earlier end. */
  waiting?: boolean
  /** The longest one answer may take, in milliseconds. */
  askMs?: number
}

const minutesOf = (ms: number): string => String(Number((ms / 60_000).toFixed(2)))

/** The sentence the owner reads for a reason. Never carries text from the pull request or from `claude`. */
export function askFailureSentence(reason: AskFailureReason, detail: FailureDetail = {}): string {
  switch (reason) {
    case 'claude_unavailable':
      return 'Claude did not answer; check `prowlet doctor`.'
    case 'usage_limit':
      return detail.resetAt === undefined || detail.resetAt === null
        ? "Claude's usage limit is reached; try again later."
        : detail.waiting === true
          ? `Claude's usage limit is reached; try again after ${detail.resetAt}. It may be sooner: PRowlet checks every 15 minutes, and \`prowlet resume\` checks now.`
          : `Claude's usage limit is reached; try again after ${detail.resetAt}.`
    case 'github_unreadable':
      return 'GitHub could not be read, and the files at the reviewed commit are not available either, so there is nothing to answer from.'
    case 'clone_unavailable':
      return 'PRowlet could not make a folder to answer in; ask again.'
    case 'no_review_record':
      return 'PRowlet has not reviewed this pull request yet, so there is nothing to answer from.'
    case 'timed_out':
      return `It took longer than ${minutesOf(detail.askMs ?? 0)} minutes and was stopped; ask a narrower question.`
    case 'bad_answer':
      return 'PRowlet could not use the answer; ask again.'
    case 'outside_read':
      return 'The answer tried to read outside the pull request and was stopped.'
    case 'forbidden_tool':
      return 'The answer tried to use a tool it is not given and was stopped.'
    case 'budget':
      return 'The answer reached your ask_budget_usd and was stopped.'
    case 'too_large':
      return 'The pull request was too large to send to the model in full; set ask_diff_chars to leave part of the diff out.'
    case 'internal_error':
      return 'PRowlet could not answer because of an internal error; ask again.'
    case 'expired':
      return 'Nobody answered this in time; ask again.'
    case 'restart':
      return 'PRowlet restarted while answering; ask again.'
    case 'stream_broken':
      return 'The answer was cut off; ask again.'
  }
}
