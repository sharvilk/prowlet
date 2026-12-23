// The notes a finished question carries, as the row stores them and as `prowlet ask` shows them. A note is one of a
// closed list of kinds with at most one number, never text from the model or from the pull request, so what is stored
// and what is shown cannot carry anything but PRowlet's own words.
//
//   answer step ──► [{ kind: 'sources_dropped', count: 2 }, { kind: 'no_source' }] ──writeNotes──► chat_turns.notes (JSON)
//   chat_turns.notes ──readNotes──► the same list ──noteSentence──► "2 sources could not be checked and are not shown."
//
// A usage limit that stopped a question is a note too (`limit_lifts`, with the instant it lifts), written when the
// question fails, so the failure can say when to try again without asking the service's present state.

import { droppedNote } from './askAnswer.js'
import { formatLocal, localDay, localParts } from './zonedTime.js'

export const NO_SOURCE_NOTE = 'No source was given for this answer.'
export const CUT_NOTE = 'The answer was cut at 20,000 characters.'
export const LEFT_OUT_NOTE =
  'Part of the pull request was left out or could not be read, so the answer may be incomplete.'

export type AnswerNote =
  /** Sources the model named that could not be checked and are not shown. */
  | { kind: 'sources_dropped'; count: number }
  | { kind: 'no_source' }
  | { kind: 'answer_cut' }
  /** The model was not given all of the pull request: a read failed or a cut was made. */
  | { kind: 'left_out' }
  /**
   * The usage limit that stopped the question lifts at this instant (ms). `waiting`: PRowlet itself
   * was waiting out the limit, so it checks for an earlier end.
   */
  | { kind: 'limit_lifts'; at: number; waiting?: boolean }

const WHOLE = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

/** The text the row stores; null for no notes. */
export function writeNotes(notes: readonly AnswerNote[]): string | null {
  return notes.length === 0 ? null : JSON.stringify(notes)
}

function readNote(value: unknown): AnswerNote | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  switch (v['kind']) {
    case 'sources_dropped':
      return WHOLE(v['count']) ? { kind: 'sources_dropped', count: v['count'] } : null
    case 'limit_lifts':
      return WHOLE(v['at'])
        ? { kind: 'limit_lifts', at: v['at'], ...(v['waiting'] === true ? { waiting: true } : {}) }
        : null
    case 'no_source':
    case 'answer_cut':
    case 'left_out':
      return { kind: v['kind'] }
    default:
      return null
  }
}

/** The notes a row stored; a row from before notes, and anything that does not read as a known note, gives none. */
export function readNotes(text: string | null | undefined): AnswerNote[] {
  if (text === null || text === undefined) return []
  try {
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed)) return []
    return parsed.flatMap((entry) => {
      const note = readNote(entry)
      return note === null ? [] : [note]
    })
  } catch {
    return []
  }
}

/** The sentence under an answer for a note; null for the one the failure sentence carries itself (`limit_lifts`). */
export function noteSentence(note: AnswerNote): string | null {
  switch (note.kind) {
    case 'sources_dropped':
      return droppedNote(note.count)
    case 'no_source':
      return NO_SOURCE_NOTE
    case 'answer_cut':
      return CUT_NOTE
    case 'left_out':
      return LEFT_OUT_NOTE
    case 'limit_lifts':
      return null
  }
}

/** When the limit lifts, if a note says: the instant, in ms. */
export function limitLiftsAt(notes: readonly AnswerNote[]): number | null {
  for (const note of notes) if (note.kind === 'limit_lifts') return note.at
  return null
}

/** Whether the note says PRowlet was waiting the limit out. */
export function limitWaited(notes: readonly AnswerNote[]): boolean {
  return notes.some((note) => note.kind === 'limit_lifts' && note.waiting === true)
}

/** An instant as the owner's clock reads it: the time alone when it is today, else the date and time. */
export function absoluteLocal(at: number, now: number, zone: string): string {
  if (localDay(at, zone) !== localDay(now, zone)) return formatLocal(at, zone)
  const p = localParts(at, zone)
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`
}

/** One note as `--json` prints it: its kind and its number, the instant as an ISO time. */
export function noteRecord(note: AnswerNote): Record<string, unknown> {
  switch (note.kind) {
    case 'sources_dropped':
      return { kind: note.kind, count: note.count }
    case 'limit_lifts':
      return { kind: note.kind, lifts_at: new Date(note.at).toISOString() }
    default:
      return { kind: note.kind }
  }
}
