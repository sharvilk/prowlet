// The command table. The help, the router and the "not built yet" answer are all made from it, so
// nothing can name a command the router does not know. A command joins the table with a
// `handler` when it is built; until then it is listed and answers that it is not built.

import { approvalsCommand } from './command-approvals.js'
import { requestChangesCommand } from './command-request-changes.js'
import { askCommand } from './command-ask.js'
import { dismissCommand } from './command-dismiss.js'
import {
  dismissFindingCommand,
  findingsCommand,
  undismissFindingCommand,
} from './command-findings.js'
import { doctorCommand } from './command-doctor.js'
import { inboxCommand } from './command-inbox.js'
import { initCommand } from './command-init.js'
import { logCommand } from './command-log.js'
import { memoryCommand, rememberCommand } from './command-memory.js'
import { menubarCommand } from './command-menubar.js'
import { openCommand } from './command-open.js'
import { pauseCommand, resumeCommand } from './command-pause.js'
import { queueCommand } from './command-queue.js'
import { resetCommand } from './command-reset.js'
import { reviewCommand } from './command-review.js'
import { runCommand } from './command-run.js'
import { startCommand } from './command-start.js'
import { restartCommand, serviceCommand } from './command-service.js'
import { statusCommand } from './command-status.js'
import { uiCommand } from './command-ui.js'
import { usageCommand } from './command-usage.js'
import { windowCommand } from './command-window-signout.js'
import type { Ports } from './ports.js'

export type Io = {
  out(text: string): void
  err(text: string): void
}

export type CommandContext = {
  /** The arguments after the command name. */
  args: readonly string[]
  io: Io
  ports: Ports
}

/** Runs a command and returns its exit code. */
export type Handler = (context: CommandContext) => number | Promise<number>

export type Command = {
  name: string
  /** How it is typed after `prowlet `, for the help. */
  synopsis: string
  /** One sentence: what it does. */
  summary: string
  /** Its flags, shown on a line under it. */
  options?: { synopsis: string; summary: string }
  /** The first argument must be one of these. */
  choices?: readonly string[]
  /** Absent until the command is built. */
  handler?: Handler
}

