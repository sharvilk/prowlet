// A stored question as a reader is given it: the record `prowlet ask --json` prints, and the sentence of a failed one.
// The command and the local API both build from here, so the two never disagree about a row.

import { askFailureSentence, ASK_FAILURE_REASONS } from './askFailures.js'
import type { AskFailureReason } from './askFailures.js'
import { absoluteLocal, limitLiftsAt, limitWaited, noteRecord, readNotes } from './askNotes.js'
import type { ChatTurn } from './chatTurns.js'
import { isRecord } from './jsonShape.js'

export type StoredSource = Record<string, unknown> & { kind: string }

/** The sources a finished question stored, as the service wrote them; anything that does not read is left out. */
export function readSources(text: string | null): StoredSource[] {
  if (text === null) return []
  try {
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((s): s is StoredSource => isRecord(s) && typeof s['kind'] === 'string')
  } catch {
    return []
  }
}

/**
 * A finding source says which numbering its id is in. One saved by this version names the finding (`title`, `file`)
 * and says whether `prowlet findings` numbered it (`numbered`). One saved before that carries only the review record's
 * own id, which is not the number `prowlet findings` shows; it is marked `numbering: "review_record"`.
 */
function withNumbering(source: StoredSource): StoredSource {
  return source.kind === 'finding' && typeof source['numbered'] !== 'boolean'
    ? { ...source, numbering: 'review_record' }
    : source
}

/** One question as `--json` prints it. */
export function turnRecord(turn: ChatTurn): Record<string, unknown> {
  const sources = readSources(turn.sources)
  return {
    id: turn.id,
    state: turn.state,
    answer: turn.answer,
    sources: sources.length === 0 ? null : sources.map(withNumbering),
    cost_usd: turn.costUsd,
    model: turn.model,
    seconds: turn.durationMs === null ? null : Number((turn.durationMs / 1000).toFixed(1)),
    failure: turn.failure,
    notes: readNotes(turn.notes).map(noteRecord),
    asked_at: new Date(turn.askedAt).toISOString(),
  }
}

const isReason = (code: string | null): code is AskFailureReason =>
  code !== null && (ASK_FAILURE_REASONS as readonly string[]).includes(code)

/** Where the owner's settings and the clock stand when a row is shown: the zone, the time now, the longest an answer may take. */
export type Shown = { zone: string; now: number; askMs: number }

/**
 * The sentence for a failed question; a code this version does not know gets a plain one. A usage limit says when it
 * lifts from what the row kept at the failure, never from the service's state as it is now.
 */
export function failureSentence(turn: ChatTurn, shown: Shown): string {
  if (!isReason(turn.failure)) return 'PRowlet could not answer; ask again.'
  const notes = readNotes(turn.notes)
  const lifts = limitLiftsAt(notes)
  return askFailureSentence(turn.failure, {
    askMs: shown.askMs,
    // said of a wait still ahead only: a question read again later may be older than the wait's end
    ...(limitWaited(notes) && lifts !== null && lifts > shown.now ? { waiting: true } : {}),
    ...(lifts === null ? {} : { resetAt: absoluteLocal(lifts, shown.now, shown.zone) }),
  })
}

/** One question as the local API gives it: the record above, what was asked and about which commit, and where it stands. */
export function apiTurn(turn: ChatTurn, shown: Shown): Record<string, unknown> {
  return {
    ...turnRecord(turn),
    question: turn.question,
    head_sha: turn.headSha,
    stage: turn.stage,
    asked_from: turn.askedFrom,
    failure_sentence: turn.state === 'failed' ? failureSentence(turn, shown) : null,
  }
}
