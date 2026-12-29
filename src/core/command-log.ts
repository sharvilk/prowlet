// `prowlet log --failure`: the whole kept tail of the newest failure whose output was not recognised
// as a usage limit, and then the whole kept tail of the newest recognised usage limit (what `claude`
// printed, cleaned and cut), so real wordings, and where a limit's fields appear, can be learned.
//
// `prowlet log [--last <n>]`: what PRowlet did, oldest first, from the history in the state
// database (the newest `history_rows_kept` rows are kept, when that is set). Each row is a time in your zone, the pull request
// when there is one (marked `(your own)` for one the owner opened), and a fixed sentence: nothing a pull request or the
// model wrote.
//
//   2026-11-25 14:03  acme/api#412  1a2b3c4  review done: 2 findings

import { lookAt } from './lastLook.js'
import { ownPullsOf } from './ownMode.js'
import type { CommandContext } from './commands.js'
import { shortSha } from './history.js'
import { readUnrecognised } from './limitSignals.js'
import type { UnrecognisedFailure } from './watch-types.js'
import { formatLocal } from './zonedTime.js'
import { OWN_MARK } from './command-usage.js'
import { EXIT_OK, usage, withState } from './command-common.js'

export const DEFAULT_LOG_ROWS = 50
const SYNOPSIS = 'log [--last <n> | --failure]'

export async function logCommand(context: CommandContext): Promise<number> {
  const { args } = context
  if (args.length === 1 && args[0] === '--failure') return showFailure(context)
  let rows = DEFAULT_LOG_ROWS
  if (args.length > 0) {
    const n = args.length === 2 && args[0] === '--last' ? Number(args[1]) : NaN
    if (!Number.isInteger(n) || n < 1 || n > Number.MAX_SAFE_INTEGER)
      return usage(context, SYNOPSIS)
    rows = n
  }
  return withState(context, async ({ config, store }) => {
    const events = store.listEvents(rows)
    if (events.length === 0) {
      context.io.out('nothing has happened yet\n')
      return EXIT_OK
    }
    const openedByOwner = ownPullsOf(store, config.github.account)
    const lines = events.map((e) => {
      const own = openedByOwner(e.repo, e.number) ? `  ${OWN_MARK}` : ''
      const what =
        e.repo === null
          ? ''
          : `${e.number === null ? e.repo : `${e.repo}#${e.number}`}${e.headSha === null ? '' : `  ${shortSha(e.headSha)}`}${own}  `
      return `${formatLocal(e.at, config.schedule.timeZone)}  ${what}${lookAt(e.detail).text}`
    })
    context.io.out(`${lines.join('\n')}\n`)
    return EXIT_OK
  })
}

function showFailure(context: CommandContext): Promise<number> {
  return withState(context, ({ config, store }) => {
    const state = store.getState()
    const zone = config.schedule.timeZone
    const section = (title: string, failure: UnrecognisedFailure): string[] => {
      const { tail } = failure
      return [
        `=== ${title} ===`,
        `${formatLocal(failure.at, zone)}  ${failure.job}  ${failure.kind}  exit ${tail.exit}`,
        ...(tail.envelope === null
          ? []
          : ['--- envelope fields (without the text) ---', tail.envelope]),
        ...(tail.events.length === 0 ? [] : ['--- structured events ---', ...tail.events]),
        '--- final standard-output message (last 4000 characters) ---',
        tail.stdout,
        '--- standard error (last 4000 characters) ---',
        tail.stderr,
      ]
    }
    const unrecognised = readUnrecognised(state.lastUnrecognisedFailure)
    const limit = readUnrecognised(state.lastLimitTail)
    if (unrecognised === null && limit === null) {
      context.io.out('no failure output has been kept\n')
      return Promise.resolve(EXIT_OK)
    }
    const lines = [
      ...(unrecognised === null
        ? []
        : section('newest failure that was not recognised', unrecognised)),
      ...(limit === null ? [] : section('newest usage limit that was recognised', limit)),
    ]
    context.io.out(`${lookAt(lines.join('\n')).text}\n`)
    return Promise.resolve(EXIT_OK)
  })
}
