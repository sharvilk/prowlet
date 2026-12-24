// `prowlet init [--yes] [--webhook <url>|-] [--no-service] [--repos <list>]`: set PRowlet up once,
// then leave it running in the background.
//
//   flags ─► checks (git, gh signed in with `repo`, claude signed in, and `gh` naming an account to pin): any failure stops here, exit 1
//     │
//     ▼
//   questions (only at a terminal, never with --yes): repositories (offered from the repositories
//     │   that recently asked for a review, read from GitHub; Enter takes them all), webhook
//     │
//     ▼
//   what leaves this machine, stated once ─► config.toml (new, or the asked-for edits to the old),
//     │   with the GitHub login `gh` has active pinned under [github] account (always written), and a line saying which account PRowlet is pinned to
//     │
//     ▼
//   recorded repository ids (init-pins.ts): an unreadable one is re-recorded only on the owner's own y at a terminal, never with --yes; a readable one is never changed
//     │
//     ▼
//   background service? ─ --no-service, no service manager, an "n", no terminal ─► skipped, exit 0
//     │ install ─► wait for the first watch pass in the state database
//     ▼
//   (a live service is restarted when config.toml was written or changed, or when another PRowlet started it)
//   running, or waiting for a foreground PRowlet to stop ─► on macOS, the menu bar owl is offered (default yes; --no-menubar
//     or an "n" skips it; it is not offered again once installed and current, nor after `menubar remove`; a failure
//     there is told but never fails init) ─► exit 0
//   not running or not installed ─► "configured ✔, background ✗", exit 3
//
// On a terminal every question comes first (the sign-in checks run before them, under one waiting line), then the list
// of steps runs to the end by itself; a recorded id that needs the owner's answer is the one question asked inside it.
// Elsewhere the lines and questions come in the order above, as a script reads them.
//
// Exit codes: 0 done (running, or skipped on purpose); 1 a check failed or a file could not be
// read or written; 2 a usage error; 3 configured, but the background service is not running.
// Nothing is written before every check has passed, and an existing file is never replaced
// without saying what would change.

import { resolveConfig, resolveUnpinnedConfig, describeIssue } from './config.js'
import type { UnpinnedConfig } from './config.js'
import { INIT_NO_ACCOUNT_SENTENCE } from './account.js'
import type { CommandContext } from './commands.js'
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE } from './command-common.js'
import { errorCodeOf } from './engineTypes.js'
import { HOST_REFUSED, PULL_LINK_FOR_REPO_REFUSED } from './github-ref.js'
import { CHECK_TIMEOUT_MS, runChecks } from './init-checks.js'
import type { CheckId, Checked } from './init-checks.js'
import {
  COMPILE_TIMEOUT_MS,
  installMenubar,
  menubarPaths,
  menubarStatus,
} from './menubar-install.js'
import { progress, shortReason, takePlain } from './progress.js'
import type { Ending, Progress, StepSpec } from './progress.js'
import {
  applyEdits,
  describeChanges,
  listRefusal,
  newConfigText,
  parseRepoList,
} from './init-config.js'
import { repinStep } from './init-pins.js'
import { SUGGEST_UNREADABLE, suggestRepos } from './init-suggest.js'
import {
  BOOTOUT_TIMEOUT_MS,
  confirmRunning,
  describeLiveness,
  detectManager,
  installService,
  lingerNote,
} from './service.js'
import { watchesNothing } from './watch-scope.js'
import { checkWebhookUrl } from './webhookPayload.js'

/** The sentence for a list that did not read: a pull request link, another host, or the general one. */
function reposRefusal(text: string): string {
  const why = listRefusal(text)
  return why === 'pull' ? REPOS_PULL_LINK : why === 'host' ? REPOS_OTHER_HOST : REPOS_MALFORMED
}

/** Exit code for a configured PRowlet whose background service is not running. */
export const EXIT_BACKGROUND_FAILED = 3

export const INIT_SYNOPSIS =
  'init [--yes] [--webhook <url>|-] [--no-service] [--no-menubar] [--repos <list>]'

/** Where a webhook address can come from without showing in the process's arguments. */
export const WEBHOOK_ENV = 'PROWLET_WEBHOOK'

