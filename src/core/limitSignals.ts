// The structured signals a run's standard output can carry, and the bounded tail kept of a failure
// nobody recognised.
//
//   stdout ─ NDJSON lines, or one JSON array ─► events
//        │      { type: 'system', subtype: 'api_retry', error: 'rate_limit', ... }   a rate-limit condition
//        │      { type: 'rate_limit_event', ... }                                     recorded, never acted on
//        ▼
//   readSignals ──► { seen, rateLimit, events }
//
// PRowlet runs `claude -p --output-format stream-json --verbose`; the stream reader passes only
// claude's own lines here (system, rate_limit_event and result), so the `api_retry` events of a run
// are read by their fields before its text. A JSON array of events is still read if a run prints one. The only field
// names used are the documented ones of the `api_retry` event (`type`, `subtype`, `error`). A
// `rate_limit_event` has been seen (it names the window and when it ends), but its fields are not documented:
// those events are kept raw and never read, and the end of a limit comes from the run's text.

import type { Ran } from './ports.js'
import { stripHidden } from './markup.js'
import { plainText } from './lookupText.js'
import { scrubRaw } from './redact.js'
import type { UnrecognisedFailure } from './watch-types.js'

export type Signals = {
  /** A `system` event of subtype `api_retry` was in the output, whatever its error. */
  seen: boolean
  /** One of them named the error `rate_limit`. */
  rateLimit: boolean
  /** The `api_retry` and `rate_limit_event` events, raw and whole (the tail cleans and cuts them), at most `MAX_EVENTS`. */
  events: string[]
}

export const NO_SIGNALS: Signals = { seen: false, rateLimit: false, events: [] }

const EVENT_CHARS = 1000
const MAX_EVENTS = 20
/** How much of each stream the stored tail keeps: its last characters. */
export const TAIL_CHARS = 4000
const FIELD_CHARS = 200

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function eventsIn(stdout: string): { raw: string; value: Record<string, unknown> }[] {
  const found: { raw: string; value: Record<string, unknown> }[] = []
  const trimmed = stdout.trim()
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        for (const item of parsed)
          if (isRecord(item)) found.push({ raw: JSON.stringify(item), value: item })
        return found
      }
    } catch {
      // not an array: read it line by line below
    }
  }
  for (const line of stdout.split('\n')) {
    const text = line.trim()
    if (!text.startsWith('{')) continue
    try {
      const parsed: unknown = JSON.parse(text)
      if (isRecord(parsed)) found.push({ raw: text, value: parsed })
    } catch {
      // a line that is not JSON is not an event
    }
  }
  return found
}

/** The tag on the `system` event claude prints when a prompt was too long to send and was saved to a file for it to read instead. */
export const PROMPT_AS_FILE_TAG = 'prompt_as_file'

/**
 * True when a `system` event of the output carries the `prompt_as_file` tag. Claude then reads the prompt
 * from a file with its tools and may skip parts of it, so the answer looks whole and is not. The tag alone
 * decides, whatever the event's text says; only a top-level `system` line counts, never a line a tool
 * returned. Never throws.
 */
export function promptSavedToFile(stdout: string): boolean {
  if (!stdout.includes(PROMPT_AS_FILE_TAG)) return false
  return eventsIn(stdout).some(
    ({ value }) => value['type'] === 'system' && value['tag'] === PROMPT_AS_FILE_TAG,
  )
}

/** Reads the structured signals out of a run's standard output; never throws. */
export function readSignals(stdout: string): Signals {
  let seen = false
  let rateLimit = false
  const events: string[] = []
  for (const { raw, value } of eventsIn(stdout)) {
    const isRetry = value['type'] === 'system' && value['subtype'] === 'api_retry'
    if (isRetry) {
      seen = true
      if (value['error'] === 'rate_limit') rateLimit = true
    }
    if ((isRetry || value['type'] === 'rate_limit_event') && events.length < MAX_EVENTS) {
      events.push(raw)
    }
  }
  return { seen, rateLimit, events }
}

/** What is kept of a failure whose output was not recognised as a limit: bounded, cleaned, local. */
export type FailureTail = {
  /** The last `TAIL_CHARS` of standard error. */
  stderr: string
  /** The last `TAIL_CHARS` of the final standard-output message (the envelope's text, else the output). */
  stdout: string
  /** The exit code, or the signal name. */
  exit: string
  /** The envelope's own fields other than its text, raw and short, when the output was an envelope. */
  envelope: string | null
  /** The structured events seen in the run, raw. */
  events: string[]
  /** `answer` when the run finished cleanly and `stdout` is its unusable answer, model prose that `status` must not print. */
  kind?: 'answer'
}

