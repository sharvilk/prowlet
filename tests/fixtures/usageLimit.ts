// What `claude -p` prints when the seat's usage limit is reached.
//
// `RECORDED_PRINT_LIMIT` is a real one: the exit code, the `rate_limit_event` line, the fields of the result line
// and its text, as kept by `prowlet log --failure` on 2026-12-24 (claude 2.1.331, a 5-hour limit). Ids and dates that
// name the seat are replaced.
//
// The others are SYNTHETIC: the interactive client's documented messages (the "You've hit your ... limit · resets ..."
// family and the 85% pre-warning) in wrappers a run could use (an error envelope with `is_error: true`, plain text with
// exit code 1). A limit is read only from a run that failed, so a run that exits 0 with plain text is not here.

import type { Ran } from '../../src/core/ports.js'

const base: Ran = {
  exit: { code: 1, signal: null },
  stdout: '',
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
}

/** A finished run with the given exit code and output. */
export function ranWith(over: Partial<Ran> & { code?: number }): Ran {
  const { code, ...rest } = over
  return { ...base, ...(code === undefined ? {} : { exit: { code, signal: null } }), ...rest }
}

const envelope = (result: string): string =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result, total_cost_usd: 0 })

/** When the recorded limit ended, as the event gives it: 03:10 Pacific, the time its text says. */
export const RECORDED_RESETS_AT_S = 1_798_110_600
const RECORDED_ID = '00000000-0000-4000-8000-000000000000'
export const RECORDED_PRINT_LIMIT = ranWith({
  code: 1,
  stdout: `${[
    {
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'rejected',
        resetsAt: RECORDED_RESETS_AT_S,
        rateLimitType: 'five_hour',
        overageStatus: 'rejected',
        overageDisabledReason: 'member_zero_credit_limit',
        isUsingOverage: false,
        unifiedWindows: {
          five_hour: {
            utilization: 1,
            resetsAt: RECORDED_RESETS_AT_S,
            status: 'rejected',
            surpassedThreshold: 1,
          },
          seven_day: { utilization: 0.21, resetsAt: 1_798_369_200, status: 'allowed' },
        },
      },
      uuid: RECORDED_ID,
      session_id: RECORDED_ID,
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: true,
      result: "You've hit your 5-hour limit · resets 3:10am (America/Los_Angeles)",
      api_error: 'usage_limit_reached',
      api_error_status: 429,
      api_error_type: 'rate_limit_error',
      api_error_origin: 'first_party',
      terminal_reason: 'api_error',
      stop_reason: 'stop_sequence',
      num_turns: 1,
      total_cost_usd: 0,
      duration_ms: 452,
      duration_api_ms: 0,
      uuid: RECORDED_ID,
      session_id: RECORDED_ID,
    },
  ]
    .map((line) => JSON.stringify(line))
    .join('\n')}\n`,
})

/**
 * VERIFIED: seen on 2026-11-25 through the Claude Code agent API (error type `rate_limit`, HTTP 429);
 * the observed text below is verbatim.
 */
export const OBSERVED_FIVE_HOUR_LIMIT =
  "You've hit your 5-hour limit · resets 8pm (America/Los_Angeles)"
/**
 * VERIFIED: seen on 2026-11-27 at about 12:35 Pacific through the Claude Code agent API (error type
 * `rate_limit`, HTTP 429), when an agent request of the loop itself was refused. Like the first sighting
 * it was not seen through `claude -p`.
 */
export const OBSERVED_FIVE_HOUR_LIMIT_1PM =
  "You've hit your 5-hour limit · resets 1pm (America/Los_Angeles)"
/**
 * VERIFIED: seen on 2026-11-27 at about 15:50 Pacific through the Claude Code agent API (error type
 * `rate_limit`, HTTP 429, an Opus request): a weekly limit whose reset is given as a date.
 */
export const OBSERVED_WEEKLY_LIMIT_DATED =
  "You've hit your weekly limit · resets Nov 29 at 3am (America/Los_Angeles)"
/** A 429 with no limit wording: a plain rate-limit error, not a usage limit. */
export const PLAIN_429 = 'API Error: 429 rate_limit_error: Number of request tokens has exceeded'

export const SESSION_LIMIT = "You've hit your session limit · resets 3:45pm"
export const WEEKLY_LIMIT = "You've hit your weekly limit · resets Mon 12:00am"
export const OPUS_LIMIT = "You've hit your Opus limit · resets 3:45pm"
/** A zone in parentheses after the time: unverified, and handled when present. */
export const SESSION_LIMIT_WITH_ZONE =
  "You've hit your session limit · resets 3:45pm (Europe/London)"
export const LIMIT_WITHOUT_TIME = 'Claude usage limit reached. Try again later.'
export const PRE_WARNING = "You've used 85% of your session limit · resets 3:45pm"

/** The same limit message in each wrapper the run could use. */
export const LIMIT_RUNS = {
  'error envelope': ranWith({ code: 1, stdout: envelope(SESSION_LIMIT) }),
  'error envelope, exit 0': ranWith({ code: 0, stdout: envelope(SESSION_LIMIT) }),
  'plain text on stdout, exit 1': ranWith({ code: 1, stdout: `${SESSION_LIMIT}\n` }),
  'plain text on stderr, exit 1': ranWith({ code: 1, stderr: `${SESSION_LIMIT}\n` }),
} as const
