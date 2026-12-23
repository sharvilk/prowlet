// `prowlet pause` and `prowlet resume`: a switch kept in the state database. While it is on the
// scheduler starts no review; the watcher keeps finding and queueing requests, so nothing is lost.
// It survives restarts and applies to every process that uses the state folder.

import { standingSentence } from './changeRequests.js'
import type { CommandContext } from './commands.js'
import { formatAge } from './history.js'
import { inQuietHours } from './scheduler.js'
import { ASKED_CHECK_GAP_MS, readUsagePause, waitInForce } from './usageLimit.js'
import { EXIT_OK, usage, withState } from './command-common.js'

/** The line about the requests for changes that still stand while PRowlet is paused; empty when none does or the ledger cannot be read. */
function standingLine(store: {
  listStandingChangeRequests(): { repo: string; number: number }[]
}): string {
  try {
    const sentence = standingSentence(store.listStandingChangeRequests(), true)
    return sentence === '' ? '' : `${sentence}\n`
  } catch {
    return ''
  }
}

export async function pauseCommand(context: CommandContext): Promise<number> {
  if (context.args.length > 0) return usage(context, 'pause')
  return withState(context, async ({ store }) => {
    const now = context.ports.clock.now()
    const state = store.getState()
    if (state.paused) {
      const since = state.pausedAt === null ? '' : ` ${formatAge(now - state.pausedAt)} ago`
      context.io.out(
        `already paused (since${since || ' earlier'}); \`prowlet resume\` starts reviewing again\n${standingLine(store)}`,
      )
      return EXIT_OK
    }
    store.patchState({ paused: true, pausedAt: now })
    store.addEvent(
      { kind: 'paused', repo: null, number: null, headSha: null, detail: 'you paused reviewing' },
      now,
    )
    context.io.out(
      `paused: no review starts until \`prowlet resume\`; requests are still found and queued\n${standingLine(store)}`,
    )
    return EXIT_OK
  })
}

/** When Claude is asked and what follows, for a `resume` during a usage-limit wait. */
function checkSentence(when: string): string {
  return `${when} whether the usage limit is over: reviews start if it answers; if not, PRowlet goes on waiting and checks every 15 minutes`
}

export async function resumeCommand(context: CommandContext): Promise<number> {
  if (context.args.length > 0) return usage(context, 'resume')
  return withState(context, async ({ store, config }) => {
    const now = context.ports.clock.now()
    const { paused, usageLimit } = store.getState()
    const { pause } = readUsagePause(usageLimit, now)
    const waiting = waitInForce(pause, now)
    if (!paused && !waiting) {
      context.io.out('not paused\n')
      return EXIT_OK
    }
    // A pause PRowlet made itself starts the re-limit count again, so the first limit after
    // `resume` is not already the sixth limit in a row. A wait in force also gets a check asked for.
    store.patchState({
      ...(paused ? { paused: false, pausedAt: null, pausedFor: null } : {}),
      ...(pause === null
        ? {}
        : {
            usageLimit: {
              ...pause,
              ...(paused ? { relimits: 0 } : {}),
              ...(waiting ? { asked: true } : {}),
            },
          }),
    })
    if (paused) {
      store.addEvent(
        {
          kind: 'resumed',
          repo: null,
          number: null,
          headSha: null,
          detail: 'you resumed reviewing',
        },
        now,
      )
    }
    if (!waiting) {
      context.io.out('resumed: reviews start again when the schedule allows\n')
      return EXIT_OK
    }
    const running = (await context.ports.app.lock.inspect()).held
    const { quietHours, timeZone } = config.schedule
    const since = pause.checkedAt === undefined ? null : now - pause.checkedAt
    const when = !running
      ? 'the service is not running; when it starts, Claude is asked'
      : quietHours !== null && inQuietHours(now, quietHours, timeZone)
        ? 'it is quiet hours; when they end, Claude is asked'
        : since !== null && since >= 0 && since < ASKED_CHECK_GAP_MS
          ? 'within a minute, Claude is asked'
          : 'Claude is asked now'
    context.io.out(`${paused ? 'resumed: ' : ''}${checkSentence(when)}\n`)
    return EXIT_OK
  })
}