/**
 * Colour codes go and carriage returns become line feeds, then invisible and control characters go (a terminal or a
 * bidirectional override would act on them; the same set `markup.ts` strips from prose, which keeps
 * tab and line feed), then
 * secrets redacted, and only then cut: a token at the cut is redacted whole before it is shortened.
 */
function scrub(text: string): string {
  // Colour codes go whole, so none is left glued to a name; a carriage return would send the cursor back to
  // the start of the line on a terminal, so it becomes a line break.
  return scrubRaw(stripHidden(plainText(text)).text)
}

/** The last `limit` characters of the cleaned text. */
export function cleanTail(text: string, limit: number): string {
  return scrub(text).slice(-limit)
}

/** The first `limit` characters of the cleaned text. */
function cleanHead(text: string, limit: number): string {
  return scrub(text).slice(0, limit)
}

function envelopeFields(envelope: Record<string, unknown>): string {
  const fields: Record<string, string | number | boolean | null> = {}
  for (const [key, value] of Object.entries(envelope)) {
    if (key === 'result') continue
    if (typeof value === 'string') fields[key] = cleanHead(value, FIELD_CHARS)
    else if (typeof value === 'number' || typeof value === 'boolean' || value === null)
      fields[key] = value
  }
  return JSON.stringify(fields)
}

export function buildTail(
  ran: Ran,
  envelope: Record<string, unknown> | null,
  signals: Signals,
): FailureTail {
  const message =
    envelope !== null && typeof envelope['result'] === 'string' ? envelope['result'] : ran.stdout
  return {
    stderr: cleanTail(ran.stderr, TAIL_CHARS),
    stdout: cleanTail(message, TAIL_CHARS),
    exit: ran.exit.code === null ? `signal ${ran.exit.signal}` : `code ${ran.exit.code}`,
    envelope: envelope === null ? null : cleanHead(envelopeFields(envelope), 1000),
    events: signals.events.map((e) => cleanHead(e, EVENT_CHARS)),
  }
}

/**
 * The tail of a run that finished cleanly but whose final answer could not be used: the answer's last characters,
 * cleaned like any tail, so `prowlet log --failure` can show what the model wrote.
 */
export function answerTail(text: string): FailureTail {
  return {
    stderr: '',
    stdout: cleanTail(text, TAIL_CHARS),
    exit: 'code 0',
    envelope: null,
    events: [],
    kind: 'answer',
  }
}

/** The stored failure, or null when it is not a whole one (an edited database). */
export function readUnrecognised(value: unknown): UnrecognisedFailure | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  const t = v['tail']
  if (typeof t !== 'object' || t === null) return null
  const tail = t as Record<string, unknown>
  const text = (x: unknown): x is string => typeof x === 'string'
  const events = tail['events']
  const ok =
    typeof v['at'] === 'number' &&
    Number.isFinite(v['at']) &&
    text(v['job']) &&
    text(v['kind']) &&
    text(tail['stderr']) &&
    text(tail['stdout']) &&
    text(tail['exit']) &&
    (tail['envelope'] === null || text(tail['envelope'])) &&
    Array.isArray(events) &&
    events.every(text)
  if (!ok) return null
  const stored = value as UnrecognisedFailure
  // Cleaned again on the way out: a hand-edited value must print as safely as one this code wrote.
  return {
    at: stored.at,
    job: cleanHead(stored.job, FIELD_CHARS),
    kind: cleanHead(stored.kind, FIELD_CHARS),
    tail: {
      stderr: cleanTail(stored.tail.stderr, TAIL_CHARS),
      stdout: cleanTail(stored.tail.stdout, TAIL_CHARS),
      exit: cleanHead(stored.tail.exit, FIELD_CHARS),
      envelope: stored.tail.envelope === null ? null : cleanHead(stored.tail.envelope, 1000),
      events: stored.tail.events.slice(0, MAX_EVENTS).map((e) => cleanHead(e, EVENT_CHARS)),
      ...(stored.tail.kind === 'answer' ? { kind: 'answer' as const } : {}),
    },
    ...(typeof stored.detail === 'string' ? { detail: cleanHead(stored.detail, FIELD_CHARS) } : {}),
  }
}
