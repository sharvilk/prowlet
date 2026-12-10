// `prowlet findings`, `prowlet dismiss-finding` and `prowlet undismiss-finding`: the findings that hold a pull
// request's approval, and the owner's decision that one of them is not a problem. All of it is recorded on this Mac;
// nothing is written on GitHub until the next review posts.
//
//   findings <owner/repo#N>                          the newest review record's holding findings, F1, F2, ... and the dismissed ones
//   dismiss-finding <owner/repo#N> F2 --reason "..." F2 stops holding the approval of that pull request; a review of it is queued
//   undismiss-finding <owner/repo#N> F2              F2 holds again (an id D1 names a dismissal the newest record no longer shows)
//
// A dismissal is for that pull request only. Each dismissal and each undo writes one line to `prowlet log` (fixed
// words and the id, never the finding's text).

import type { CommandContext, Io } from './commands.js'
import type { ProwletConfig } from './config.js'
import { askReview } from './command-review.js'
import {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  parsePullRef,
  usage,
  withState,
} from './command-common.js'
import { cleanReason, entryById, findingsViewOf, holdSettingsOf } from './findingDismissals.js'
import type { FindingsView } from './findingDismissals.js'
import { shortSha } from './history.js'
import { cleanLine } from './notifyEvent.js'
import type { WatchStore } from './watch-ports.js'
import { formatLocal } from './zonedTime.js'

const FINDINGS_SYNOPSIS = 'findings <owner/repo#N>'
const DISMISS_SYNOPSIS = 'dismiss-finding <owner/repo#N> <id> --reason "<text>"'
const UNDISMISS_SYNOPSIS = 'undismiss-finding <owner/repo#N> <id>'

export const FINDING_DISMISSED_LOG = (id: string): string =>
  `you dismissed finding ${id} of this pull request on this Mac: it no longer holds the approval`
export const FINDING_UNDISMISSED_LOG = (id: string): string =>
  `you undid the dismissal of finding ${id} of this pull request: it holds the approval again`

const NOT_ON_GITHUB = 'nothing changes on GitHub until the next review posts'

type Pull = { repo: string; number: number }

const label = (ref: Pull): string => `${ref.repo}#${ref.number}`

/** The pull request's findings view, or the line that says why there is none. */
function read(
  store: WatchStore,
  config: ProwletConfig,
  ref: Pull,
): { ok: true; view: FindingsView } | { ok: false; message: string } {
  const view = findingsViewOf(
    store.getLatestReviewRecord(ref.repo, ref.number),
    holdSettingsOf(config, ref.repo),
    store.listDismissals(ref.repo, ref.number),
  )
  if (view === null) {
    return {
      ok: false,
      message: `${label(ref)} has no review record on this Mac, so it has no findings`,
    }
  }
  return { ok: true, view }
}

function say(io: Io, lines: readonly string[]): void {
  io.out(`${lines.join('\n')}\n`)
}

export async function findingsCommand(context: CommandContext): Promise<number> {
  const [text, ...rest] = context.args
  const ref = text === undefined || rest.length > 0 ? null : parsePullRef(text)
  if (ref === null) return usage(context, FINDINGS_SYNOPSIS)
  return withState(context, async ({ config, store }) => {
    const found = read(store, config, ref)
    if (!found.ok) {
      context.io.err(`prowlet: ${found.message}\n`)
      return EXIT_FAILED
    }
    const { view } = found
    const zone = config.schedule.timeZone
    const at = (ms: number): string => formatLocal(ms, zone)
    const open = view.holding.filter((finding) => finding.dismissed === null).length
    const lines = [
      view.holding.length === 0
        ? `${label(ref)}: no finding holds the approval in its newest review (head ${shortSha(view.head)})`
        : `${label(ref)}: ${open} of ${view.holding.length} findings hold the approval in its newest review (head ${shortSha(view.head)})`,
    ]
    for (const finding of view.holding) {
      lines.push(`  ${finding.id}  ${finding.severity}  ${finding.path}  ${finding.title}`)
      if (finding.dismissed !== null) {
        lines.push(
          `      dismissed by you ${at(finding.dismissed.at)}: ${finding.dismissed.reason}`,
        )
      }
    }
    if (view.gone.length > 0) {
      lines.push('dismissed, and not in the newest review:')
      for (const entry of view.gone) {
        lines.push(`  ${entry.id}  ${entry.title}`)
        lines.push(`      dismissed by you ${at(entry.at)}: ${entry.reason}`)
      }
    }
    say(context.io, lines)
    return EXIT_OK
  })
}

