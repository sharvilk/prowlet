// `prowlet findings`, `prowlet dismiss-finding` and `prowlet undismiss-finding`: the findings that hold a pull
// request's approval, and the owner's decision that one of them is not a problem. All of it is recorded on this Mac;
// nothing is written on GitHub until the next review posts.
//
//   findings <owner/repo#N>                          the newest review record's holding findings, F1, F2, ... and the dismissed ones
//   dismiss-finding <owner/repo#N> F2 --reason "..." F2 stops holding the approval of that pull request; a review of it is queued
//   undismiss-finding <owner/repo#N> F2              F2 holds again (an id D1 names a dismissal the newest record no longer shows)
//
// Ids are positions in the newest review record, so the terminal and the window also send `--head <sha>` (the head of
// that record) and `--ref <code>` (the finding's `ref`, a short code of its fingerprint) with the id; when either no
// longer matches, the command refuses and changes nothing. Typed by hand, both are optional.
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
import type { FindingsView, GoneDismissal, HoldingFinding } from './findingDismissals.js'
import { shortSha } from './history.js'
import { cleanLine } from './notifyEvent.js'
import type { WatchStore } from './watch-ports.js'
import { formatLocal } from './zonedTime.js'

const FINDINGS_SYNOPSIS = 'findings <owner/repo#N>'
const DISMISS_SYNOPSIS =
  'dismiss-finding <owner/repo#N> <id> --reason "<text>" [--head <sha> --ref <code>]'
const UNDISMISS_SYNOPSIS = 'undismiss-finding <owner/repo#N> <id> [--head <sha> --ref <code>]'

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

type Entry = { kind: 'holding'; finding: HoldingFinding } | { kind: 'gone'; entry: GoneDismissal }

/** What the owner was looking at when they chose a finding: the record's head and the finding's `ref`. Either may be absent. */
type Seen = { head?: string; ref?: string }

type Parsed = { ref: Pull; id: string; flags: Map<string, string> }

/** The pull request, the id and the `--flag value` pairs after them, or null when the arguments are anything else. */
function parseFindingArgs(args: readonly string[], flags: readonly string[]): Parsed | null {
  const [text, id, ...rest] = args
  if (text === undefined || id === undefined || rest.length % 2 !== 0) return null
  const ref = parsePullRef(text)
  if (ref === null) return null
  const given = new Map<string, string>()
  for (let at = 0; at < rest.length; at += 2) {
    const flag = rest[at] as string
    const value = rest[at + 1] as string
    if (!flags.includes(flag) || given.has(flag)) return null
    given.set(flag, value)
  }
  return { ref, id, flags: given }
}

type Found = { config: ProwletConfig; store: WatchStore; view: FindingsView; entry: Entry }

/**
 * Reads the findings view, then finds the entry an id names and checks it is the one the owner was shown: the same
 * head, and the same finding. Answers the refusal's sentence otherwise. `gone` ids are refused here when `allowGone` is false.
 */
async function withEntry(
  context: CommandContext,
  ref: Pull,
  id: string,
  seen: Seen,
  allowGone: boolean,
  work: (found: Found) => Promise<number>,
): Promise<number> {
  return withState(context, async ({ config, store }) => {
    const refuse = (message: string): number => {
      context.io.err(`prowlet: ${message}\n`)
      return EXIT_FAILED
    }
    const found = read(store, config, ref)
    if (!found.ok) return refuse(found.message)
    const { view } = found
    const changed = `the findings of ${label(ref)} changed since you looked; run \`prowlet findings ${label(ref)}\` again`
    if (seen.head !== undefined && seen.head !== view.head) return refuse(changed)
    const entry = entryById(view, id)
    if (entry === undefined) {
      return refuse(
        `${label(ref)} has no finding ${id.toUpperCase()}; \`prowlet findings ${label(ref)}\` lists them`,
      )
    }
    const entryRef = entry.kind === 'holding' ? entry.finding.ref : entry.entry.ref
    if (seen.ref !== undefined && seen.ref !== entryRef) return refuse(changed)
    if (entry.kind === 'gone' && !allowGone) {
      return refuse(
        `${entry.entry.id} is a dismissal the newest review no longer shows; undo it with \`prowlet undismiss-finding ${label(ref)} ${entry.entry.id}\``,
      )
    }
    return work({ config, store, view, entry })
  })
}

