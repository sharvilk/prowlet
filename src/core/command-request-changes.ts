// `prowlet request-changes off | on | status`: the owner's switch for requesting changes, kept in the state database.
// Off makes every would-be request a Comment at once, including one that is about to be posted (the last look reads the
// switch); on lets the other gates decide. It never takes a standing request back: `off` says so and lists what stands.
// `status` reads nothing from GitHub: it shows the switch, each repository whose entry has `request_changes = true` with
// its levels, and the requests that stand.

import { DEFAULT_REQUEST_LEVELS } from './changeRequest.js'
import { standingSentence } from './changeRequests.js'
import type { CommandContext } from './commands.js'
import { EXIT_OK, usage, withState } from './command-common.js'
import { formatAge } from './history.js'
import type { StoredChangeRequest } from './watch-ports.js'
import type { State } from './command-common.js'
import { requestChangesOn } from './requestSwitch.js'

const SYNOPSIS = 'request-changes off|on|status'

function event(state: State, detail: string): void {
  state.store.addEvent(
    { kind: 'request_changes', repo: null, number: null, headSha: null, detail },
    state.context.ports.clock.now(),
  )
}

/** What the ledger says of the requests that stand: the list, `none`, or that it could not be read; each refused dismissal after it. */
function standing(state: State, paused: boolean): string[] {
  let rows: StoredChangeRequest[]
  try {
    rows = state.store.listStandingChangeRequests()
  } catch {
    return ['standing requests: could not be read']
  }
  if (rows.length === 0) return ['standing requests: none']
  const now = state.context.ports.clock.now()
  const refused = rows
    .filter((row) => row.refusedAt !== null)
    .map(
      (row) =>
        `${row.repo}#${row.number}: GitHub refused the dismissal ${formatAge(now - (row.refusedAt ?? now))} ago; PRowlet tries again ${row.nextCheckAt > now ? `in ${formatAge(row.nextCheckAt - now)}` : 'at the next pass'}, less and less often, down to once a day`,
    )
  return [standingSentence(rows, paused), ...refused]
}

const KEPT =
  'a request that already stands is not taken back by this switch: it is taken back when the problems are gone, when you dismiss the findings, when the repository stops asking or when the pull request closes'

function status(state: State): void {
  const { config, store, context } = state
  const current = store.getState()
  const off = !requestChangesOn(current)
  const lines = [
    `switch: ${off ? 'off: every would-be request for changes is a Comment; `prowlet request-changes on` turns it on' : "on: requesting is up to the repository's own setting and the other gates; `prowlet request-changes off` turns it off"}`,
    `note: ${KEPT}`,
    'a request is made only for a confirmed problem, at its level, that must be fixed before merging',
    ...standing(state, current.paused),
  ]
  const opted = config.watch.repos.filter((r) => r.settings.requestChanges === true)
  if (opted.length === 0) lines.push('repositories: none has request_changes = true in config.toml')
  for (const { pattern, settings } of opted) {
    const { security, intent, other } = settings.requestLevels ?? DEFAULT_REQUEST_LEVELS
    const posts = settings.publish === 'post' ? 'posts' : 'leaves drafts (needs publish = "post")'
    lines.push(
      `repository ${pattern}: ${posts}; requests at: security ${security}, intent ${intent}, anything else ${other}`,
    )
  }
  context.io.out(`prowlet request-changes\n${lines.map((l) => `  ${l}\n`).join('')}`)
}

export async function requestChangesCommand(context: CommandContext): Promise<number> {
  const [word, ...rest] = context.args
  if (rest.length > 0 || (word !== 'off' && word !== 'on' && word !== 'status')) {
    return usage(context, SYNOPSIS)
  }
  return withState(context, (state) => {
    const { store } = state
    if (word === 'status') {
      status(state)
      return Promise.resolve(EXIT_OK)
    }
    const wasOff = !requestChangesOn(store.getState())
    if ((word === 'off') === wasOff) {
      context.io.out(`requesting changes is already ${word}\n`)
      return Promise.resolve(EXIT_OK)
    }
    store.patchState({ requestChangesOff: word === 'off' })
    event(
      state,
      word === 'off' ? 'you turned requesting changes off' : 'you turned requesting changes on',
    )
    if (word === 'off') {
      const stands = standing(state, store.getState().paused)
      context.io.out(
        `requesting changes is off: no new request for changes from now on; a review that would have requested changes is a Comment\n` +
          `  note: ${KEPT}\n${stands.map((line) => `  ${line}\n`).join('')}`,
      )
    } else {
      context.io.out(
        'requesting changes is on: a repository with request_changes = true and publish = "post" may get one\n',
      )
    }
    return Promise.resolve(EXIT_OK)
  })
}
