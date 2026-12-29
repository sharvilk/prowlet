// `prowlet findings`, `prowlet dismiss-finding` and `prowlet undismiss-finding`: the findings that hold a pull
// request's approval, and the owner's decision that one of them is not a problem. All of it is recorded on this Mac;
// nothing is written on GitHub until the next review posts.
//
//   findings <owner/repo#N | link>                          the newest review record's holding findings, F1, F2, ... and the dismissed ones
//   dismiss-finding <owner/repo#N | link> F2 --reason "..." F2 stops holding the approval of that pull request; a review of it is queued
//   undismiss-finding <owner/repo#N | link> F2              F2 holds again (an id D1 names a dismissal the newest record no longer shows);
//                                                    a review of it is queued and any approval held back for it is settled (neither on the owner's own)
//
// Ids are positions in the newest review record, so the terminal and the window also send `--head <sha>` (the head of
// that record) and `--ref <code>` (the finding's `ref`, a short code of its fingerprint, severity and security flag)
// with the id; when either no longer matches, the command refuses and changes nothing. Typed by hand, both are optional.
// A dismissal reaches every holding finding with the same title in the same file; when it would reach others than the
// one chosen, the command names them and refuses unless `--include-same-title` says the owner saw that.
//
// `--remember` on a dismissal also keeps the reason, as cleaned, as a note for the pull request's repository
// (see `command-memory.ts`), with the dismissal as its origin. The dismissal is made first; a note that cannot be
// written afterwards leaves the dismissal standing and the command says both. The finding's title is never copied.
//
// A dismissal is for that pull request only. Each dismissal and each undo writes one line to `prowlet log` (fixed
// words and the id, never the finding's text).

import { OWN_DISMISSED_SINCE, onlySaysFixFirst } from './ownWords.js'
import { OUTSIDE_CLEARS, placeWords } from './outsideDiff.js'
import type { CommandContext, Io } from './commands.js'
import type { ProwletConfig } from './config.js'
import { askReview } from './command-review.js'
import {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  readPullRef,
  usage,
  withState,
} from './command-common.js'
import {
  REASON_MAX,
  cleanReason,
  cleanedReasonLength,
  entryById,
  HOLDS_NOTHING,
  findingsViewOf,
  holdSettingsOf,
  holdingKeysOf,
  linkedStillHolding,
  sameProblemSentence,
} from './findingDismissals.js'
import type { FindingsView, GoneDismissal, HoldingFinding } from './findingDismissals.js'
import { keepNote } from './command-memory.js'
import { formatAge, shortSha } from './history.js'
import { FROM_MAX_CHARS, SENTENCES, checkFact, isoSeconds } from './memory.js'
import { cleanLine, quoteTitle } from './notifyEvent.js'
import { isOwnPullOf } from './ownQueue.js'
import {
  cleanText,
  OWN_REVIEWS_MAX,
  ownFindingWords,
  plainTitle,
  SHOWN_TITLE_MAX,
} from './views.js'
import type { KeptBig, WatchStore } from './watch-ports.js'
import { resolveRepo } from './watch-scope.js'
import { formatLocal } from './zonedTime.js'

const FINDINGS_SYNOPSIS = 'findings <owner/repo#N | link>'
const DISMISS_SYNOPSIS =
  'dismiss-finding <owner/repo#N | link> <id> --reason "<text>" [--head <sha> --ref <code>] [--include-same-title] [--remember]'
const UNDISMISS_SYNOPSIS =
  'undismiss-finding <owner/repo#N | link> <id> [--head <sha> --ref <code>]'

export const FINDING_DISMISSED_LOG = (id: string, requested = false, own = false): string =>
  own
    ? `you dismissed finding ${id} of this pull request on this Mac: later reviews of it leave it out`
    : `you dismissed finding ${id} of this pull request on this Mac: it no longer holds the approval${requested ? ' and no longer requests changes' : ''}`
