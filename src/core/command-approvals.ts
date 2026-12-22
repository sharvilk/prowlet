// `prowlet approvals off | on | status`: the owner's switch for approving, kept in the state database. Off
// makes every would-be approval a Comment at once, including one that is about to be posted; on lets the other
// gates decide. It is one of three keys: the switch in code, the repository's `approve = true` and this one.
// `status` reads nothing from GitHub: it shows this switch, the switch in code, and each repository that
// opts in with its `publish` setting and whether the stale-approval rule is accepted in config.toml (`doctor`
// reads the rule itself).

import { approvalsOn, codeSwitch } from './approvalSwitch.js'
import type { CommandContext } from './commands.js'
import { EXIT_OK, usage, withState } from './command-common.js'
import type { State } from './command-common.js'
import { noteAsideHolds } from './publication-policy.js'

const SYNOPSIS = 'approvals off|on|status'

function event(state: State, detail: string): void {
  state.store.addEvent(
    { kind: 'approvals', repo: null, number: null, headSha: null, detail },
    state.context.ports.clock.now(),
  )
}

function status({ config, store, context }: State): void {
  const off = !approvalsOn(store.getState())
  const lines = [
    `switch: ${off ? 'off: every would-be approval is a Comment; `prowlet approvals on` turns it on' : 'on: approving is up to the other gates; `prowlet approvals off` turns it off'}`,
    'standing approvals: not taken back by a switch, a pause or this setting; a moved head, a stop signal on the pull request or a close takes them back',
    `in code: ${codeSwitch() ? 'on' : 'off: this PRowlet does not approve whatever is set here'}`,
  ]
  const opted = config.watch.repos.filter((r) => r.settings.approve === true)
  if (opted.length === 0) lines.push('repositories: none has approve = true in config.toml')
  for (const { pattern, settings } of opted) {
    const posts = settings.publish === 'post' ? 'posts' : 'leaves drafts (needs publish = "post")'
    const stale =
      settings.acceptStaleApproval === true
        ? 'stale-approval rule accepted'
        : 'approves only where its base branch dismisses approvals on new commits (`prowlet doctor` reads whether it does); accept_stale_approval = true in this entry accepts the rule instead'
    const hold =
      settings.holdForOthers === false
        ? "hold_for_others off: approves over another reviewer's standing request for changes"
        : "hold_for_others on: another reviewer's standing request for changes holds the approval (hold_for_others = false in this entry turns that off)"
    const lowered =
      settings.loweredHoldsApproval === false
        ? '; lowered_holds_approval off: a finding lowered to a nit does not hold the approval'
        : ''
    const noteAside = !noteAsideHolds(settings.noteAsideHoldsApproval)
      ? '; note_aside_holds_approval off: a review whose findings one of your notes set aside may approve, and says so'
      : ''
    const refuted =
      settings.refutedHoldsApproval === 'all'
        ? '; refuted_holds_approval all: a finding the trace pass reported and the verifier refuted holds the approval too'
        : ''
    const mode =
      settings.approvalMode === undefined || settings.approvalMode === 'balanced'
        ? ''
        : settings.approvalMode === 'strict'
          ? '; approval_mode strict: approves only a review with nothing above a nit'
          : '; approval_mode lenient: approves a review with minors and nothing more serious, however many'
    const files = [
      settings.sensitiveFiles === 'hold'
        ? '; sensitive_files hold: a change to sensitive files is handed to you, not posted'
        : '',
      settings.unusualFiles === 'hold'
        ? '; unusual_files hold: a change to a file that is neither source nor docs is handed to you'
        : '',
    ].join('')
    lines.push(
      `repository ${pattern}: ${posts}; ${stale}; ${hold}${lowered}${noteAside}${refuted}${mode}${files}`,
    )
  }
  context.io.out(`prowlet approvals\n${lines.map((l) => `  ${l}\n`).join('')}`)
}

export async function approvalsCommand(context: CommandContext): Promise<number> {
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
    const wasOff = !approvalsOn(store.getState())
    if ((word === 'off') === wasOff) {
      context.io.out(`approvals are already ${word}\n`)
      return Promise.resolve(EXIT_OK)
    }
    store.patchState({ approvalsOff: word === 'off' })
    event(state, word === 'off' ? 'you turned approvals off' : 'you turned approvals on')
    context.io.out(
      word === 'off'
        ? 'approvals are off: every would-be approval is a Comment from now on\n'
        : 'approvals are on: the other gates decide whether PRowlet approves\n',
    )
    return Promise.resolve(EXIT_OK)
  })
}
