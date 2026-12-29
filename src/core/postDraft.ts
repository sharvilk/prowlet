// "Post the draft", from the window or from `prowlet tui`: submits the private draft review PRowlet left on a pull
// request as a Comment, from the owner's own account, after one more look at everything that could have changed since
// the draft was written. It is the only code that posts an existing draft. It never approves and never requests changes: the writer's call
// has the event fixed to COMMENT.
//
//   pull request ─► store: newest outcome is a draft with a review id ─► the repository is allow-listed
//        │             no administrator's switch-off ─► PRowlet is not paused ─► the stored login is the pinned account
//        │             from the terminal: it is the draft the question was about
//        ▼
//   GitHub (read): the pull request is open and still at the draft's head
//                  the viewer's pending review for that head carries PRowlet's marker and is the recorded review
//        ▼
//   writer.submitPendingReview ─► ok:  the outcome becomes `posted`, the waiting notices are touched, one history line
//   (on the draft's own commit)  └ not: one fixed sentence; an unclear failure says to look first
//
// The local refusals come first and ask GitHub nothing. The approvals switch, the no-approve label and a repository's
// `approve = false` do not stop a post: a Comment is not an approval, and a repository left on `publish = "draft"` can
// still be posted by the owner's own click. Every refusal is one sentence and writes nothing. The sentences are fixed
// words; none carries text from GitHub or from the pull request.

import type { CommandContext } from './commands.js'
import { shortSha } from './history.js'
import { waitingDraft } from './pullDetail.js'
import { lookAt } from './lastLook.js'
import { readLivePull, findViewerReviews, listReviews } from './publishFacts.js'
import { AMBIGUOUS } from './review-writer-types.js'
import type { WatchStore } from './watch-ports.js'
import { resolveRepo } from './watch-scope.js'
import {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  readPullRef,
  usage,
  withState,
} from './command-common.js'

const SYNOPSIS = 'post-draft <owner/repo#N | link>'

/** A private draft PRowlet left: its commit and its review id on GitHub. */
export type DraftRef = { head: string; reviewId: number }

/** Where the owner said yes; from the terminal with the draft its question was about. */
export type PostedFrom = { where: 'window' } | { where: 'terminal'; draft: DraftRef }

/** The refusals, in the words the owner reads. */
export const POST_REFUSALS = {
  noDraft: 'there is no PRowlet draft waiting on this pull request',
  notListed:
    'PRowlet is switched off for this repository; add it under [repos] in config.toml first',
  adminOff:
    'Claude is switched off for this account by an administrator, so PRowlet is held; post the draft on GitHub or try again once a review works',
  paused: 'PRowlet is paused; resume it first',
  changed: 'PRowlet has left another draft since you were asked; look at it first',
  noLogin: 'PRowlet has not signed in to GitHub yet, so it cannot tell whose draft this is',
  wrongAccount: 'GitHub is answering as another account than the one PRowlet is pinned to',
  unreadable: 'GitHub could not be asked just now; try again in a minute',
  gone: 'the pull request no longer exists on GitHub',
  closed: 'the pull request is closed or merged, so the draft is not posted',
  headMoved: 'the pull request has a newer commit than the draft; review it again instead',
  draftGone: 'the draft is no longer on GitHub (it was posted or deleted)',
  notOurs: 'the pending review on GitHub is not the draft PRowlet left for this commit',
  local:
    'the draft holds something of this computer or what looks like a secret; edit it on GitHub and send it there',
} as const

/** What a failed write says beyond its own sentence when GitHub may still have made the change. */
const LOOK_FIRST = '; look at the pull request on GitHub before trying again'

/** Said after a post that went out when the local record could not be brought up to date. */
export const RECORD_LAG =
  '; the record on this Mac could not be updated, so the pull request may stay in your inbox until PRowlet next looks'

export const POSTED_SENTENCE = (repo: string, number: number, head: string): string =>
  `posted the draft on ${repo}#${number} as a Comment review (commit ${shortSha(head)})`

