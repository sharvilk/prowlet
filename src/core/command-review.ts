// `prowlet review <owner/repo#N>`: asks for a review of one pull request at the head PRowlet knows.
// It queues the job; the process that reviews (`run --once`, later the service) takes it from there.
// It never starts a review itself and never reaches GitHub.
//
//   backlog | failed | dropped   ──► queued, attempts back at 0     "queued ..."
//   queued                       ──► moved up, attempts kept        "was already queued; it now goes ahead"
//   reviewing                    ──► nothing changes                "being reviewed now"
//   done in a dry run            ──► queued, attempts back at 0     "queued ..."
//   done (live)                  ──► queued again for the same      "queued ... to be reviewed again"
//                                    head, asked for, attempts 0, past the requested-reviewer
//                                    gate; it posts a new Comment
//   done and approved            ──► nothing changes                "already reviewed ... and approved"
//   done with an approval        ──► nothing changes                "already has an approval ... or one
//     written or unconfirmed                                          may be live"
//     (a held-back one is not)
//   done with a PRowlet draft    ──► nothing changes                "has a PRowlet draft waiting on GitHub ...;
//     pending at the head                                             submit or delete it there, then ask again."
//   no job for it                ──► exit 1                         "no review request seen"
//   repository not allow-listed  ──► exit 2
//
// A job that was asked for and whose head moves before it is claimed stays asked for: the job for
// the new head is queued, not left in the backlog. An ask for a review again at a head that moves before the
// claim is carried to the new head's job, which posts the "Reviewed again" Comment there.

import type { CommandContext } from './commands.js'
import { shortSha } from './history.js'
import { resolveRepo } from './watch-scope.js'
import {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  parsePullRef,
  usage,
  withState,
} from './command-common.js'

const SYNOPSIS = 'review <owner/repo#N>'

export async function reviewCommand(context: CommandContext): Promise<number> {
  const [text, ...rest] = context.args
  const ref = text === undefined || rest.length > 0 ? null : parsePullRef(text)
  if (ref === null) return usage(context, SYNOPSIS)
  const label = `${ref.repo}#${ref.number}`

  return withState(context, async ({ config, store }) => {
    if (!resolveRepo(config.watch, ref.repo).allowed) {
      context.io.err(
        `prowlet: ${ref.repo} is not on the allow-list; add it under [repos] in config.toml first\n`,
      )
      return EXIT_USAGE
    }
    const now = context.ports.clock.now()
    const result = store.requestReview(ref.repo, ref.number, now)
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
      case 'approval-may-be-live':
        context.io.out(
          `${label} already has an approval from PRowlet at its current head${sha === null ? '' : ` (${shortSha(sha)})`}, or one may be live; a new commit queues it again\n`,
        )
        return EXIT_OK
      case 'draft-pending':
        context.io.out(
          `${label} has a PRowlet draft waiting on GitHub at its current head${sha === null ? '' : ` (${shortSha(sha)})`}; submit or delete it there, then ask again.\n`,
        )
        return EXIT_OK
      case 'none':
        context.io.err(
          `prowlet: ${label} has not been seen asking for your review, so there is nothing to queue\n`,
        )
        return EXIT_FAILED
    }
  })
}