export const FINDING_UNDISMISSED_LOG = (id: string, own = false): string =>
  own
    ? `you undid the dismissal of finding ${id} of this pull request: later reviews of it can list it again`
    : `you undid the dismissal of finding ${id} of this pull request: it holds the approval again`

const NOT_ON_GITHUB = 'nothing changes on GitHub until the next review posts'

/**
 * On the owner's own pull request there is no approval to release, so a dismissal or its undo queues no review: one
 * would cost a whole review and, where reviews are posted, add a second Comment on the same commit.
 */
const OWN_UNCHANGED = 'Nothing changes on GitHub.'

/**
 * The notice that waits on the owner for findings to fix stops waiting once none of them stands, and waits again when a
 * dismissal is undone. A notice that also carries a warning stays.
 */
function settleOwnNotice(
  config: ProwletConfig,
  store: WatchStore,
  ref: Pull,
  view: FindingsView,
): void {
  const jobId = store.getLatestReviewRecord(ref.repo, ref.number)?.jobId
  const standing = view.holding.some(
    (f) => f.fixFirst !== null && f.dismissed === null && f.setAsideByNote === null,
  )
  for (const n of store.listPullNotifications(ref.repo, ref.number, OWN_NOTICES_READ)) {
    if (n.jobId !== jobId || n.kind !== 'needs_you' || n.dry || n.summary === null) continue
    if (!standing && onlySaysFixFirst(n.summary)) {
      store.rewordNotification(n.id, `${n.summary}${OWN_DISMISSED_SINCE}`)
    } else if (standing && n.summary.endsWith(OWN_DISMISSED_SINCE)) {
      store.rewordNotification(n.id, n.summary.slice(0, -OWN_DISMISSED_SINCE.length))
    }
  }
}

/** The newest notices of a pull request looked through for that. */
const OWN_NOTICES_READ = 50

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
    config.publishing.foldDuplicates,
    store.liveChangeRequest(ref.repo, ref.number)?.findingKeys ?? [],
    isOwnPullOf(store, ref.repo, ref.number),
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

/** `findings` alone: the owner's own pull requests whose review was not posted; the usage line when there is none. */
async function ownList(context: CommandContext): Promise<number> {
  return withState(context, async ({ store }) => {
    const { login } = store.getState()
    const rows = login === null ? [] : store.listOwnReviews(login, OWN_REVIEWS_MAX + 1)
    if (rows.length === 0) return usage(context, FINDINGS_SYNOPSIS)
    const now = context.ports.clock.now()
    const lines = ['your own pull requests, reviewed and not posted']
    for (const r of rows.slice(0, OWN_REVIEWS_MAX)) {
      const found = ownFindingWords(r.findings)?.toLowerCase()
      const title = cleanText(r.title, SHOWN_TITLE_MAX)
      lines.push(
        `  ${r.repo}#${r.number}  ${found === undefined ? '' : `${found}  `}${formatAge(now - r.at)} ago${title === '' ? '' : `  ${quoteTitle(title)}`}`,
      )
    }
    if (rows.length > OWN_REVIEWS_MAX) lines.push('older ones are not shown')
    lines.push('`prowlet findings <owner/repo#N>` shows one')
    say(context.io, lines)
    return EXIT_OK
  })
}

