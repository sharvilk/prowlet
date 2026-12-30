// `prowlet review <owner/repo#N | link>`: asks for a review of one pull request at the head PRowlet knows.
// It queues the job and records when the owner asked for it; the process that reviews (`run --once`, later the
// service) takes it from there. It never starts a review itself. It reads GitHub for a done job: whether the PRowlet
// pending review it may have left is still pending (never deleting or replacing it), or, for an approved one, whether
// that approval was dismissed.
//
//   backlog | failed | dropped   ──► queued, attempts back at 0     "queued ..."
//   queued                       ──► moved up, attempts kept        "was already queued; it now goes ahead"
//   reviewing                    ──► nothing changes                "being reviewed now"
//   done in a dry run            ──► queued, attempts back at 0     "queued ..."
//   done (live)                  ──► queued again for the same      "queued ... to be reviewed again"
//                                    head, asked for, attempts 0, past the requested-reviewer
//                                    gate; it posts a new Comment
//   done and approved            ──► nothing changes                "already reviewed ... and approved"
//   done, approved, and GitHub   ──► queued again, the approval     "queued ... to be reviewed again"
//     says it was dismissed          recorded as over
//     (asked for by the owner)
//   done, approved, and GitHub   ──► nothing changes                "... and approved, and GitHub could not be asked
//     cannot be asked                                                just now whether that approval still stands ..."
//   done with an approval        ──► nothing changes                "already has an approval ... or one
//     written or unconfirmed                                          may be live"
//     (a held-back one is not)
//   done, and PRowlet's own   ──► nothing changes                "has a PRowlet draft waiting on GitHub at its
//     pending review is still                                         current head (or an earlier commit); submit or
//     there, at the head or an                                        delete it there, then ask again."
//     earlier one (GitHub is
//     asked first, once)
//   done, and the read fails  ──► nothing changes                "may still have a PRowlet draft ...; GitHub could
//     (or the head moved                                              not be asked just now; try again in a minute;
//     meanwhile)                                                      if this keeps happening, run prowlet doctor."
//   done, and no PRowlet      ──► queued again, as above
//     pending review is there
//   no job for it                ──► exit 1                         "no review request seen"
//   repository not allow-listed  ──► exit 2
//
// Before any of that, the ask looks once at the pull request's live request for changes: one dismissed on GitHub before
// the ask is marked, and the ask then lifts that block for the head in any of these states.
//
// A job that was asked for and whose head moves before it is claimed stays asked for: the job for
// the new head is queued, not left in the backlog. An ask for a review again at a head that moves before the
// claim is carried to the new head's job, which posts the "Reviewed again" Comment there.

import { isOwnPull } from './publication-policy.js'
import type { ProwletConfig } from './config.js'
import type { CommandContext } from './commands.js'
import { settleIfGone } from './changeRequests.js'
import type { ApprovalAnswer, WatchStore } from './watch-ports.js'
import { shortSha } from './history.js'
import { findViewerReviews, listAllReviews } from './publishFacts.js'
import { resolveRepo } from './watch-scope.js'
import { gate } from './gate.js'
import { getPull } from './github-api.js'
import {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  readPullRef,
  usage,
  withState,
} from './command-common.js'

const SYNOPSIS = 'review <owner/repo#N | link>'

type DraftAsk = { head: string; answer: 'pending' | 'gone' | 'unknown'; older: boolean }

/**
 * What GitHub says about the PRowlet pending review a done job may have left: `pending` when PRowlet's own pending
 * review is there at the job's head or at an earlier one (`older`), `gone` when none is (submitted, deleted,
 * dismissed, or never written), `unknown` when GitHub could not be asked (no stored login, or the read failed).
 * Undefined when the newest job is not a live finished one, so there is nothing to ask. It carries the head it
 * asked about.
 */
async function askPendingDraft(
  context: CommandContext,
  store: WatchStore,
  repo: string,
  number: number,
): Promise<DraftAsk | undefined> {
  const head = store.doneHeadToCheck(repo, number)
  if (head === null) return undefined
  const { login } = store.getState()
  if (login === null) return { head, answer: 'unknown', older: false }
  try {
    const found = await findViewerReviews(context.ports.app.github(), repo, number, login, head)
    const kind = found.pending.kind
    if (kind === 'unreadable') return { head, answer: 'unknown', older: false }
    if (kind === 'own') return { head, answer: 'pending', older: false }
    if (kind === 'earlier') return { head, answer: 'pending', older: true }
    return { head, answer: 'gone', older: false }
  } catch {
    return { head, answer: 'unknown', older: false }
  }
}