const REPOS_NEEDED =
  'prowlet: init needs the repositories to watch: pass --repos "owner/name,owner/*" (repository links and SSH remotes work too)'
const REPOS_PULL_LINK = `prowlet: ${PULL_LINK_FOR_REPO_REFUSED}`
const REPOS_OTHER_HOST = `prowlet: ${HOST_REFUSED}`
const REPOS_MALFORMED =
  'prowlet: --repos must be a comma-separated list of owner/name or owner/* entries, or repository links or SSH remotes'
const ROOT_REFUSED =
  "prowlet: run as yourself, not as root: a root service would review with root's files in reach"
const WEBHOOK_SENDS =
  'A webhook gets a short message when a draft is ready, when a pull request needs you and when something fails: ' +
  "the repository, the pull request's number, title and address, and a line with finding counts. " +
  'Never code, a token or the review itself.'
const MAX_WEBHOOK_TRIES = 3

type Flags = {
  yes: boolean
  noService: boolean
  noMenubar: boolean
  repos?: string
  webhook?: string
}

function parseFlags(args: readonly string[]): Flags | null {
  const flags: Flags = { yes: false, noService: false, noMenubar: false }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string
    if (arg === '--yes') flags.yes = true
    else if (arg === '--no-service') flags.noService = true
    else if (arg === '--no-menubar') flags.noMenubar = true
    else if (arg === '--repos' || arg === '--webhook') {
      const value = args[++i]
      if (value === undefined) return null
      if (arg === '--repos') flags.repos = value
      else flags.webhook = value
    } else if (arg.startsWith('--repos=')) flags.repos = arg.slice('--repos='.length)
    else if (arg.startsWith('--webhook=')) flags.webhook = arg.slice('--webhook='.length)
    else return null
  }
  return flags
}

/** The webhook as `config.toml` should hold it: "" for none, or the checked address; the message when it will not do. */
function webhookValue(text: string): { ok: true; url: string } | { ok: false; message: string } {
  if (text.trim() === '') return { ok: true, url: '' }
  const checked = checkWebhookUrl(text)
  return checked.ok
    ? checked
    : { ok: false, message: checked.message.replace(/^notify\.webhook /, '') }
}

const yes = (answer: string | null): boolean => /^\s*y(es)?\s*$/i.test(answer ?? '')

const OWNER_STOPS = 'It finishes what it is writing to GitHub first.'

/** A function that asks or looks once, and answers the same from then on. */
function once<T>(work: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined
  return () => (made ??= work())
}

type Run = {
  context: CommandContext
  view: Progress
  /** Whether anything was written, for what a failure says about the rest. */
  wrote: boolean
  /** Whether the background service was set up, for what can be done next. */
  running: boolean
}

function ending(run: Run, code: number): Ending {
  if (code !== EXIT_OK) {
    return run.wrote
      ? { rest: 'Your settings are saved.' }
      : { rest: 'Nothing was written.', again: 'prowlet init' }
  }
  const check: [string, string] = ['Check that all is well', 'prowlet doctor']
  return {
    title: 'All set',
    next: run.running
      ? [['See what it is doing', 'prowlet tui'], ['Open the window', 'prowlet open'], check]
      : [['Start watching', 'prowlet start'], check],
  }
}

export async function initCommand(context: CommandContext): Promise<number> {
  const { io, ports } = context
  const { setup } = ports
  const { plain, args } = takePlain(context.args)
  const view = progress({ io, clock: ports.clock, env: setup.env, terminal: ports.live, plain })
  const run: Run = { context, view, wrote: false, running: false }
  try {
    const code = await setUp(run, args)
    view.finish(code, ending(run, code))
    return code
  } finally {
    view.dispose()
  }
}

