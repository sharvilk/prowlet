// The window's "Post the draft": submits the private draft review PRowlet left on a pull request as a Comment, from
// the owner's own account, after one more look at everything that could have changed since the draft was written.
// It is the only code that posts an existing draft. It never approves and never requests changes: the writer's call
// has the event fixed to COMMENT.
//
//   pull request ─► store: newest outcome is a draft with a review id ─► the repository is allow-listed
//        │                  PRowlet is not paused ─► the stored login is the pinned account
//        ▼
//   GitHub (read): the pull request is open and still at the draft's head
//                  the viewer's pending review for that head carries PRowlet's marker and is the recorded review
//        ▼
//   writer.submitPendingReview ─► ok:  the outcome becomes `posted`, the waiting notices are touched, one history line
//                              └ not: one fixed sentence; an unclear failure says to look at the pull request first
//
// Every refusal is one sentence and writes nothing. The sentences are the window's own words; none carries text from
// GitHub or from the pull request.

import type { CommandContext } from './commands.js'
import { shortSha } from './history.js'
import { readLivePull, findViewerReviews } from './publishFacts.js'
import { AMBIGUOUS } from './review-writer-types.js'
import { resolveRepo } from './watch-scope.js'
import { EXIT_FAILED, EXIT_OK, parsePullRef, usage, withState } from './command-common.js'

const SYNOPSIS = 'post-draft <owner/repo#N>'

/** The refusals, in the words the window shows. */
export const POST_REFUSALS = {
  noDraft: 'there is no PRowlet draft waiting on this pull request',
  notListed:
    'PRowlet is switched off for this repository; add it under [repos] in config.toml first',
  paused: 'PRowlet is paused; resume it first',
  noLogin: 'PRowlet has not signed in to GitHub yet, so it cannot tell whose draft this is',
  wrongAccount: 'GitHub is answering as another account than the one PRowlet is pinned to',
  unreadable: 'GitHub could not be asked just now; try again in a minute',
  gone: 'the pull request no longer exists on GitHub',
  closed: 'the pull request is closed or merged, so the draft is not posted',
  headMoved: 'the pull request has a newer commit than the draft; review it again instead',
  draftGone: 'the draft is no longer on GitHub (it was posted or deleted)',
  notOurs: 'the pending review on GitHub is not the draft PRowlet left for this commit',
} as const

/** What a failed write says beyond its own sentence when GitHub may still have made the change. */
const LOOK_FIRST = '; look at the pull request on GitHub before trying again'

export const POSTED_SENTENCE = (repo: string, number: number, head: string): string =>
  `posted the draft on ${repo}#${number} as a Comment review (commit ${shortSha(head)})`

export async function postDraftCommand(context: CommandContext): Promise<number> {
  const [text, ...rest] = context.args
  const ref = text === undefined || rest.length > 0 ? null : parsePullRef(text)
  if (ref === null) return usage(context, SYNOPSIS)
  const { repo, number } = ref
  const refuse = (sentence: string): number => {
    context.io.err(`prowlet: ${sentence}\n`)
    return EXIT_FAILED
  }

  return withState(context, async ({ config, store }) => {
    const { app, clock } = context.ports
    const state = store.getState()
    const draft = store
      .listOutcomes(repo, number)
      .sort((a, b) => b.outcomeAt - a.outcomeAt || b.jobId - a.jobId)[0]
    if (
      draft === undefined ||
      (draft.kind !== 'draft' && draft.kind !== 'needs_you') ||
      draft.reviewId === null
    ) {
      return refuse(POST_REFUSALS.noDraft)
    }
    if (!resolveRepo(config.watch, repo).allowed) return refuse(POST_REFUSALS.notListed)
    if (state.paused) return refuse(POST_REFUSALS.paused)
    if (state.login === null) return refuse(POST_REFUSALS.noLogin)
    if (state.login.toLowerCase() !== config.github.account.toLowerCase()) {
      return refuse(POST_REFUSALS.wrongAccount)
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
    if (live.headSha !== draft.postedHead) return refuse(POST_REFUSALS.headMoved)

    let pending
    try {
      pending = (await findViewerReviews(http, repo, number, state.login, draft.postedHead)).pending
    } catch {
      return refuse(POST_REFUSALS.unreadable)
    }
    if (pending.kind === 'unreadable') return refuse(POST_REFUSALS.unreadable)
    if (pending.kind === 'none') return refuse(POST_REFUSALS.draftGone)
    if (pending.kind !== 'own' || pending.id !== draft.reviewId)
      return refuse(POST_REFUSALS.notOurs)

    const writer = app.submitWriter({ admit: () => true })
    const wrote = await writer.submitPendingReview({ repo, number, reviewId: pending.id })
    if (!wrote.ok) {
      return refuse(AMBIGUOUS.has(wrote.kind) ? `${wrote.message}${LOOK_FIRST}` : wrote.message)
    }

    const now = clock.now()
    store.markDraftPosted(draft.jobId, now)
    store.addEvent(
      {
        kind: 'posted_draft',
        repo,
        number,
        headSha: draft.postedHead,
        detail: 'you posted the draft as a Comment review from the window',
      },
      now,
    )
    context.io.out(`${POSTED_SENTENCE(repo, number, draft.postedHead)}\n`)
    return EXIT_OK
  })
}