/**
 * What GitHub says about the approval a done job left: `dismissed` only for that very review, by the stored login, in
 * state DISMISSED; `unknown` when GitHub could not be asked; `stands` for anything else it answers. Undefined when the
 * newest job left no approval to ask about.
 */
async function askApproval(
  context: CommandContext,
  store: WatchStore,
  repo: string,
  number: number,
): Promise<ApprovalAnswer | undefined> {
  const found = store.approvalToCheck(repo, number)
  if (found === null) return undefined
  const { login } = store.getState()
  if (login === null) return { ...found, answer: 'unknown' }
  try {
    // a list cut short may miss the review asked about, so it says as little as one that cannot be read
    const reviews = await listAllReviews(context.ports.app.github(), repo, number)
    if (reviews === null) return { ...found, answer: 'unknown' }
    const dismissed = reviews.some(
      (review) =>
        review.id === found.reviewId &&
        review.authorLogin?.toLowerCase() === login.toLowerCase() &&
        review.state === 'DISMISSED',
    )
    return { ...found, answer: dismissed ? 'dismissed' : 'stands' }
  } catch {
    return { ...found, answer: 'unknown' }
  }
}

/**
 * Looks at the pull request's live request for changes before the ask is recorded, so a dismissal made on GitHub before
 * the ask is marked as the owner's and the ask then lifts it, whatever state the head is in. A read that fails leaves
 * everything as it was.
 */
async function noteDismissalBeforeAsk(
  context: CommandContext,
  store: WatchStore,
  repo: string,
  number: number,
): Promise<void> {
  try {
    const { login } = store.getState()
    const row = store.liveChangeRequest(repo, number)
    if (login === null || row === null) return
    await settleIfGone(
      { http: context.ports.app.github(), store, viewer: login, now: context.ports.clock.now() },
      row,
    )
  } catch {
    // the ask is recorded all the same
  }
}

/**
 * Makes the job for one of the owner's own pull requests, read now: whether it was made. Anybody else's, a closed one, a
 * draft, one with a skip label or one that cannot be read gets none.
 */
async function queueOwnPull(
  context: CommandContext,
  config: ProwletConfig,
  store: WatchStore,
  ref: { repo: string; number: number },
  now: number,
): Promise<boolean> {
  const { login, teamIds } = store.getState()
  if (login === null) return false
  let pull
  try {
    pull = await getPull(context.ports.app.github(), ref.repo, ref.number)
  } catch {
    return false
  }
  if (pull === null || !isOwnPull(pull.author.login, login)) return false
  const verdict = gate(pull, { login, teamIds }, config.watch, { ownAsked: true })
  if (!verdict.ok) return false
  const saved = store.saveCheck(
    {
      repo: ref.repo,
      number: ref.number,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: now,
      fingerprint: null,
      detail: null,
    },
    {
      repo: ref.repo,
      number: ref.number,
      headSha: pull.headSha,
      baseSha: pull.baseSha,
      baseRef: pull.baseRef,
      title: pull.title,
      author: pull.author.login,
      via: verdict.via,
      state: 'queued',
      source: 'search',
    },
  )
  return saved.job === 'inserted'
}

export async function reviewCommand(context: CommandContext): Promise<number> {
  const [text, ...rest] = context.args
  if (rest.length > 0) return usage(context, SYNOPSIS)
  const ref = readPullRef(context, text, SYNOPSIS)
  if (ref === null) return EXIT_USAGE
  return withState(context, ({ config, store }) => askReview(context, config, store, ref, true))
}

/**
 * The ask itself, on a store that is already open: what `prowlet review` does once the argument is read. A dismissal
 * of a finding makes the same ask, so the pull request is looked at again under every gate. `ownAsk` is true only for
 * the owner asking for the review itself, which counts as being asked again after a review of their own.
 */