export async function findingsCommand(context: CommandContext): Promise<number> {
  const [text, ...rest] = context.args
  if (rest.length > 0) return usage(context, FINDINGS_SYNOPSIS)
  if (text === undefined) return ownList(context)
  const ref = readPullRef(context, text, FINDINGS_SYNOPSIS)
  if (ref === null) return EXIT_USAGE
  return withState(context, async ({ config, store }) => {
    const found = read(store, config, ref)
    if (!found.ok) {
      context.io.err(`prowlet: ${found.message}\n`)
      return EXIT_FAILED
    }
    const { view } = found
    const zone = config.schedule.timeZone
    const at = (ms: number): string => formatLocal(ms, zone)
    const holds = view.holding.filter(
      (finding) => finding.dismissed === null && finding.setAsideByNote === null,
    )
    const holding = holds.filter(
      (finding) => finding.canFollow !== true && finding.holdsNothing !== true,
    )
    const open = holding.length
    const following = holds.filter((finding) => finding.canFollow === true).length
    const problems = new Set(holding.map((finding) => finding.sameProblemAs ?? finding.id)).size
    const mine = view.own === true
    const counted = `: ${problems} problem${problems === 1 ? '' : 's'}`
    const lines = [
      mine
        ? view.holding.length === 0
          ? `${label(ref)}: no finding above a nit in its newest review (head ${shortSha(view.head)})`
          : `${label(ref)}: ${view.holding.length} ${view.holding.length === 1 ? 'finding' : 'findings'} in its newest review (head ${shortSha(view.head)})${problems === open ? '' : counted}${following === 0 ? '' : `, ${following} can follow`}`
        : view.holding.length === 0
          ? `${label(ref)}: no finding holds the approval in its newest review (head ${shortSha(view.head)})`
          : `${label(ref)}: ${open} of ${view.holding.length} findings hold the approval in its newest review (head ${shortSha(view.head)})${problems === open ? '' : `: ${problems} problem${problems === 1 ? '' : 's'}`}${following === 0 ? '' : `, ${following} can follow`}`,
    ]
    for (const finding of view.holding) {
      lines.push(
        `  ${finding.id}  ${finding.severity}  ${placeWords(finding.path, finding.outside)}  ${plainTitle(finding.title)}${finding.sameProblemAs === null ? '' : `    same problem as ${finding.sameProblemAs}`}${finding.answered === true ? '    answered before' : ''}`,
      )
      if (finding.fix !== undefined) lines.push(`      What would fix it: ${finding.fix}`)
      if (finding.fixFirst !== null) {
        const why = finding.fixFirst.why === '' ? '' : `: ${finding.fixFirst.why}`
        lines.push(`      fix before merging${why}`)
      }
      if (finding.holdsNothing === true && !mine) lines.push(`      ${HOLDS_NOTHING}`)
      if (finding.outside !== undefined) lines.push(`      ${OUTSIDE_CLEARS}`)
      if (finding.restsRequest) {
        lines.push(
          "      requests changes: PRowlet's request for changes on this pull request rests on it",
        )
      }
      if (finding.setAsideByNote !== null) {
        lines.push(
          `      set aside by note ${finding.setAsideByNote}; it ${mine ? 'counts' : 'holds'} again once the note is removed`,
        )
      }
      if (finding.dismissed !== null) {
        lines.push(
          `      dismissed by you ${at(finding.dismissed.at)}: ${finding.dismissed.reason}`,
        )
      }
    }
    if (view.gone.length > 0) {
      lines.push('dismissed, and not in the newest review:')
      for (const entry of view.gone) {
        lines.push(`  ${entry.id}  ${plainTitle(entry.title)}`)
        lines.push(`      dismissed by you ${at(entry.at)}: ${entry.reason}`)
      }
    }
    const record = store.getLatestReviewRecord(ref.repo, ref.number)
    lines.push(...bigLines(record?.coverage.big))
    say(context.io, lines)
    return EXIT_OK
  })
}

/** The most files a big review's lists name here. */
const BIG_NAMED = 20

/** What a big review left out, when the newest review was one; the paths are the author's, so each is one plain line. */
function bigLines(big: KeptBig | undefined): string[] {
  if (big === undefined) return []
  const list = (what: string, paths: readonly string[], count: number): string[] => {
    if (count === 0) return []
    const named = paths.slice(0, BIG_NAMED).map((path) => `  ${cleanLine(path, 200)}`)
    const more = count - named.length
    return [`${what} (${count}):`, ...named, ...(more > 0 ? [`  and ${more} more`] : [])]
  }
  return [
    `a large pull request, reviewed in parts: ${big.groups} group${big.groups === 1 ? '' : 's'} of code ran`,
    ...list('not reached', big.notReached, big.notReachedCount),
    ...list('read in part', big.inPart ?? [], big.inPartCount ?? 0),
    ...list('only skimmed', big.skimmed, big.skimmedCount),
  ]
}

