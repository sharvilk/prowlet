// `prowlet menubar install|remove|status`: the owl in the macOS menu bar (menubar-install.ts builds it). It is a bonus: the
// terminal, the window and `prowlet status` work the same without it. Two more words exist for the applet and are not
// listed in the help:
//
//   menubar model --json   the menu as JSON: the inbox, turned into the icon, the count and the rows (the applet only
//                          draws it); read from the state database like `inbox`, and nothing is sent anywhere
//   menubar link <url>     opens one pull request's page where `open_links_with` says; any other address is refused
//
// Exit codes: 0 done (including "not built yet on this system"); 1 refused or failed, with one stderr line saying
// why; 2 a usage error.

import type { CommandContext } from './commands.js'
import { EXIT_FAILED, EXIT_OK, loadConfig, usage, withState } from './command-common.js'
import { buildMenuModel } from './menubar-model.js'
import { describeStatus, installMenubar, menubarStatus, removeMenubar } from './menubar-install.js'
import type { MenubarOutcome } from './menubar-install.js'
import { isPullPageUrl } from './openLinks.js'
import { firstReviewWaits } from './firstReviewWait.js'
import { inboxDocument, readInbox } from './views.js'

const SYNOPSIS = 'menubar install|remove|status'
const NOT_A_PULL_PAGE = 'only a pull request page on github.com can be opened; nothing was started'

export async function menubarCommand(context: CommandContext): Promise<number> {
  const [word, ...rest] = context.args
  switch (word) {
    case 'install':
    case 'remove':
    case 'status':
      return rest.length === 0 ? visible(context, word) : usage(context, SYNOPSIS)
    case 'model':
      return rest.length === 1 && rest[0] === '--json'
        ? model(context)
        : usage(context, 'menubar model --json')
    case 'link':
      return rest.length === 1
        ? link(context, rest[0] as string)
        : usage(context, 'menubar link <url>')
    default:
      return usage(context, SYNOPSIS)
  }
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
  if (word === 'install') return report(context, await installMenubar(ports))
  if (word === 'remove') return report(context, await removeMenubar(ports))
  const described = describeStatus(await menubarStatus(ports))
  context.io.out(`${described.line}\n`)
  if (described.fix !== null) context.io.out(`${described.fix}\n`)
  return EXIT_OK
}

async function model(context: CommandContext): Promise<number> {
  return withState(context, async ({ config, store }) => {
    const { clock, app } = context.ports
    const view = readInbox(
      store,
      await app.lock.inspect(),
      config.schedule.timeZone,
      clock.now(),
      undefined,
      undefined,
      [],
      firstReviewWaits(store, config.watch, clock.now()).until,
    )
    const menu = buildMenuModel({
      inbox: inboxDocument(view),
      windowEnabled: config.window.enabled,
      dailyCap: config.schedule.dailyCap,
      drawCount: false,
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
