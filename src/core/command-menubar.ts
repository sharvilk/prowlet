// `prowlet menubar install|remove|status`: the owl in the macOS menu bar (menubar-install.ts builds it). It is a bonus: the
// terminal, the window and `prowlet status` work the same without it. Two more words exist for the applet and are not
// listed in the help:
//
//   menubar model --json [--states 2]
//                          the menu as JSON: the inbox, turned into the icon, the count and the rows (the applet only
//                          draws it); read from the state database like `inbox`, and nothing is sent anywhere. The
//                          applet of this build asks with `--states 2`; without it the answer is version 1, with the
//                          states an applet installed by an older version knows
//   menubar link <url>     opens one pull request's page where `open_links_with` says; any other address is refused
//
// Exit codes: 0 done (including "not built yet on this system"); 1 refused or failed, with one stderr line saying
// why; 2 a usage error.

import type { CommandContext } from './commands.js'
import { EXIT_FAILED, EXIT_OK, loadConfig, usage, withState } from './command-common.js'
import { LEGACY_MODEL_VERSION, MENU_MODEL_VERSION, buildMenuModel } from './menubar-model.js'
import type { StatesVersion } from './menubar-model.js'
import {
  COMPILE_TIMEOUT_MS,
  describeStatus,
  installMenubar,
  menubarStatus,
  removeMenubar,
} from './menubar-install.js'
import type { InstallPhase, MenubarOutcome } from './menubar-install.js'
import { progress, shortReason, takePlain } from './progress.js'
import { isPullPageUrl } from './openLinks.js'
import { firstReviewWaits } from './firstReviewWait.js'
import { nextQuietStart } from './scheduler.js'
import { inboxDocument, readInbox } from './views.js'

const SYNOPSIS = 'menubar install|remove|status'
const MODEL_SYNOPSIS = 'menubar model --json [--states 2]'
const NOT_A_PULL_PAGE = 'only a pull request page on github.com can be opened; nothing was started'

export async function menubarCommand(context: CommandContext): Promise<number> {
  const [word, ...rest] = context.args
  switch (word) {
    case 'install': {
      const { args } = takePlain(rest)
      return args.length === 0 ? visible(context, word) : usage(context, SYNOPSIS)
    }
    case 'remove':
    case 'status':
      return rest.length === 0 ? visible(context, word) : usage(context, SYNOPSIS)
    case 'model': {
      const states = statesAsked(rest)
      return states === null ? usage(context, MODEL_SYNOPSIS) : model(context, states)
    }
    case 'link':
      return rest.length === 1
        ? link(context, rest[0] as string)
        : usage(context, 'menubar link <url>')
    default:
      return usage(context, SYNOPSIS)
  }
}

/** Which states the asker knows, from the words after `model`; null for words that are not one of the two forms. */
function statesAsked(words: readonly string[]): StatesVersion | null {
  const [json, flag, value, ...more] = words
  if (json !== '--json' || more.length > 0) return null
  if (flag === undefined) return LEGACY_MODEL_VERSION
  return flag === '--states' && value === String(MENU_MODEL_VERSION) ? MENU_MODEL_VERSION : null
}

function report(context: CommandContext, outcome: MenubarOutcome): number {
  if (outcome.ok === false) {
    context.io.err(`prowlet: ${outcome.reason}\n`)
    return EXIT_FAILED
  }
  context.io.out(`${outcome.message}\n`)
  return EXIT_OK
}

async function visible(
  context: CommandContext,
  word: 'install' | 'remove' | 'status',
): Promise<number> {
  const { ports } = context
  if (word === 'install') return install(context)
  if (word === 'remove') return report(context, await removeMenubar(ports))
  const described = describeStatus(await menubarStatus(ports))
  context.io.out(`${described.line}\n`)
  if (described.fix !== null) context.io.out(`${described.fix}\n`)
  return EXIT_OK
}

const PHASE_DONE: Record<InstallPhase, string> = {
  build: 'built',
  sign: 'signed',
  start: 'installed',
}

async function install(context: CommandContext): Promise<number> {
  const { io, ports } = context
  const { plain } = takePlain(context.args)
  const view = progress({
    io,
    clock: ports.clock,
    env: ports.setup.env,
    terminal: ports.live,
    plain,
    home: ports.setup.home,
  })
  try {
    if (ports.setup.platform === 'darwin') {
      view.begin('Adding the owl to your menu bar', [
        {
          id: 'build',
          name: 'Build the owl',
          why: 'macOS builds the owl on your Mac. This happens once.',
          maxMs: COMPILE_TIMEOUT_MS,
        },
        { id: 'sign', name: 'Sign it' },
        { id: 'start', name: 'Start it' },
      ])
    }
    view.start('build')
    let phase: InstallPhase = 'build'
    const outcome = await installMenubar(ports, (next) => {
      if (next !== phase) view.done(phase, PHASE_DONE[phase])
      phase = next
      view.start(next)
    })
    let code = EXIT_OK
    if (outcome.ok === false) {
      view.failed(phase, shortReason(outcome.reason))
      view.error(`prowlet: ${outcome.reason}`, outcome.advice)
      code = EXIT_FAILED
    } else {
      view.done(phase, PHASE_DONE[phase])
      view.line(outcome.message)
    }
    view.end(code, code === EXIT_OK ? { title: 'The owl is watching' } : {})
    return code
  } finally {
    view.dispose()
  }
}

async function model(context: CommandContext, states: StatesVersion): Promise<number> {
  return withState(context, async ({ config, store }) => {
    const { clock, app } = context.ports
    const { timeZone, quietHours } = config.schedule
    const now = clock.now()
    const view = readInbox(
      store,
      await app.lock.inspect(),
      timeZone,
      now,
      undefined,
      undefined,
      [],
      firstReviewWaits(store, config.watch, now).until,
      quietHours,
      undefined,
      undefined,
      config.schedule.reviewsAtOnce,
    )
    const approvals = view.recent.filter(
      (item) =>
        item.kind === 'approved' && (item.jobId === null || !store.isApprovalSettled(item.jobId)),
    )
    const menu = buildMenuModel({
      inbox: inboxDocument(view),
      states,
      approvals: new Map(approvals.map((item) => [item.id, item.raisedAt])),
      quietStartsAt: nextQuietStart(now, quietHours, timeZone),
      windowEnabled: config.window.enabled,
      dailyCap: config.schedule.dailyCap,
      reviewing: store
        .listJobs(['reviewing'])
        .map((job) => ({ repo: job.repo, number: job.number })),
      githubFailure: store.getState().lastFailure?.kind ?? null,
      noRepos: config.watch.allow === 'list' && config.watch.repos.length === 0,
    })
    context.io.out(`${JSON.stringify(menu)}\n`)
    return EXIT_OK
  })
}

async function link(context: CommandContext, url: string): Promise<number> {
  if (!isPullPageUrl(url)) {
    context.io.err(`prowlet: ${NOT_A_PULL_PAGE}\n`)
    return EXIT_FAILED
  }
  const loaded = await loadConfig(context)
  if (!loaded.ok) return loaded.code
  const outcome = await context.ports.links.open(url, loaded.config.openLinksWith)
  if (!outcome.ok) {
    context.io.err(`prowlet: ${outcome.sentence}\n`)
    return EXIT_FAILED
  }
  return EXIT_OK
}