type Entry = { kind: 'holding'; finding: HoldingFinding } | { kind: 'gone'; entry: GoneDismissal }

/** What the owner was looking at when they chose a finding: the record's head and the finding's `ref`. Either may be absent. */
type Seen = { head?: string; ref?: string }

type Parsed = { ref: Pull; id: string; flags: Map<string, string> }

const INCLUDE_SAME_TITLE = '--include-same-title'
const REMEMBER = '--remember'
/** What a note's `from` line says for a note kept by a dismissal. */
export const DISMISS_SOURCE = 'dismiss-finding'
/** A finding's path is written by whoever opened the pull request, so only plain path characters reach a note. */
const PATH_IN_NOTE_MAX = 40

/**
 * The `from` line of a note kept by a dismissal. The path keeps its end (the file name), at most 40 characters and
 * fewer when a long repository name leaves less room; when even an empty path does not fit, the line drops the
 * rating and path altogether. The result always fits the line limit.
 */
function provenanceOf(ref: Pull, finding: HoldingFinding, now: number): string {
  const head = `${DISMISS_SOURCE} ${label(ref)} ${finding.id}`
  const tail = ` at ${isoSeconds(now)}`
  const rating = `${finding.severity}, ${finding.category}, `
  const room = FROM_MAX_CHARS - (head.length + ` (${rating})`.length + tail.length)
  if (room < 1) return `${head}${tail}`
  const plain = finding.path.replace(/[^A-Za-z0-9._\-/@+~]/g, '?')
  const path = plain.slice(-Math.min(PATH_IN_NOTE_MAX, room))
  return `${head} (${rating}${path})${tail}`
}

/**
 * The pull request, the id and the flags after them: `--flag value` pairs, and the `bare` flags that stand alone.
 * Null when the arguments are anything else.
 */
function parseFindingArgs(
  context: CommandContext,
  synopsis: string,
  flags: readonly string[],
  bare: readonly string[] = [],
): Parsed | null {
  const [text, id, ...rest] = context.args
  if (text === undefined || id === undefined) {
    usage(context, synopsis)
    return null
  }
  const ref = readPullRef(context, text, synopsis)
  if (ref === null) return null
  const given = new Map<string, string>()
  for (let at = 0; at < rest.length;) {
    const flag = rest[at] as string
    if (given.has(flag)) {
      usage(context, synopsis)
      return null
    }
    if (bare.includes(flag)) {
      given.set(flag, 'yes')
      at += 1
      continue
    }
    const value = rest[at + 1]
    if (!flags.includes(flag) || value === undefined) {
      usage(context, synopsis)
      return null
    }
    given.set(flag, value)
    at += 2
  }
  return { ref, id, flags: given }
}

type Found = {
  config: ProwletConfig
  store: WatchStore
  view: FindingsView
  entry: Entry
}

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

/** Asks for a review of the pull request as the owner's ask, and says in one clause what came of it. */
async function queueReview(
  context: CommandContext,
  config: ProwletConfig,
  store: WatchStore,
  ref: Pull,
): Promise<string> {
  const running = store
    .listJobs()
    .some((job) => job.repo === ref.repo && job.number === ref.number && job.state === 'reviewing')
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
    false,
  )
  const review = answered
    .join(' ')
    .replace(/^prowlet: /, '')
    .replace(/\s+/g, ' ')
    .trim()
  // A review reads the dismissals when it starts, so one already running does not use this change.
  const note = running
    ? `; that review started before this change and does not use it, so ask again with \`prowlet review ${label(ref)}\` once it has finished`
    : ''
  return code === EXIT_OK
    ? `asking for a review of it: ${review}${note}`
    : `no review could be queued (${review}); ask for one with \`prowlet review ${label(ref)}\``
}