export const COMMANDS: readonly Command[] = [
  {
    name: 'init',
    synopsis: 'init',
    summary: 'set up GitHub, Claude and the repositories, then run in the background',
    options: {
      synopsis: '--no-service | --no-menubar | --yes | --repos <l> | --webhook <url>|-',
      summary:
        'configure only · no menu bar owl · ask nothing · the allow-list · the webhook, without the question (`-` reads it from standard input, as does PROWLET_WEBHOOK; `<url>` shows it to other programs)',
    },
    handler: initCommand,
  },
  {
    name: 'start',
    synopsis: 'start',
    summary: 'run in this terminal: the same process the service runs',
    options: {
      synopsis: '--dry',
      summary: 'review and record, post nothing',
    },
    handler: startCommand,
  },
  {
    name: 'service',
    synopsis: 'service install|remove',
    summary: 'repair or remove the background service (setup does the install)',
    choices: ['install', 'remove'],
    handler: serviceCommand,
  },
  {
    name: 'restart',
    synopsis: 'restart',
    summary:
      'restart the background service, whatever version it is (after an update or a change to config.toml)',
    handler: restartCommand,
  },
  {
    name: 'reset',
    synopsis: 'reset',
    summary:
      'start fresh: move the history (reviews, findings, inbox, activity, usage) aside; the settings, the sign-in, the clones, the pause and approvals switches and the approvals still standing carry on (stops and starts the background service)',
    options: {
      synopsis: '--yes',
      summary: 'ask nothing; without it a terminal is asked first and anything else is refused',
    },
    handler: resetCommand,
  },
  {
    name: 'run',
    synopsis: 'run --once',
    summary: 'one check-and-review pass, then exit (cron, CI, a quick test)',
    options: {
      synopsis: '--dry',
      summary: 'review and record, post nothing',
    },
    handler: runCommand,
  },
  {
    name: 'status',
    synopsis: 'status',
    summary: 'running? last check, queue, reviews today, what is next',
    handler: statusCommand,
  },
  {
    name: 'inbox',
    synopsis: 'inbox',
    summary: 'what needs you, what finished lately, and whether PRowlet is healthy',
    options: {
      synopsis: '--json',
      summary: 'print as JSON',
    },
    handler: inboxCommand,
  },
  {
    name: 'dismiss',
    synopsis: 'dismiss <owner/repo#N | link | id>',
    summary: 'take an item off "needs you" on this Mac only; nothing changes on GitHub',
    handler: dismissCommand,
  },
  {
    name: 'findings',
    synopsis: 'findings <owner/repo#N | link>',
    summary:
      "the findings that hold a pull request's approval, with their ids, and the ones you dismissed",
    handler: findingsCommand,
  },
  {
    name: 'dismiss-finding',
    synopsis:
      'dismiss-finding <owner/repo#N | link> <id> --reason "<text>" [--head <sha> --ref <code>] [--include-same-title] [--remember]',
    summary:
      "say one finding is not a problem: it stops holding that pull request's approval, on this Mac only, and a review of it is queued; --remember also keeps your reason as a note for the repository",
    handler: dismissFindingCommand,
  },
  {
    name: 'undismiss-finding',
    synopsis: 'undismiss-finding <owner/repo#N | link> <id> [--head <sha> --ref <code>]',
    summary: 'undo a dismissal: the finding holds the approval again at the next review',
    handler: undismissFindingCommand,
  },
  {
    name: 'remember',
    synopsis: 'remember <owner/repo> "<fact>"',
    summary:
      'keep a note about a repository, as a plain file on this Mac (up to 500 characters; reviews of that repository are told it)',
    handler: rememberCommand,
  },
  {
    name: 'memory',
    synopsis: 'memory <owner/repo> | memory remove <id>',
    summary: 'list the notes you keep about a repository, with their ids, or remove one by its id',
    handler: memoryCommand,
  },
  {
    name: 'tui',
    synopsis: 'tui',
    summary:
      'the whole of PRowlet in a full-screen terminal: inbox, pull requests, activity and the actions',
    options: {
      synopsis: '--plain',
      summary: 'no colour (NO_COLOR does the same)',
    },
    handler: uiCommand,
  },
  {
    name: 'open',
    synopsis: 'open',
    summary: 'open the PRowlet window: what needs you, pull requests, activity and usage',
    options: {
      synopsis: '--print',
      summary: 'print the address instead of opening it (it works once, for 60 seconds)',
    },
    handler: openCommand,
  },
  {
    name: 'ui',
    synopsis: 'ui',
    summary: 'another name for open: the PRowlet window',
    options: {
      synopsis: '--print',
      summary: 'print the address instead of opening it (it works once, for 60 seconds)',
    },
    handler: openCommand,
  },
  {
    name: 'window',
    synopsis: 'window sign-out',
    summary:
      'sign every open PRowlet window out at once (a window stays signed in across a restart for 12 hours of disuse)',
    choices: ['sign-out'],
    handler: windowCommand,
  },
  {
    name: 'menubar',
    synopsis: 'menubar install|remove|status',
    summary:
      'the owl in the macOS menu bar: how many pull requests need you, and two clicks to each one (init offers it)',
    choices: ['install', 'remove', 'status', 'model', 'link'],
    handler: menubarCommand,
  },
  {
    name: 'queue',
    synopsis: 'queue',
    summary: 'list the pull requests by state: reviewing, queued, backlog, failed',
    handler: queueCommand,
  },
  {
    name: 'usage',
    synopsis: 'usage',
    summary: 'what each review used of your Claude: tokens and API-equivalent dollars',
    options: {
      synopsis: '--today | --days <n> | --all | --json',
      summary: 'today only · the last n days (7 by default) · everything · print as JSON',
    },
    handler: usageCommand,
  },
  {
    name: 'review',
    synopsis: 'review <owner/repo#N | link>',
    summary: 'queue one pull request for review (a backlog, failed or dropped one too)',
    handler: reviewCommand,
  },
  {
    name: 'ask',
    synopsis: 'ask <owner/repo#N | link> "<question>"',
    summary:
      'ask the background service a question about a pull request PRowlet has reviewed, and wait for the answer (it only reads: nothing is written to GitHub)',
    options: {
      synopsis: '--history | --json',
      summary:
        "the pull request's questions and answers, oldest first · print the record as JSON, ten fields: { id, state, answer, sources, cost_usd, model, seconds, failure, notes, asked_at }, with cost_usd null when none was reported and standard output holding only records. Exit codes of this command: 0 answered · 1 failed or refused · 2 a usage mistake · 3 still working (it keeps running: see it with --history) · 130 cancelled with Ctrl-C",
    },
    handler: askCommand,
  },
  {
    name: 'replies',
    synopsis: 'replies',
    summary: 'list author replies waiting for you',
  },
  {
    name: 'pause',
    synopsis: 'pause',
    summary: 'stop starting reviews (requests are still found and queued)',
    handler: pauseCommand,
  },
  {
    name: 'resume',
    synopsis: 'resume',
    summary: 'start reviewing again',
    handler: resumeCommand,
  },
  {
    name: 'approvals',
    synopsis: 'approvals off|on|status',
    summary: 'turn approving off or on at any time, or show where it stands',
    choices: ['off', 'on', 'status'],
    handler: approvalsCommand,
  },
  {
    name: 'request-changes',
    synopsis: 'request-changes off|on|status',
    summary: 'turn requesting changes off or on at any time, or show where it stands',
    choices: ['off', 'on', 'status'],
    handler: requestChangesCommand,
  },
  {
    name: 'log',
    synopsis: 'log [--last <n> | --failure]',
    summary: 'what it did, in order',
    handler: logCommand,
  },
  {
    name: 'stats',
    synopsis: 'stats',
    summary: 'how it went, and what it cost',
  },
  {
    name: 'doctor',
    synopsis: 'doctor',
    summary: 'check the logins, token scopes, service and Claude Code version',
    options: {
      synopsis: '--json',
      summary: 'print the results as JSON',
    },
    handler: doctorCommand,
  },
  {
    name: 'eval',
    synopsis: 'eval <repo> [--last <n>]',
    summary: 'replay merged pull requests and score the reviews',
  },
  {
    name: 'self-review',
    synopsis: 'self-review',
    summary: 'review your own branch with the same rules, before you ask',
  },
]
