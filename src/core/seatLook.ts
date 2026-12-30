// Notices that another Claude account was signed in while the queue waits for a usage limit.
//
//   loop turn ─► kick() ─► a wait in force, a minute since the last look? ─► `claude auth status`, not awaited
//                                                                              │
//                          fingerprint of address and organisation ◄───────────┘
//                                   ├ unknown                  nothing changes
//                                   ├ first of this wait       noted beside the wait
//                                   ├ the same                 nothing changes
//                                   └ another                  noted, the check marked due, the loop woken
//
// The check itself is `scheduling.ts`'s, which asks Claude. PRowlet never switches accounts. Only the fingerprint is
// stored: the address and the organisation are read and hashed, and are never logged, shown or put in an error. The
// address is also held in memory as a fact of this computer, to be taken out of what PRowlet writes.
// A look runs beside the loop, one at a time, so one that hangs holds up nothing; it ends at its own limit or a stop.

import { ask, checkContext, parseClaudeStatus } from './init-checks.js'
import { useAccountEmail } from './localFacts.js'
import type { Clock, Ports } from './ports.js'
import { inQuietHours } from './scheduler.js'
import type { ScheduleConfig } from './scheduler.js'
import { nextCheckAt, readUsagePause, waitInForce } from './usageLimit.js'
import type { UsagePause } from './usageLimit.js'
import type { WatchStore } from './watch-ports.js'

/** How long after one look the next is due. */
export const LOOK_EVERY_MS = 60_000
/** How long `claude auth status` may take. */
export const LOOK_TIMEOUT_MS = 10_000
/** How long a `claude` that ignores the request to end is given before it is killed. */
const LOOK_GRACE_MS = 2_000
/** A sign-in by API key is not a seat that can be switched. */
const API_KEY = /api.?key/i

type Account = {
  /** Whether `claude` said who is signed in, nobody included. */
  answered: boolean
  fields: Record<string, unknown> | null
}

/**
 * What `claude auth status` says of the account signed in now: no fields when there is none to speak of (signed out, an
 * API key, an answer that is not the JSON expected, a run that failed, timed out or was stopped, or no `claude`). Run
 * like the sign-in check of `init` and `doctor`. The account's address becomes a fact of this computer (localFacts.ts),
 * so nothing PRowlet writes from then on holds it. It never rejects.
 */
async function lookAtAccount(
  ports: Pick<Ports, 'processes' | 'setup'>,
  signal: AbortSignal,
): Promise<Account> {
  const unread: Account = { answered: false, fields: null }
  try {
    const { claude, serviceEnv } = await checkContext(ports)
    if (claude === undefined || signal.aborted) return unread
    const status = await ask(ports, claude, ['auth', 'status'], serviceEnv, {
      timeoutMs: LOOK_TIMEOUT_MS,
      graceMs: LOOK_GRACE_MS,
      signal,
      group: true,
    })
    // signed out, it still answers in JSON, with an exit code of its own
    const fields = parseClaudeStatus(status.stdout)
    if (fields === null || (!status.ok && fields['loggedIn'] !== false)) return unread
    if (fields['loggedIn'] === false || API_KEY.test(String(fields['authMethod']))) {
      return { answered: true, fields: null }
    }
    useAccountEmail(fields['email'])
    return { answered: true, fields }
  } catch {
    return unread
  }
}

/** Reads the signed-in account's address, to be taken out of what PRowlet writes; whether `claude` answered. */
export const rememberAccount = async (
  ports: Pick<Ports, 'processes' | 'setup'>,
  signal: AbortSignal,
): Promise<boolean> => (await lookAtAccount(ports, signal)).answered

/**
 * The fingerprint of the account signed in to `claude` now, or null when it cannot be told: nothing `lookAtAccount` reads,
 * or an answer that names neither an address nor an organisation. It never rejects.
 */