/** The words after `--reason`, or null when the arguments are not exactly a pull request, an id and a reason. */
function dismissArgs(args: readonly string[]): { ref: Pull; id: string; reason: string } | null {
  const [text, id, flag, reason, ...rest] = args
  if (text === undefined || id === undefined || flag !== '--reason' || reason === undefined) {
    return null
  }
  if (rest.length > 0) return null
  const ref = parsePullRef(text)
  return ref === null ? null : { ref, id, reason }
}

export async function dismissFindingCommand(context: CommandContext): Promise<number> {
  const given = dismissArgs(context.args)
  if (given === null) return usage(context, DISMISS_SYNOPSIS)
  const { ref, id } = given
  const reason = cleanReason(given.reason)
  if (reason === '') {
    context.io.err(
      'prowlet: a reason is needed: say why the finding is not a problem (--reason "<text>")\n',
    )
    return EXIT_USAGE
  }
  return withState(context, async ({ config, store }) => {
    const found = read(store, config, ref)
    if (!found.ok) {
      context.io.err(`prowlet: ${found.message}\n`)
      return EXIT_FAILED
    }
    const entry = entryById(found.view, id)
    if (entry === undefined || entry.kind !== 'holding') {
      context.io.err(
        `prowlet: ${label(ref)} has no finding ${id.toUpperCase()}; \`prowlet findings ${label(ref)}\` lists them\n`,
      )
      return EXIT_FAILED
    }
    const { finding } = entry
    const now = context.ports.clock.now()
    if (finding.dismissed !== null) {
      context.io.out(`${finding.id} of ${label(ref)} is already dismissed; nothing changed\n`)
      return EXIT_OK
    }
    store.dismissFinding({
      repo: ref.repo,
      number: ref.number,
      fingerprint: finding.key,
      title: cleanLine(finding.title, 300),
      reason,
      now,
    })
    store.addEvent(
      {
        kind: 'finding_dismissed',
        repo: ref.repo,
        number: ref.number,
        headSha: found.view.head,
        detail: FINDING_DISMISSED_LOG(finding.id),
      },
      now,
    )
    const answered: string[] = []
    const code = await askReview(
      {
        ...context,
        args: [],
        io: { out: (text) => answered.push(text), err: (text) => answered.push(text) },
      },
      config,
      store,
      ref,
    )
    const review = answered
      .join(' ')
      .replace(/^prowlet: /, '')
      .replace(/\s+/g, ' ')
      .trim()
    const queued =
      code === EXIT_OK
        ? `asking for a review of it: ${review}`
        : `no review could be queued (${review}); ask for one with \`prowlet review ${label(ref)}\``
    context.io.out(
      `dismissed ${finding.id} of ${label(ref)} on this Mac only: the next review of it will not hold the approval on it; ${NOT_ON_GITHUB}; ${queued}\n`,
    )
    return EXIT_OK
  })
}

export async function undismissFindingCommand(context: CommandContext): Promise<number> {
  const [text, id, ...rest] = context.args
  const ref = text === undefined || rest.length > 0 ? null : parsePullRef(text)
  if (ref === null || id === undefined) return usage(context, UNDISMISS_SYNOPSIS)
  return withState(context, async ({ config, store }) => {
    const found = read(store, config, ref)
    if (!found.ok) {
      context.io.err(`prowlet: ${found.message}\n`)
      return EXIT_FAILED
    }
    const entry = entryById(found.view, id)
    if (entry === undefined) {
      context.io.err(
        `prowlet: ${label(ref)} has no finding ${id.toUpperCase()}; \`prowlet findings ${label(ref)}\` lists them\n`,
      )
      return EXIT_FAILED
    }
    const key = entry.kind === 'holding' ? entry.finding.key : entry.entry.key
    const shownId = entry.kind === 'holding' ? entry.finding.id : entry.entry.id
    const dismissed = entry.kind === 'holding' ? entry.finding.dismissed !== null : true
    const now = context.ports.clock.now()
    if (!dismissed || !store.revokeDismissal(ref.repo, ref.number, key, now)) {
      context.io.err(`prowlet: ${shownId} of ${label(ref)} is not dismissed\n`)
      return EXIT_FAILED
    }
    store.addEvent(
      {
        kind: 'finding_undismissed',
        repo: ref.repo,
        number: ref.number,
        headSha: found.view.head,
        detail: FINDING_UNDISMISSED_LOG(shownId),
      },
      now,
    )
    context.io.out(
      `undid the dismissal of ${shownId} of ${label(ref)}: the next review of it holds the approval on it again; ${NOT_ON_GITHUB}\n`,
    )
    return EXIT_OK
  })
}