/** The local record of a post that went out: false when the store could not be brought up to date. */
function recordPost(
  store: WatchStore,
  post: { repo: string; number: number; jobId: number; headSha: string; from: PostedFrom },
  now: number,
): boolean {
  try {
    const marked = store.markDraftPosted(post.jobId, now)
    store.addEvent(
      {
        kind: 'posted_draft',
        repo: post.repo,
        number: post.number,
        headSha: post.headSha,
        detail: `you posted the draft as a Comment review from the ${post.from.where}`,
      },
      now,
    )
    return marked
  } catch {
    return false
  }
}

export async function postDraftCommand(context: CommandContext, from: PostedFrom): Promise<number> {
  const [text, ...rest] = context.args
  if (rest.length > 0) return usage(context, SYNOPSIS)
  const ref = readPullRef(context, text, SYNOPSIS)
  if (ref === null) return EXIT_USAGE
  const { repo, number } = ref
  const refuse = (sentence: string): number => {
    context.io.err(`prowlet: ${sentence}\n`)
    return EXIT_FAILED
  }

  return withState(context, async ({ config, store }) => {
    const { app, clock } = context.ports
    const state = store.getState()
    const waiting = waitingDraft(store.listOutcomes(repo, number))
    if (waiting === null) return refuse(POST_REFUSALS.noDraft)
    if (!resolveRepo(config.watch, repo).allowed) return refuse(POST_REFUSALS.notListed)
    if (state.adminPause !== null) return refuse(POST_REFUSALS.adminOff)
    if (state.paused) return refuse(POST_REFUSALS.paused)
    if (state.login === null) return refuse(POST_REFUSALS.noLogin)
    if (state.login.toLowerCase() !== config.github.account.toLowerCase()) {
      return refuse(POST_REFUSALS.wrongAccount)
    }
    if (
      from.where === 'terminal' &&
      (from.draft.head !== waiting.headSha || from.draft.reviewId !== waiting.reviewId)
    ) {
      return refuse(POST_REFUSALS.changed)
    }

    const http = app.github()
    let live
    try {
      live = await readLivePull(http, repo, number)
    } catch {
      return refuse(POST_REFUSALS.unreadable)
    }
    if (live === null) return refuse(POST_REFUSALS.gone)
    if (live.state !== 'open' || live.merged) return refuse(POST_REFUSALS.closed)
    if (live.headSha !== waiting.headSha) return refuse(POST_REFUSALS.headMoved)

    let pending
    try {
      pending = (await findViewerReviews(http, repo, number, state.login, waiting.headSha)).pending
    } catch {
      return refuse(POST_REFUSALS.unreadable)
    }
    if (pending.kind === 'unreadable') return refuse(POST_REFUSALS.unreadable)
    if (pending.kind === 'none') return refuse(POST_REFUSALS.draftGone)
    if (pending.kind !== 'own' || pending.id !== waiting.reviewId)
      return refuse(POST_REFUSALS.notOurs)

    // Submitting sends no text, so the draft's own text gets the last look here, where it can still be read.
    let body
    try {
      const reviews = await listReviews(http, repo, number)
      body = reviews?.find((review) => review.id === pending.id)?.body
    } catch {
      body = undefined
    }
    if (body === undefined) return refuse(POST_REFUSALS.unreadable)
    if (body !== null && Object.keys(lookAt(body, repo).kinds).length > 0)
      return refuse(POST_REFUSALS.local)

    const writer = app.submitWriter({ admit: () => true })
    const wrote = await writer.submitPendingReview({
      repo,
      number,
      reviewId: pending.id,
      commitId: waiting.headSha,
    })
    if (!wrote.ok) {
      return refuse(AMBIGUOUS.has(wrote.kind) ? `${wrote.message}${LOOK_FIRST}` : wrote.message)
    }

    const now = clock.now()
    const recorded = recordPost(store, { repo, number, ...waiting, from }, now)
    context.io.out(
      `${POSTED_SENTENCE(repo, number, waiting.headSha)}${recorded ? '' : RECORD_LAG}\n`,
    )
    return EXIT_OK
  })
}