const seenOf = (flags: ReadonlyMap<string, string>): Seen => ({
  ...(flags.has('--head') ? { head: flags.get('--head') as string } : {}),
  ...(flags.has('--ref') ? { ref: flags.get('--ref') as string } : {}),
})

export async function dismissFindingCommand(context: CommandContext): Promise<number> {
  const given = parseFindingArgs(context.args, ['--reason', '--head', '--ref'])
  const text = given?.flags.get('--reason')
  if (given === null || text === undefined) return usage(context, DISMISS_SYNOPSIS)
  const { ref, id } = given
  const reason = cleanReason(text)
  if (reason === '') {
    context.io.err(
      'prowlet: a reason is needed: say why the finding is not a problem (--reason "<text>")\n',
    )
    return EXIT_USAGE
  }
  return withEntry(
    context,
    ref,
    id,
    seenOf(given.flags),
    false,
    async ({ config, store, view, entry }) => {
      if (entry.kind !== 'holding') return EXIT_FAILED
      const { finding } = entry
      const now = context.ports.clock.now()
      const shown = `${finding.id} (${finding.title}) of ${label(ref)}`
      if (finding.dismissed !== null) {
        context.io.out(`${shown} is already dismissed; nothing changed\n`)
        return EXIT_OK
      }
      // An earlier dismissal that no longer reaches this finding is replaced by one at its present rating.
      if (finding.raised !== null) store.revokeDismissal(ref.repo, ref.number, finding.key, now)
      store.dismissFinding({
        repo: ref.repo,
        number: ref.number,
        fingerprint: finding.key,
        title: cleanLine(finding.title, 300),
        reason,
        severity: finding.severity,
        security: finding.security,
        headSha: view.head,
        now,
      })
      store.addEvent(
        {
          kind: 'finding_dismissed',
          repo: ref.repo,
          number: ref.number,
          headSha: view.head,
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
        `dismissed ${shown} on this Mac only: the next review of it will not hold the approval on it; ${NOT_ON_GITHUB}; ${queued}\n`,
      )
      return EXIT_OK
    },
  )
}

export async function undismissFindingCommand(context: CommandContext): Promise<number> {
  const given = parseFindingArgs(context.args, ['--head', '--ref'])
  if (given === null) return usage(context, UNDISMISS_SYNOPSIS)
  const { ref, id } = given
  return withEntry(context, ref, id, seenOf(given.flags), true, async ({ store, view, entry }) => {
    const key = entry.kind === 'holding' ? entry.finding.key : entry.entry.key
    const shownId = entry.kind === 'holding' ? entry.finding.id : entry.entry.id
    const title = entry.kind === 'holding' ? entry.finding.title : entry.entry.title
    const dismissed = entry.kind === 'holding' ? entry.finding.dismissed !== null : true
    const now = context.ports.clock.now()
    if (!dismissed || !store.revokeDismissal(ref.repo, ref.number, key, now)) {
      context.io.err(`prowlet: ${shownId} (${title}) of ${label(ref)} is not dismissed\n`)
      return EXIT_FAILED
    }
    store.addEvent(
      {
        kind: 'finding_undismissed',
        repo: ref.repo,
        number: ref.number,
        headSha: view.head,
        detail: FINDING_UNDISMISSED_LOG(shownId),
      },
      now,
    )
    context.io.out(
      `undid the dismissal of ${shownId} (${title}) of ${label(ref)}: the next review of it holds the approval on it again; ${NOT_ON_GITHUB}\n`,
    )
    return EXIT_OK
  })
}