export async function dismissFindingCommand(context: CommandContext): Promise<number> {
  const given = parseFindingArgs(
    context,
    DISMISS_SYNOPSIS,
    ['--reason', '--head', '--ref'],
    [INCLUDE_SAME_TITLE, REMEMBER],
  )
  if (given === null) return EXIT_USAGE
  const text = given.flags.get('--reason')
  if (text === undefined) return usage(context, DISMISS_SYNOPSIS)
  const { ref, id } = given
  const reason = cleanReason(text)
  if (reason === '') {
    context.io.err(
      'prowlet: a reason is needed: say why the finding is not a problem (--reason "<text>")\n',
    )
    return EXIT_USAGE
  }
  const remember = given.flags.has(REMEMBER)
  if (remember && cleanedReasonLength(text) > REASON_MAX) {
    context.io.err(
      `prowlet: the reason is longer than ${REASON_MAX} characters, so it would be cut; shorten it to keep it as a note\n`,
    )
    return EXIT_USAGE
  }
  // A reason that cannot be a note is refused before anything is dismissed.
  const fit = checkFact(reason)
  if (remember && !fit.ok) {
    context.io.err(`prowlet: the reason cannot be kept as a note: ${fit.sentence}\n`)
    return EXIT_USAGE
  }
  /** Keeps the reason as the repository's note, after the dismissal; the line says what came of it. */
  const noteFor = async (
    store: WatchStore,
    finding: HoldingFinding,
    now: number,
  ): Promise<{ line: string; ok: boolean }> => {
    const from = provenanceOf(ref, finding, now)
    const kept = await keepNote(context, ref.repo, reason, from, store)
    if (!kept.ok) {
      return {
        line: `the finding was dismissed, but the note was not kept: ${kept.sentence}`,
        ok: false,
      }
    }
    const said = kept.already
      ? `already remembered for ${ref.repo} as ${kept.note.id}`
      : `noted ${kept.note.id} for ${ref.repo}; see: prowlet memory ${ref.repo}`
    const never = finding.security
      ? '; this is a security finding, and a note can never set a security finding aside'
      : ''
    return { line: `${said}${never}`, ok: true }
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
      if (remember && !resolveRepo(config.watch, ref.repo).allowed) {
        context.io.err(`prowlet: ${SENTENCES.notWatched(ref.repo)}\n`)
        return EXIT_USAGE
      }
      const now = context.ports.clock.now()
      const shown = `${finding.id} (${plainTitle(finding.title)}) of ${label(ref)}`
      if (finding.dismissed !== null) {
        context.io.out(`${shown} is already dismissed; nothing changed\n`)
        if (!remember) return EXIT_OK
        const note = await noteFor(store, finding, now)
        context.io[note.ok ? 'out' : 'err'](`${note.ok ? '' : 'prowlet: '}${note.line}\n`)
        return note.ok ? EXIT_OK : EXIT_FAILED
      }
      const alsoCovers = `${finding.siblings.join(', ')}, which ${finding.siblings.length === 1 ? 'has' : 'have'} the same title in the same file`
      if (finding.siblings.length > 0 && !given.flags.has(INCLUDE_SAME_TITLE)) {
        context.io.err(
          `prowlet: ${shown}: this dismissal also covers ${alsoCovers}; if that is what you mean, add ${INCLUDE_SAME_TITLE}\n`,
        )
        return EXIT_FAILED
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
          detail: FINDING_DISMISSED_LOG(finding.id, finding.restsRequest, view.own),
        },
        now,
      )
      const covers = finding.siblings.length > 0 ? ` (it also covers ${alsoCovers})` : ''
      const same = sameProblemSentence(linkedStillHolding(view.holding, finding), view.own)
      if (view.own === true) {
        const after = read(store, config, ref)
        if (after.ok) settleOwnNotice(config, store, ref, after.view)
        const also = same === '' ? '' : ` ${same.replace(/\.?$/, '.')}`
        context.io.out(
          `dismissed ${shown}${covers} on this Mac only.${also} The next review leaves it out. ${OWN_UNCHANGED}\n`,
        )
      } else {
        const queued = await queueReview(context, config, store, ref)
        context.io.out(
          `dismissed ${shown}${covers} on this Mac only: the next review of it will not hold the approval${finding.restsRequest ? ' or request changes' : ''} on it;${same === '' ? '' : ` ${same.replace(/\.$/, '')};`} ${NOT_ON_GITHUB}; ${queued}\n`,
        )
      }
      if (!remember) return EXIT_OK
      const note = await noteFor(store, finding, now)
      context.io[note.ok ? 'out' : 'err'](`${note.ok ? '' : 'prowlet: '}${note.line}\n`)
      return note.ok ? EXIT_OK : EXIT_FAILED
    },
  )
}

