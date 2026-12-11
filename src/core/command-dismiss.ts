// `prowlet dismiss <owner/repo#N | link | id>`: takes an item off "needs you" on this Mac only. Nothing is asked of
// or changed on GitHub, and a draft PRowlet left there stays for you. It reads and writes the state database
// only.
//
//   acme/api#412   every item of that pull request that waits on you (an older one that a newer item
//                  hides from the inbox is dismissed too)
//   12             the one item with that `id` (the number `prowlet inbox --json` prints)
//
// A dismissed item is marked touched, the same mark the service writes when it sees an item handled. So it
// leaves the inbox, gets no reminder and is not read by the touch sweep. An item that was not sent yet is also
// marked handled, so it is never sent. A later notice for a new head of the pull request raises a new item
// as usual. Each dismissal writes one line to `prowlet log`.
//
// A notice about PRowlet itself (the breaker, the usage limit, GitHub answering as another account) is not
// dismissed: it clears when the condition clears.

import type { CommandContext } from './commands.js'
import type { StoredNotification } from './notifications.js'
import type { WatchStore } from './watch-ports.js'
import { INBOX_CANDIDATE_LIMIT } from './views.js'
import { EXIT_OK, EXIT_USAGE, readPullRef, usage, withState } from './command-common.js'

const SYNOPSIS = 'dismiss <owner/repo#N | link | id>'
export const DISMISS_LOG_DETAIL = 'you dismissed it from your inbox on this Mac'

const ITEM_ID = /^[1-9][0-9]{0,15}$/

export async function dismissCommand(context: CommandContext): Promise<number> {
  const [text, ...rest] = context.args
  if (text === undefined || rest.length > 0) return usage(context, SYNOPSIS)
  const id = ITEM_ID.test(text) ? Number(text) : null
  const ref = id === null ? readPullRef(context, text, SYNOPSIS) : null
  if (ref === null && id === null) return EXIT_USAGE

  return withState(context, async ({ store }) => {
    const now = context.ports.clock.now()
    const waiting = store.listInboxCandidates(INBOX_CANDIDATE_LIMIT)
    const label = ref === null ? `item ${id}` : `${ref.repo}#${ref.number}`

    const matched =
      ref === null
        ? waiting.filter((n) => n.id === id)
        : waiting.filter(
            (n) => n.condition === null && n.repo === ref.repo && n.number === ref.number,
          )
    const first = matched[0]
    if (first === undefined) {
      context.io.out(`nothing to dismiss for ${label}: no item of it is waiting on you\n`)
      return EXIT_OK
    }
    // A row with no pull request is a notice about PRowlet itself (a condition, or one named only by its episode,
    // such as GitHub answering as another account): it clears with its cause, never by hand.
    if (first.condition !== null || first.repo === null || first.number === null) {
      context.io.out(
        `item ${first.id} is a notice about PRowlet itself and cannot be dismissed: it clears when the condition clears\n`,
      )
      return EXIT_OK
    }

    for (const row of matched) dismiss(store, row, now)
    const pull = `${first.repo}#${first.number}`
    // Older items of the same pull request that the inbox already hid are cleared too, and the line says so.
    const older =
      matched.length > 1 ? ` (${matched.length} waiting items, older ones included)` : ''
    context.io.out(
      `dismissed ${pull} from your inbox on this Mac only${older}; nothing changed on GitHub\n`,
    )
    return EXIT_OK
  })
}

function dismiss(store: WatchStore, row: StoredNotification, now: number): void {
  // an item not sent yet must not be sent after the dismissal made it "waiting" again
  if (row.notifiedAt === null) store.markHandled(row.id, now)
  store.markTouched(row.id, now)
  store.addEvent(
    {
      kind: 'dismissed',
      repo: row.repo,
      number: row.number,
      headSha: row.headSha,
      detail: DISMISS_LOG_DETAIL,
    },
    now,
  )
}
