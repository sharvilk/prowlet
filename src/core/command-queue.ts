// `prowlet queue`: the jobs by state, newest information first within a state. Only ids, ages and
// fixed sentences are printed: a pull request's title never is.
//
//   reviewing (1)
//     acme/api#412  1a2b3c4  changed 3 min ago   (since the job last changed state)
//   queued (2)  ...
//   backlog (5)   found at the first start; `prowlet review <repo>#<number>` asks for one
//   failed (1)
//     acme/api#9    9f8e7d6  changed 2 h ago  the review ran out of time
//   done, dropped, superseded: only those from today (your time zone)

import { isOwnPull } from './publication-policy.js'
import type { CommandContext } from './commands.js'
import { failureSentence, formatAge, shortSha } from './history.js'
import { OWN_WAITS_WORDS, QUEUE_SECTIONS, WAITS_WORDS } from './stateWords.js'
import { waitingFacts } from './queueWaits.js'
import type { LineState } from './queueWaits.js'
import { reviewPlaces } from './scheduler.js'
import type { QueuedJob } from './watch-types.js'
import { localDay } from './zonedTime.js'
import { EXIT_OK, usage, withState } from './command-common.js'

/** At most this many rows per state; the rest are counted. */
export const ROWS_PER_STATE = 50

const ASK = '`prowlet review <owner/repo#N>`'

export async function queueCommand(context: CommandContext): Promise<number> {
  if (context.args.length > 0) return usage(context, 'queue')
  return withState(context, async ({ config, store }) => {
    const now = context.ports.clock.now()
    const zone = config.schedule.timeZone
    const today = localDay(now, zone)
    const jobs = store.listJobs()
    const state = store.getState()
    const running = (await context.ports.app.lock.inspect()).held
    const line: LineState = { ...state, places: running ? reviewPlaces(config.schedule) : 1 }
    const out: string[] = []
    for (const section of QUEUE_SECTIONS) {
      let rows = jobs.filter((j) => j.state === section.state)
      if (section.today === true) rows = rows.filter((j) => localDay(j.updatedAt, zone) === today)
      if (rows.length === 0) continue
      rows.sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
      out.push(
        `${section.title} (${rows.length})${section.note === undefined ? '' : `  ${section.note.replace('{ask}', ASK)}`}`,
      )
      const shown = rows.slice(0, ROWS_PER_STATE)
      // The sentence after `changed <age> ago` lines up whatever the longest age is.
      const width = Math.max(...shown.map((job) => changedText(job, now).length))
      for (const job of shown) out.push(`  ${describe(job, now, width, jobs, line)}`)
      if (rows.length > ROWS_PER_STATE) out.push(`  ... and ${rows.length - ROWS_PER_STATE} more`)
    }
    context.io.out(out.length === 0 ? 'nothing in the queue\n' : `${out.join('\n')}\n`)
    return EXIT_OK
  })
}

function changedText(job: QueuedJob, now: number): string {
  return `changed ${formatAge(now - job.updatedAt)} ago`
}

function describe(
  job: QueuedJob,
  now: number,
  width: number,
  jobs: readonly QueuedJob[],
  line: LineState,
): string {
  const head = `${`${job.repo}#${job.number}`.padEnd(24)}  ${shortSha(job.headSha)}`
  const changed = changedText(job, now)
  if (job.state === 'failed' || job.state === 'dropped') {
    return `${head}  ${changed.padEnd(width)}  ${failureSentence(job.failure, isOwnPull(job.author, line.login))}`
  }
  if (job.state === 'done' && job.findings !== null) {
    return `${head}  ${changed.padEnd(width)}  ${job.findings} ${job.findings === 1 ? 'finding' : 'findings'}`
  }
  if (job.state !== 'queued') return `${head}  ${changed}`
  const { own, waits } = waitingFacts(job, jobs, line)
  const after = own ? `  ${OWN_WAITS_WORDS}` : ''
  return `${head}  ${changed}${after}${waits === undefined ? '' : `  ${WAITS_WORDS[waits]}`}`
}