async function setUp(run: Run, args: readonly string[]): Promise<number> {
  const { context, view } = run
  const { ports } = context
  const { setup, app } = ports
  const say = (line: string): void => view.line(line)
  const fail = (line: string): void => view.error(line)

  const flags = parseFlags(args)
  if (flags === null) {
    fail(`prowlet: usage: prowlet ${INIT_SYNOPSIS}`)
    return EXIT_USAGE
  }
  if (setup.uid === 0) {
    fail(ROOT_REFUSED)
    return EXIT_USAGE
  }
  let wantRepos: string[] | undefined
  if (flags.repos !== undefined) {
    wantRepos = parseRepoList(flags.repos) ?? undefined
    if (wantRepos === undefined) {
      fail(reposRefusal(flags.repos))
      return EXIT_USAGE
    }
  }
  // The address by flag (`-` reads one line from standard input), else the environment variable.
  // An address in the flag shows in the process's arguments; the other two do not.
  let wantWebhook: string | undefined
  let webhookFrom: string | undefined
  let webhookText: string | undefined = flags.webhook
  if (flags.webhook === '-') {
    const line = await setup.terminal.ask('')
    if (line === null) {
      fail('prowlet: --webhook - needs the address as one line on standard input')
      return EXIT_USAGE
    }
    webhookText = line.replace(/\r$/, '')
    webhookFrom = '--webhook -'
  } else if (flags.webhook !== undefined) webhookFrom = '--webhook'
  else if ((setup.env[WEBHOOK_ENV] ?? '') !== '') {
    webhookText = setup.env[WEBHOOK_ENV]
    webhookFrom = WEBHOOK_ENV
  }
  if (webhookText !== undefined) {
    const checked = webhookValue(webhookText)
    if (!checked.ok) {
      fail(`prowlet: ${webhookFrom} ${checked.message}`)
      return EXIT_USAGE
    }
    wantWebhook = checked.url
  }

  const file = await app.readConfig()
  if (file.kind === 'unreadable') {
    fail(`prowlet: ${app.paths.config} could not be read`)
    return EXIT_FAILED
  }
  // An older file with no account reads here too: init is what pins it.
  let existing: UnpinnedConfig | null = null
  if (file.kind === 'text') {
    const resolved = resolveUnpinnedConfig(file.text, app.systemTimeZone())
    if (!resolved.ok) {
      for (const issue of resolved.issues)
        fail(`prowlet: ${app.paths.config}: ${describeIssue(issue)}`)
      fail('prowlet: fix the file, or move it aside, then run init again')
      return EXIT_FAILED
    }
    existing = resolved.config
  }
  const asking = setup.terminal.interactive && !flags.yes
  if (existing === null && wantRepos === undefined && !asking) {
    fail(REPOS_NEEDED)
    return EXIT_USAGE
  }

  const background = once(() => decideBackground(context, flags, asking))
  const owl = once(() => decideOwl(context, flags, asking))
  /** Draws the list. What will run is asked or looked up first, so that the whole list shows from the start. */
  const begin = async (): Promise<void> => {
    if (!view.live) return
    const wanted = await background()
    const added = wanted.run && (await owl()).add
    view.begin('Setting up PRowlet', initSteps(setup.platform, wanted.run, added))
  }

  if (view.live && !asking) await begin()
  if (asking) view.waiting('Looking at your sign-ins')
  const report = (id: CheckId, found?: Checked): void => {
    if (found === undefined) view.start(id)
    else if (found.ok) view.done(id, found.line.replace(/^(GitHub|Claude): /, ''))
    else view.failed(id, shortReason(found.line))
  }
  const checks = await runChecks(ports, report)
  view.clear()
  /** A check that failed before the questions is shown on the same list as one that failed during it. */
  const refused = async (): Promise<number> => {
    if (asking && view.live) {
      const owlWanted = !flags.noService && !flags.noMenubar && setup.platform === 'darwin'
      view.begin('Setting up PRowlet', initSteps(setup.platform, !flags.noService, owlWanted))
      for (const [id, found] of checks.results) report(id, found)
    }
    return EXIT_FAILED
  }
  for (const line of checks.passed) view.chatter(`✔ ${line}`)
  if (checks.failed.length > 0) {
    const code = await refused()
    for (const line of checks.failed) fail(`prowlet: ${line}`)
    if (!view.live) fail('prowlet: nothing was written')
    return code
  }
  const account = checks.account
  if (account === null) {
    const code = await refused()
    fail(`prowlet: ${INIT_NO_ACCOUNT_SENTENCE}`)
    if (!view.live) fail('prowlet: nothing was written')
    return code
  }

  if (existing === null && asking) {
    if (wantRepos === undefined) {
      // The suggestions are read as the account init is about to pin, not as whichever `gh` has active.
      app.pinAccount(account)
      view.waiting('Looking for recent review requests')
      const suggested = await suggestRepos(ports)
      view.clear()
      if (suggested.kind === 'unreadable') say(SUGGEST_UNREADABLE)
      if (suggested.kind === 'found') {
        say('Recent review requests came from:')
        suggested.repos.forEach((s, i) => say(`  ${i + 1}. ${s.repo} (${s.count})`))
      }
      const answer = await setup.terminal.ask(
        suggested.kind === 'found'
          ? 'Repositories to review (comma-separated owner/name, owner/* or links; Enter = all of these): '
          : 'Repositories to review (comma-separated owner/name, owner/* or links): ',
      )
      const everything =
        suggested.kind === 'found' && answer !== null && answer.trim() === ''
          ? suggested.repos.map((s) => s.repo).join(',')
          : (answer ?? '')
      wantRepos = parseRepoList(everything) ?? undefined
      if (wantRepos === undefined) {
        fail(answer === null || answer.trim() === '' ? REPOS_NEEDED : reposRefusal(everything))
        return EXIT_USAGE
      }
    }
    if (wantWebhook === undefined) {
      say(WEBHOOK_SENDS)
      for (let tries = 1; wantWebhook === undefined; tries++) {
        const checked = webhookValue(
          (await setup.terminal.ask('Webhook address (blank = none): ')) ?? '',
        )
        if (checked.ok) wantWebhook = checked.url
        else {
          fail(`prowlet: the webhook ${checked.message}`)
          if (tries >= MAX_WEBHOOK_TRIES) return EXIT_USAGE
        }
      }
    }
  }

  // The configuration: written new, or changed only as far as the owner agreed. Decided before it is written, so
  // that on a terminal every question comes before the list.
  let webhookInEffect = existing?.notify.webhook ?? ''
  let pinnedTo = existing?.github.account ?? null
  let write: { text: string; said: string } | null = null
  if (existing === null) {
    webhookInEffect = wantWebhook ?? ''
    const text = newConfigText({
      repos: wantRepos ?? [],
      webhook: webhookInEffect,
      macos: setup.platform === 'darwin',
      account,
    })
    write = { text, said: `Wrote ${app.paths.config}` }
    pinnedTo = account
  } else {
    const changes = describeChanges(existing, {
      repos: wantRepos,
      webhook: wantWebhook,
      account,
    })
    if (changes.length === 0) view.chatter(`Kept ${app.paths.config}; nothing to change.`)
    else {
      say(`${app.paths.config} would change:`)
      for (const line of changes) say(`  - ${line}`)
      const apply =
        flags.yes || (asking && yes(await setup.terminal.ask('Apply these changes? [y/N] ')))
      const edited =
        apply && file.kind === 'text'
          ? applyEdits(
              file.text,
              { repos: wantRepos, webhook: wantWebhook, account },
              app.systemTimeZone(),
            )
          : undefined
      if (!apply) say('Left it as it was. To apply the changes, run init again with --yes.')
      else if (edited === null || edited === undefined) {
        fail(`prowlet: ${app.paths.config} could not be edited safely; change it by hand`)
        return EXIT_FAILED
      } else {
        write = { text: edited, said: 'Changed it.' }
        webhookInEffect = wantWebhook ?? webhookInEffect
        pinnedTo = account
      }
    }
  }

  if (asking && view.live) {
    await begin()
    for (const [id, found] of checks.results) report(id, found)
  }
  view.start('repos')
  view.done(
    'repos',
    wantRepos !== undefined && write !== null ? wantRepos.join(', ') : 'as they were',
  )
  view.start('settings')
  if (write !== null) {
    try {
      await setup.files.writeAtomic(app.paths.config, write.text, 0o600, true)
    } catch (error) {
      fail(`prowlet: ${app.paths.config} could not be written (${errorCodeOf(error)})`)
      return EXIT_FAILED
    }
    run.wrote = true
    view.chatter(write.said)
  }
  const configTouched = write !== null

  if (pinnedTo === null) {
    // An older file the owner chose not to change: PRowlet refuses to run until it is pinned.
    fail(
      `prowlet: ${app.paths.config} still does not say which GitHub account PRowlet acts as, so PRowlet will not run; run \`prowlet init --yes\` to set it to @${account}`,
    )
    return EXIT_FAILED
  }
  view.done('settings', write === null ? 'kept as they were' : 'saved in config.toml')
  say(`GitHub account: PRowlet acts as @${pinnedTo}, even if you switch accounts in gh.`)
  await repinStep(view.live ? overList(context, view) : context, {
    yes: flags.yes,
    account: pinnedTo,
  })

  say('What leaves this machine, the same for every repository:')
  say("  - Code: each review sends the pull request's code to Anthropic through your own `claude`.")
  say(
    webhookInEffect === ''
      ? '  - Titles and summaries: no webhook is set, so none are sent anywhere.'
      : '  - Titles and summaries: sent to your webhook.',
  )
  say(
    "  - Transcripts: `claude` keeps each review's transcript on this machine for its `cleanupPeriodDays` setting, 30 days by default.",
  )
  say(
    existing?.schedule.waitForInteractive === true
      ? 'Reviews wait while one of your own Claude sessions is open (`wait_for_interactive = true`).'
      : 'Reviews do not wait for your own Claude sessions.',
  )

  return backgroundStep(run, await background(), owl, configTouched)
}