/** Settles the held approvals of a pull request whose review set the finding aside: the dismissal that let it approve is gone. */
function settleHeldApprovals(
  config: ProwletConfig,
  store: WatchStore,
  ref: Pull,
  key: string,
  now: number,
): void {
  const record = store.getLatestReviewRecord(ref.repo, ref.number)
  if (record === null || !holdingKeysOf(record, holdSettingsOf(config, ref.repo)).has(key)) return
  for (const hold of store.listOpenApprovalHolds(ref.repo, ref.number)) {
    // A hold whose approval record exists may already be on GitHub: the head-move pass looks for it and posts no other.
    if (
      hold.kind === 'held' &&
      hold.jobId === record.jobId &&
      !store.approvalLogged(hold.repo, hold.number, hold.headSha)
    ) {
      store.settleApprovalHold(hold.jobId, now)
    }
  }
}

export async function undismissFindingCommand(context: CommandContext): Promise<number> {
  const given = parseFindingArgs(context, UNDISMISS_SYNOPSIS, ['--head', '--ref'])
  if (given === null) return EXIT_USAGE
  const { ref, id } = given
  return withEntry(
    context,
    ref,
    id,
    seenOf(given.flags),
    true,
    async ({ config, store, view, entry }) => {
      const key = entry.kind === 'holding' ? entry.finding.key : entry.entry.key
      const shownId = entry.kind === 'holding' ? entry.finding.id : entry.entry.id
      const title = plainTitle(entry.kind === 'holding' ? entry.finding.title : entry.entry.title)
      const now = context.ports.clock.now()
      // A live row is undone whether or not it still reaches its finding: one that does not reach it is still in the way.
      if (!store.revokeDismissal(ref.repo, ref.number, key, now)) {
        context.io.err(`prowlet: ${shownId} (${title}) of ${label(ref)} is not dismissed\n`)
        return EXIT_FAILED
      }
      store.addEvent(
        {
          kind: 'finding_undismissed',
          repo: ref.repo,
          number: ref.number,
          headSha: view.head,
          detail: FINDING_UNDISMISSED_LOG(shownId, view.own),
        },
        now,
      )
      settleHeldApprovals(config, store, ref, key, now)
      if (view.own === true) {
        const after = read(store, config, ref)
        if (after.ok) settleOwnNotice(config, store, ref, after.view)
        context.io.out(
          `undid the dismissal of ${shownId} (${title}) of ${label(ref)}. The next review can list it again. ${OWN_UNCHANGED}\n`,
        )
      } else {
        const queued = await queueReview(context, config, store, ref)
        context.io.out(
          `undid the dismissal of ${shownId} (${title}) of ${label(ref)}: the next review of it holds the approval on it again; ${NOT_ON_GITHUB}; ${queued}\n`,
        )
      }
      return EXIT_OK
    },
  )
}
