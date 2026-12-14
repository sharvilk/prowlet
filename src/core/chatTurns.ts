// A chat question about a pull request, and its answer, as the store keeps them: one `chat_turns` row each.
// Types and the two fixed sizes only; the store port (`ports/watch-store.ts`) reads and writes them.
//
//   asked ──claim──► running ──finish──► answered | failed | cancelled
//     │                 └─ cancel flag (`cancelRequested`) is set by a cancel while it runs
//     ├─ cancel ──► cancelled
//     └─ left unanswered past the ask timeout at a start ──► failed (`expired`)
//   running at a start ──► failed (`restart`)
//
// "Ask" here is a chat question. It is not the owner asking for a review again (`jobs.asked`).

/** Where a turn stands. At most one turn per pull request is `asked` or `running` (a unique index holds it). */
export type TurnState = 'asked' | 'running' | 'answered' | 'failed' | 'cancelled'

/** How far a running turn has got. */
export type TurnStage = 'gathering' | 'reading' | 'writing'

/** Which door a question came in by. */
export type TurnAskedFrom = 'window' | 'terminal' | 'command'

/** The `failure` a turn gets when the service starts while it was running. */
export const FAILURE_RESTART = 'restart'
/** The `failure` an `asked` turn gets when it was left unanswered longer than the ask timeout across a start. */
export const FAILURE_EXPIRED = 'expired'

/** The most turns a page of a pull request's history returns. */
export const ASK_TURNS_SHOWN = 12
/** A page is cut (oldest turn first) while its JSON would pass this many characters, so a reply stays under the local API's cap. */
export const MAX_TURNS_JSON_CHARS = 900_000

/** A question to store. The text is already cleaned by the caller. */
export type NewChatTurn = {
  repo: string
  number: number
  /** The head the answer will be about. */
  headSha: string
  question: string
  askedFrom: TurnAskedFrom
  askedAt: number
}

export type ChatTurn = {
  id: number
  repo: string
  number: number
  headSha: string
  state: TurnState
  /** A cancel arrived while the turn was running. */
  cancelRequested: boolean
  stage: TurnStage | null
  question: string
  /** The cleaned answer; while the turn is running, the answer so far. */
  answer: string | null
  /** The checked sources, as the JSON text the answer step wrote; null until there are any. */
  sources: string | null
  cannotTell: boolean | null
  /** A short reason code, set when the turn failed. */
  failure: string | null
  model: string | null
  costUsd: number | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  durationMs: number | null
  redactions: number | null
  /** The notes about the answer, as the JSON text `askNotes.ts` writes; null when there are none (and for a turn stored before notes existed). */
  notes: string | null
  askedAt: number
  /** When the turn reached an end state (answered, failed or cancelled). */
  answeredAt: number | null
  askedFrom: TurnAskedFrom
}

/** What a running turn ends with. `state` is where it ends. */
export type TurnOutcome = {
  state: 'answered' | 'failed' | 'cancelled'
  answer: string | null
  sources: string | null
  cannotTell: boolean | null
  failure: string | null
  model: string | null
  costUsd: number | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  durationMs: number | null
  redactions: number | null
  /** The notes as `writeNotes` makes them; left out or null when there are none. */
  notes?: string | null
}

/** One page of a pull request's turns. */
export type TurnPage = {
  /** Newest first. */
  turns: ChatTurn[]
  /** There are older turns than the oldest one returned. */
  truncated: boolean
  /** The id of the oldest turn returned, to ask for the next page with; null when the page is empty. */
  before: number | null
}

/** What a cancel did. */
export type CancelResult = 'cancelled' | 'flagged' | 'nothing_pending'

/** What one question that ran cost: when it ended and the cost its runs reported (null when none reported one). */
export type AskUsageRow = { endedAt: number; costUsd: number | null }