/** The same command beside a drawn list: its lines follow the list, and the list leaves the screen for a question. */
function overList(context: CommandContext, view: Progress): CommandContext {
  const { io, ports } = context
  const terminal = {
    interactive: ports.setup.terminal.interactive,
    ask(question: string) {
      view.pause()
      return ports.setup.terminal.ask(question)
    },
  }
  return {
    ...context,
    io: { err: io.err, out: (text) => view.line(text.replace(/\n$/, '')) },
    ports: { ...ports, setup: { ...ports.setup, terminal } },
  }
}

function initSteps(platform: string, background: boolean, owl: boolean): StepSpec[] {
  const signIn = { maxMs: CHECK_TIMEOUT_MS }
  return [
    { id: 'tools', name: platform === 'darwin' ? 'Tools on this Mac' : 'Tools here' },
    { id: 'github', name: 'GitHub sign-in', why: 'Asking GitHub who is signed in.', ...signIn },
    {
      id: 'claude',
      name: 'Claude sign-in',
      why: 'Asking Claude Code who is signed in.',
      ...signIn,
    },
    { id: 'repos', name: 'Your repositories' },
    { id: 'settings', name: 'Settings' },
    ...(background
      ? [
          { id: 'service', name: 'Background service' },
          { id: 'look', name: 'First look at GitHub' },
        ]
      : []),
    ...(owl ? [{ id: 'owl', name: 'Owl in the menu bar' }] : []),
  ]
}

