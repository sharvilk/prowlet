// Reads the result one `claude -p` run left behind (a lone JSON envelope, or the last line of a stream). The run is trusted only when it
// ended on its own, in time, within its output cap, with exit code 0 and a success envelope;
// anything else is a typed failure.
//
// A failure's detail is never text `claude` printed (it can be the model's answer, steered by a
// pull request): only sizes, exit codes and fixed sentences. The one thing read out of the output
// is a usage limit, and only from a run that failed (non-zero exit, or an envelope that says
// `is_error`), over both streams in full; it travels as a typed `usage-limit` failure.
//
// A failed run is classified in this order:
//   1. the text: an administrator's switch-off (`admin-pause`), else a usage limit (`usage-limit`)
//   2. only when the text is not recognised, structured events in the output (limitSignals.ts): an
//      `api_retry` rate-limit event alone is a throttle, not a limit, because it carries no reset time
//   3. anything else is an ordinary failure
// A throttle, an ordinary failure and a usage limit carry a bounded raw tail of the run in `tail` so
// real wordings can be learned (the caller stores it; see limitSignals.ts); an `admin-pause` carries none.
// A structured signal and the text that disagree are marked on the failure (`disagree`).

import type { Ran } from './ports.js'
import { fail, failUsageLimit } from './engineTypes.js'
import type { EngineFailure, FailureKind, Result } from './engineTypes.js'
import { buildTail, readSignals } from './limitSignals.js'
import type { Signals } from './limitSignals.js'
import { classifyUsageLimit, isAdminPause } from './usageLimit.js'
import { isEmptyUsage, readUsage } from './usage.js'
import type { RunUsage } from './usage.js'