export async function askReview(
  context: CommandContext,
  config: ProwletConfig,
  store: WatchStore,
  ref: { repo: string; number: number },
  ownAsk: boolean,
): Promise<number> {
  const label = `${ref.repo}#${ref.number}`
  if (!resolveRepo(config.watch, ref.repo).allowed) {
    context.io.err(
      `prowlet: ${ref.repo} is not on the allow-list; add it under [repos] in config.toml first\n`,
    )
    return EXIT_USAGE
  }
  const now = context.ports.clock.now()
  await noteDismissalBeforeAsk(context, store, ref.repo, ref.number)
  const asked = await askPendingDraft(context, store, ref.repo, ref.number)
  // only the owner asking for the review itself opens an approved head again
  const approval = ownAsk ? await askApproval(context, store, ref.repo, ref.number) : undefined
  const request = (): ReturnType<WatchStore['requestReview']> =>
    store.requestReview(
      ref.repo,
      ref.number,
      now,
      asked === undefined ? undefined : { head: asked.head, answer: asked.answer },
      ownAsk,
      approval,
    )
  let result = request()
  // The owner's own pull request asks nobody for a review, so nothing has queued it: the ask itself does.
  if (result === 'none' && ownAsk && (await queueOwnPull(context, config, store, ref, now))) {
    // recorded as the owner's ask too; its answer says only that the job above is queued already
    request()
    result = 'queued'
  }
  const latest = store
    .listJobs()
    .filter((j) => j.repo === ref.repo && j.number === ref.number && j.state !== 'superseded')
    .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)[0]
  const sha = latest === undefined ? null : latest.headSha

  switch (result) {
    case 'queued':
      store.addEvent(
        {
          kind: 'requested',
          repo: ref.repo,
          number: ref.number,
          headSha: sha,
          detail: 'you asked for a review: queued',
        },
        now,
      )
      context.io.out(
        `queued ${label}${sha === null ? '' : ` (head ${shortSha(sha)})`}: it is reviewed when the next review may start\n`,
      )
      return EXIT_OK
    case 'again':
      store.addEvent(
        {
          kind: 'requested',
          repo: ref.repo,
          number: ref.number,
          headSha: sha,
          detail: 'you asked for a review again: queued',
        },
        now,
      )
      context.io.out(
        `queued ${label}${sha === null ? '' : ` (head ${shortSha(sha)})`} to be reviewed again: it is reviewed when the next review may start\n`,
      )
      return EXIT_OK
    case 'moved-up':
      context.io.out(
        `${label} was already queued; it now goes ahead of every review you did not ask for\n`,
      )
      return EXIT_OK
    case 'reviewing':
      context.io.out(`${label} is being reviewed now\n`)
      return EXIT_OK
    case 'done':
      context.io.out(
        `${label} was already reviewed at its current head${sha === null ? '' : ` (${shortSha(sha)})`} and approved; a new commit queues it again\n`,
      )
      return EXIT_OK
    case 'approval-unknown':
      context.io.out(
        `${label} was already reviewed at its current head${sha === null ? '' : ` (${shortSha(sha)})`} and approved, and GitHub could not be asked just now whether that approval still stands; try again in a minute; if this keeps happening, run prowlet doctor.\n`,
      )
      return EXIT_OK
    case 'approval-may-be-live':
      context.io.out(
        `${label} already has an approval from PRowlet at its current head${sha === null ? '' : ` (${shortSha(sha)})`}, or one may be live; a new commit queues it again\n`,
      )
      return EXIT_OK
    case 'draft-pending':
      context.io.out(
        `${label} has a PRowlet draft waiting on GitHub at ${
          asked?.older === true
            ? 'an earlier commit'
            : `its current head${sha === null ? '' : ` (${shortSha(sha)})`}`
        }; submit or delete it there, then ask again.\n`,
      )
      return EXIT_OK
    case 'draft-unknown':
      context.io.out(
        `${label} may still have a PRowlet draft on GitHub at its current head${sha === null ? '' : ` (${shortSha(sha)})`}, and GitHub could not be asked just now; try again in a minute; if this keeps happening, run prowlet doctor.\n`,
      )
      return EXIT_OK
    case 'none':
      context.io.err(
        `prowlet: ${label} has not been seen asking for your review, so there is nothing to queue\n`,
      )
      return EXIT_FAILED
  }
}