type Background = { run: true } | { run: false; why: string; instead: string }

const RUN_BY_HAND = 'Run it with `prowlet start` in a terminal, or `prowlet run --once` from cron.'
const LATER =
  'To run it in the background later: `prowlet service install`; or use `prowlet start`.'

async function decideBackground(
  context: CommandContext,
  flags: Flags,
  asking: boolean,
): Promise<Background> {
  const { setup } = context.ports
  const skip = (why: string, instead: string): Background => ({ run: false, why, instead })
  if (flags.noService) return skip('--no-service was given', RUN_BY_HAND)
  const manager = await detectManager(setup)
  if (manager.kind === 'none') return skip(manager.why, RUN_BY_HAND)
  if (!flags.yes) {
    if (!asking) return skip('not at a terminal, and --yes was not given', LATER)
    const answer = await setup.terminal.ask('Run PRowlet in the background now? [Y/n] ')
    if (answer === null || (answer.trim() !== '' && !yes(answer)))
      return skip('you chose not to', LATER)
  }
  return { run: true }
}

async function backgroundStep(
  run: Run,
  wanted: Background,
  owl: () => Promise<Owl>,
  configTouched: boolean,
): Promise<number> {
  const { context, view } = run
  const { ports } = context
  const { setup, app } = ports
  const say = (line: string): void => view.line(line)

  if (!wanted.run) {
    say(`Configured. Not running in the background: ${wanted.why}.`)
    say(wanted.instead)
    return EXIT_OK
  }

  const stuck = (step: string, reason: string): number => {
    view.failed(step, shortReason(reason))
    view.error(
      `configured ✔, background ✗: ${reason}. Fix it, then run \`prowlet service install\`.`,
    )
    view.error(`The service's output goes to ${app.paths.log}`)
    return EXIT_BACKGROUND_FAILED
  }
  view.start('service')
  const since = ports.clock.now()
  const installed = await installService(ports, {
    restart: configTouched,
    onStop: () => view.start('service', { why: OWNER_STOPS, maxMs: BOOTOUT_TIMEOUT_MS }),
  })
  if (!installed.ok) return stuck('service', installed.reason)
  view.chatter(installed.message)
  view.done(
    'service',
    installed.change === 'none' ? 'already set up' : 'installed, starts when you log in',
  )
  view.start('look', {
    why: 'Reading which pull requests ask for you.',
    maxMs: setup.heartbeat.waitMs,
  })
  const alive = describeLiveness(await confirmRunning(ports, since, installed), app.paths.log)
  if (!alive.ok) return stuck('look', alive.line)
  run.running = true
  view.chatter(alive.line)
  view.done('look', alive.line.replace(/^PRowlet (is |was )?/, ''))
  const written = await app.readConfig()
  const nowConfig =
    written.kind === 'text' ? resolveConfig(written.text, app.systemTimeZone()) : null
  if (nowConfig?.ok === true && watchesNothing(nowConfig.config.watch)) {
    say('It watches nothing yet: list repositories under [repos] in config.toml.')
  }
  const linger = await lingerNote(ports, installed.kind)
  if (linger !== null) say(linger)
  await menubarStep(run, await owl())
  return EXIT_OK
}