export type Envelope = {
  /** The model's final answer. */
  text: string
  costUsd: number | null
  /** What the run reported using: tokens, cost, turns, time and models, each only when `claude` gave it. */
  usage: RunUsage
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type Failed = { ok: false; failure: EngineFailure }

/** The failure for a run whose failed output was read as text: an admin switch-off, a limit, or neither. */
function classified(
  text: string,
  signals: Signals,
  ran: Ran,
  envelope: Record<string, unknown> | null,
): Failed | null {
  if (isAdminPause(text))
    return fail('admin-pause', 'Claude is switched off for this account by an administrator')
  const hit = classifyUsageLimit(text)
  if (hit === null) return null
  const result = failUsageLimit(hit)
  result.failure.tail = buildTail(ran, envelope, signals)
  if (signals.seen && !signals.rateLimit) result.failure.disagree = 'limit-without-signal'
  return result
}

/** An ordinary failure of a run nobody recognised: a lone rate-limit signal is a throttle; either way the tail is kept. */
function unrecognised(
  kind: FailureKind,
  detail: string,
  ran: Ran,
  envelope: Record<string, unknown> | null,
  signals: Signals,
): Failed {
  const tail = buildTail(ran, envelope, signals)
  if (signals.rateLimit) {
    const failure = fail('throttle', 'Claude reported a rate limit without a usage-limit message')
    failure.failure.disagree = 'signal-without-limit'
    failure.failure.tail = tail
    return failure
  }
  const failure = fail(kind, detail)
  failure.failure.tail = tail
  return failure
}

/** The ways a run fails before its output is looked at: cancelled, out of time, cut, or ended by a signal. */
export function ranFailure(ran: Ran): Failed | null {
  if (ran.aborted) return fail('aborted', 'the run was cancelled')
  if (ran.timedOut)
    return fail(
      'timeout',
      ran.killed ? 'ignored the request to stop and was killed' : 'ran out of time',
    )
  if (ran.truncated) return fail('truncated', 'the output was larger than the cap and was cut')
  if (ran.exit.signal !== null) return fail('killed-by-signal', `ended by ${ran.exit.signal}`)
  return null
}

/**
 * What a run with no readable result left behind: a clean exit is a malformed output (`detail`); a
 * failed exit is a usage limit if its output says so, otherwise an exit code. `scanText` is the
 * text read for a limit, and `own` the standard output the tail and the structured signals are
 * built from. A stream passes claude's own lines for both, never the raw output, whose `user`
 * lines carry the pull request's file text.
 */
export function noResult(
  ran: Ran,
  detail: string,
  scanText: string = ran.stdout,
  own: string = ran.stdout,
): Failed {
  const kept: Ran = { ...ran, stdout: own }
  const signals = readSignals(own)
  if (ran.exit.code === 0) return unrecognised('not-json', detail, kept, null, signals)
  const known = classified(`${scanText}\n${ran.stderr}`, signals, kept, null)
  if (known !== null) return known
  return unrecognised('exit-code', `claude exited with code ${ran.exit.code}`, kept, null, signals)
}

export function parseEnvelope(ran: Ran): Result<Envelope> {
  const early = ranFailure(ran)
  if (early !== null) return early
  let parsed: unknown
  try {
    parsed = JSON.parse(ran.stdout)
  } catch {
    return noResult(ran, `the output was not JSON (${ran.stdout.length} characters)`)
  }
  return parseResultObject(parsed, ran)
}

/**
 * The checks on a parsed `result` object, whether it came alone (`--output-format json`) or as the
 * last line of a stream. `moreText` is further text claude itself wrote in the same run (a
 * stream's system lines), read for a usage limit only when the run failed; the model's words and
 * tool results are never passed here. `own` is the standard output a failure's tail and signals
 * are built from (a stream passes claude's own lines).
 */
export function parseResultObject(
  parsed: unknown,
  ran: Ran,
  moreText = '',
  own: string = ran.stdout,
): Result<Envelope> {
  const result = checkResultObject(parsed, ran, moreText, own)
  if (!result.ok && isRecord(parsed)) {
    // A failed run that still reported a cost was billed for it.
    const cost = parsed.total_cost_usd
    if (typeof cost === 'number' && Number.isFinite(cost) && cost > 0) {
      result.failure.spentUsd = cost
    }
  }
  if (!result.ok && isRecord(parsed)) {
    // A failed run's result line still says what it used.
    const usage = readUsage(parsed)
    if (!isEmptyUsage(usage)) result.failure.usage = usage
  }
  return result
}

function checkResultObject(
  parsed: unknown,
  ran: Ran,
  moreText: string,
  own: string,
): Result<Envelope> {
  const kept: Ran = { ...ran, stdout: own }
  if (!isRecord(parsed) || parsed.type !== 'result' || typeof parsed.subtype !== 'string') {
    return unrecognised(
      'bad-envelope',
      'the JSON is not a result envelope',
      kept,
      isRecord(parsed) ? parsed : null,
      readSignals(own),
    )
  }
  if (parsed.subtype.toLowerCase().includes('budget')) {
    return fail('budget', 'the spending cap was reached')
  }
  if (parsed.is_error !== false || parsed.subtype !== 'success') {
    const signals = readSignals(own)
    if (ran.exit.code !== 0 || parsed.is_error === true) {
      const message = typeof parsed.result === 'string' ? parsed.result : ''
      const error = typeof parsed.error === 'string' ? parsed.error : ''
      const known = classified(
        `${message}\n${error}\n${moreText}\n${ran.stderr}`,
        signals,
        kept,
        parsed,
      )
      if (known !== null) return known
    }
    return unrecognised('engine-error', 'the engine reported an error', kept, parsed, signals)
  }
  if (ran.exit.code !== 0)
    return unrecognised(
      'exit-code',
      `claude exited with code ${ran.exit.code} with a success envelope`,
      kept,
      parsed,
      readSignals(own),
    )
  if (typeof parsed.result !== 'string')
    return fail('bad-envelope', 'the envelope has no text result')
  const cost = parsed.total_cost_usd
  return {
    ok: true,
    value: {
      text: parsed.result,
      costUsd: typeof cost === 'number' ? cost : null,
      usage: readUsage(parsed),
    },
  }
}