export async function readSeat(
  ports: Pick<Ports, 'processes' | 'setup' | 'fingerprint'>,
  signal: AbortSignal,
): Promise<string | null> {
  const { fields } = await lookAtAccount(ports, signal)
  if (fields === null) return null
  const [email, org] = [fields['email'], fields['orgId']].map((value) =>
    typeof value === 'string' && value !== '' ? value : null,
  )
  if (email === null && org === null) return null
  try {
    return ports.fingerprint(JSON.stringify([email, org]))
  } catch {
    return null
  }
}

export type SeatLook = {
  /** Starts a look when one is due, and returns at once. */
  kick(): void
  /**
   * How the loop may sleep while a wait is in force: `most` ms at the longest, so the next look and the next check are on
   * time, and `woken` aborts when another account is seen. Undefined when no look is coming.
   */
  rest(): { most: number; woken: AbortSignal } | undefined
  /** Resolves when no look is running. */
  settled(): Promise<void>
}

export function createSeatLook(deps: {
  clock: Clock
  store: Pick<WatchStore, 'getState' | 'patchState'>
  /** Ends the look in flight; what it found is then dropped. */
  stop: AbortSignal
  /** A dry run never looks. */
  dry: boolean
  /** The quiet hours and zone in force now. */
  hours(): Pick<ScheduleConfig, 'quietHours' | 'timeZone'>
  read(signal: AbortSignal): Promise<string | null>
}): SeatLook {
  const { clock, store } = deps
  let woken = new AbortController()
  let running: Promise<void> | null = null
  /** When the last look started, and for which limit: a new limit is looked at straight away. */
  let last: { at: number; limit: number } | null = null

  /** The wait a look may be made for: in force, and reviewing not paused. */
  const wait = (): UsagePause | null => {
    const { paused, usageLimit } = store.getState()
    const { pause } = readUsagePause(usageLimit, clock.now())
    return !paused && waitInForce(pause, clock.now()) ? pause : null
  }

  /** How long until the next look for this wait; a clock set back makes it due. */
  const dueIn = (pause: UsagePause): number => {
    const now = clock.now()
    if (last === null || last.limit !== pause.at || now < last.at) return 0
    return Math.max(0, last.at + LOOK_EVERY_MS - now)
  }

  const note = (seat: string): void => {
    const pause = wait()
    if (pause === null || pause.seat === seat) return
    if (pause.seat === undefined) {
      store.patchState({ usageLimit: { ...pause, seat } })
      return
    }
    // the doubling of the gap between checks belongs to the other account
    const rest = { ...pause }
    delete rest.early
    store.patchState({ usageLimit: { ...rest, seat, switched: true } })
    woken.abort()
  }

  return {
    kick() {
      // the turn that starts here reads the stored wait, so an earlier wake is used up
      if (woken.signal.aborted) woken = new AbortController()
      if (deps.dry || deps.stop.aborted || running !== null) return
      const pause = wait()
      const { quietHours, timeZone } = deps.hours()
      if (pause === null || dueIn(pause) > 0) return
      if (quietHours !== null && inQuietHours(clock.now(), quietHours, timeZone)) return
      last = { at: clock.now(), limit: pause.at }
      running = (async () => {
        try {
          const seat = await deps.read(deps.stop)
          if (seat !== null && !deps.stop.aborted) note(seat)
        } catch {
          // a state database that cannot be read or written fails the loop's own turn, which reports it
        } finally {
          running = null
        }
      })()
    },

    rest() {
      const pause = deps.dry ? null : wait()
      if (pause === null) return undefined
      // due and not started (one is running, or quiet hours): a whole interval, for the look and for the check alike
      const now = clock.now()
      const check = nextCheckAt(pause, now)
      const toCheck = check === null || check <= now ? LOOK_EVERY_MS : check - now
      return { most: Math.min(dueIn(pause) || LOOK_EVERY_MS, toCheck), woken: woken.signal }
    },

    settled() {
      return running ?? Promise.resolve()
    },
  }
}