/** Whether the menu bar owl is to be added, and what is said when it is not. */
type Owl = { add: boolean; note: string | null }

/** The owl is offered on macOS; an earlier removal or a current install is left as it is. */
async function decideOwl(context: CommandContext, flags: Flags, asking: boolean): Promise<Owl> {
  const { ports } = context
  const { setup } = ports
  const no = (note: string | null): Owl => ({ add: false, note })
  if (flags.noMenubar || setup.platform !== 'darwin') return no(null)
  const { removed } = menubarPaths(setup, ports.app.paths.folder)
  if (await setup.files.exists(removed).catch(() => false)) {
    return no(
      'The menu bar owl was removed earlier and stays out. `prowlet menubar install` adds it again.',
    )
  }
  const status = await menubarStatus(ports)
  if (status.kind === 'installed' && status.complete && status.current) {
    return no('The menu bar owl is already installed.')
  }
  if (!flags.yes) {
    if (!asking) {
      return no(
        'The menu bar owl was not added: not at a terminal, and --yes was not given. `prowlet menubar install` adds it.',
      )
    }
    const answer = await setup.terminal.ask('Add the PRowlet owl to your menu bar? [Y/n] ')
    if (answer === null || (answer.trim() !== '' && !yes(answer))) {
      return no('Skipped the menu bar owl. `prowlet menubar install` adds it later.')
    }
  }
  return { add: true, note: null }
}

/** The menu bar owl, after the service runs. It is a bonus, so nothing here changes init's result. */
async function menubarStep(run: Run, owl: Owl): Promise<void> {
  const { context, view } = run
  if (owl.note !== null) view.line(owl.note)
  if (!owl.add) return
  view.start('owl', {
    why: 'macOS builds the owl on your Mac. This happens once.',
    maxMs: COMPILE_TIMEOUT_MS,
  })
  const outcome = await installMenubar(context.ports)
  if (outcome.ok === false) {
    view.failed('owl', 'not added')
    view.error(
      `The menu bar owl was not added: ${outcome.reason}. Reviews are not affected; \`prowlet menubar install\` tries again.`,
    )
    return
  }
  view.done('owl', 'installed')
  view.line(outcome.message)
}
