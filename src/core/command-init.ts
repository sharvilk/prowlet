// `prowlet init [--yes] [--webhook <url>|-] [--no-service] [--repos <list>]`: set PRowlet up once,
// then leave it running in the background.
//
//   flags ─► checks (git, gh signed in with `repo`, claude signed in, and `gh` naming an account to pin): any failure stops here, exit 1
//     │
//     ▼
//   questions (only at a terminal, never with --yes): repositories (offered from the repositories
//     │   that recently asked for a review, read from GitHub; Enter takes them all), webhook, and whether to review
//     │   your own pull requests too (default no; not asked when the file already says; yes writes "private")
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
import { EXIT_FAILED, EXIT_OK, EXIT_SIGINT, EXIT_USAGE } from './command-common.js'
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
import { TOTAL_LIMIT_MS, repinStep } from './init-pins.js'
import { SUGGEST_UNREADABLE, suggestRepos } from './init-suggest.js'
import {
  BOOTOUT_TIMEOUT_MS,
  confirmRunning,
  describeLiveness,
  detectManager,
  installService,
  lingerNote,
  lookThat,
  serviceStanding,
} from './service.js'
import { watchesNothing } from './watch-scope.js'
import { checkWebhookUrl } from './webhookPayload.js'

/** The sentence for a list that did not read: a pull request link, another host, or the general one. */
function reposRefusal(text: string): string {
  const why = listRefusal(text)
  return why === 'pull' ? REPOS_PULL_LINK : why === 'host' ? REPOS_OTHER_HOST : REPOS_MALFORMED
}

/** Whether the file says anything about the owner's own pull requests, for everything or for one entry. */
const saysOwn = ({ watch }: UnpinnedConfig): boolean =>
  watch.ownPullRequests !== undefined ||
  watch.repos.some((r) => r.settings.ownPullRequests !== undefined)

/** Exit code for a configured PRowlet whose background service is not running. */
export const EXIT_BACKGROUND_FAILED = 3

export const INIT_SYNOPSIS =
  'init [--yes] [--webhook <url>|-] [--no-service] [--no-menubar] [--repos <list>]'

/** Where a webhook address can come from without showing in the process's arguments. */
export const WEBHOOK_ENV = 'PROWLET_WEBHOOK'

const WEBHOOK_IN_ARGUMENTS =
  'prowlet: a webhook address can be a secret, and `--webhook <url>` leaves it in the process list; `--webhook -` or PROWLET_WEBHOOK keeps it out'

const REPOS_NEEDED =
  'prowlet: init needs the repositories to watch: pass --repos "owner/name,owner/*" (repository links and SSH remotes work too)'
const REPOS_PULL_LINK = `prowlet: ${PULL_LINK_FOR_REPO_REFUSED}`
const REPOS_OTHER_HOST = `prowlet: ${HOST_REFUSED}`
const REPOS_MALFORMED =
  'prowlet: --repos must be a comma-separated list of owner/name or owner/* entries, or repository links or SSH remotes'
const ROOT_REFUSED =
  "prowlet: run as yourself, not as root: a root service would review with root's files in reach"
const OWN_QUESTION = 'Review your own pull requests too? Only you see what it finds. [y/N] '
const OWN_SAID =
  'Your own pull requests will be reviewed for your eyes only; `own_pull_requests = "post"` posts the reviews. ' +
  'The ones already open wait in the backlog. A webhook, if you set one, gets their notices too, with the pull ' +
  'request’s title.'
const OTHERS_LEFT =
  'Left the other settings as they were. To apply those changes, run init again with --yes.'
const WEBHOOK_SENDS =
  'A webhook gets a short message when a draft is ready, when a pull request needs you and when something fails: ' +
  "the repository, the pull request's number, title and address, and a line with finding counts. " +
  'Never code, a token or the review itself.'
const MAX_WEBHOOK_TRIES = 3
const NO_ACCOUNT_ADVICE =
  '`gh` does not name a GitHub account PRowlet can use. Run `gh auth login`, then `prowlet init` again.'
const NOT_STARTED_ADVICE =
  'PRowlet is not running in the background yet. Run `prowlet doctor` to see why.'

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
  /** What became of config.toml: not written, written, or an existing one left as it was. */
  settings: 'none' | 'saved' | 'kept'
  /** The startup file and the service as they were before the service step; absent when it was never reached. */
  before?: Standing
  /** Whether the background service was set up, for what can be done next. */
  running: boolean
  /** Whether it is running itself, and not waiting for a PRowlet in a terminal to stop. */
  confirmed: boolean
  /** The repositories whose id was recorded again. */
  recorded: string[]
}

type Standing = Awaited<ReturnType<typeof serviceStanding>>

/** A question at a terminal that was cancelled with Ctrl-C, or whose input ended (Ctrl-D): init goes no further. */
class InitCancelled extends Error {
  constructor(readonly interrupted: boolean) {
    super('a question was not answered')
    this.name = 'InitCancelled'
  }
}

/** One question; at a terminal, no answer ends init. */
async function question(context: CommandContext, prompt: string): Promise<string | null> {
  const { terminal } = context.ports.setup
  const answer = await terminal.ask(prompt)
  if (answer === null && terminal.interactive) {
    throw new InitCancelled(terminal.interrupted?.() === true)
  }
  return answer
}

const SETTINGS_SAID = {
  none: null,
  saved: 'Your settings are saved.',
  kept: 'Your settings are kept as they were.',
} as const

/** What a run that did not finish left behind, stage by stage, and whether it wrote anything at all. */
async function leftBehind(run: Run): Promise<{ wrote: boolean; said: string }> {
  const { before, settings } = run
  const parts: string[] = []
  const about = SETTINGS_SAID[settings]
  const { recorded } = run
  const ids =
    recorded.length === 0
      ? null
      : `The repository id${recorded.length === 1 ? '' : 's'} of ${recorded.join(' and ')} ${recorded.length === 1 ? 'was' : 'were'} recorded.`
  let wrote = settings === 'saved' || ids !== null
  if (before !== undefined) {
    const after = await serviceStanding(run.context.ports)
    wrote ||= after.file !== before.file || (after.loaded && !before.loaded)
    if (about !== null) parts.push(about)
    const service = run.confirmed ? 'running' : after.loaded ? 'loaded' : 'not loaded'
    if (ids !== null) parts.push(ids)
    parts.push(
      `The startup file is ${after.file === null ? 'not ' : ''}in place and the service is ${service}.`,
    )
  } else if (wrote) {
    if (about !== null) parts.push(about)
    if (ids !== null) parts.push(ids)
  }
  if (!wrote) parts.unshift('Nothing was written.')
  return { wrote, said: parts.join(' ') }
}

async function ending(run: Run, code: number): Promise<Ending> {
  if (code !== EXIT_OK) {
    if (!run.view.live) return {}
    const { wrote, said } = await leftBehind(run)
    const log =
      run.before === undefined
        ? ''
        : ` The service's output goes to ${run.context.ports.app.paths.log}.`
    return { rest: `${said}${log}`, ...(wrote ? {} : { again: 'prowlet init' }) }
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
  const view = progress({
    io,
    clock: ports.clock,
    env: setup.env,
    terminal: ports.live,
    plain,
    home: setup.home,
  })
  const run: Run = {
    context,
    view,
    settings: 'none',
    running: false,
    confirmed: false,
    recorded: [],
  }
  try {
    const code = await setUp(run, args)
    view.end(code, await ending(run, code))
    return code
  } catch (error) {
    if (!(error instanceof InitCancelled)) throw error
    view.dispose()
    // the prompt line is still open
    io.out('\n')
    const { said } = await leftBehind(run)
    io.err(`prowlet: stopped at a question. ${said}\n`)
    return error.interrupted ? EXIT_SIGINT : EXIT_FAILED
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
    const line = await question(context, '')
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
    // a refused address has said why already; `--webhook ""` carries none
    if (webhookFrom === '--webhook' && checked.url !== '') view.error(WEBHOOK_IN_ARGUMENTS)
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
  if (asking) view.waiting('Looking at your sign-ins', { seconds: true })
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
    // the list says it in its own words, so this line is for a script's standard error
    view.error('prowlet: nothing was written', null)
    return code
  }
  const account = checks.account
  if (account === null) {
    const code = await refused()
    view.failed('github', 'no account PRowlet can use')
    view.error(`prowlet: ${INIT_NO_ACCOUNT_SENTENCE}`, NO_ACCOUNT_ADVICE)
    view.error('prowlet: nothing was written', null)
    return code
  }

  if (existing === null && asking) {
    if (wantRepos === undefined) {
      // The suggestions are read as the account init is about to pin, not as whichever `gh` has active.
      app.pinAccount(account)
      view.waiting('Looking for recent review requests', { seconds: true })
      const suggested = await suggestRepos(ports)
      view.clear()
      if (suggested.kind === 'unreadable') say(SUGGEST_UNREADABLE)
      if (suggested.kind === 'found') {
        say('Recent review requests came from:')
        suggested.repos.forEach((s, i) => say(`  ${i + 1}. ${s.repo} (${s.count})`))
      }
      const answer = await question(
        context,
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
          (await question(context, 'Webhook address (blank = none): ')) ?? '',
        )
        if (checked.ok) wantWebhook = checked.url
        else {
          fail(`prowlet: the webhook ${checked.message}`)
          if (tries >= MAX_WEBHOOK_TRIES) return EXIT_USAGE
        }
      }
    }
  }

  const askOwn = async (): Promise<boolean> =>
    asking &&
    (existing === null || !saysOwn(existing)) &&
    yes(await question(context, OWN_QUESTION))

  // The configuration: written new, or changed only as far as the owner agreed. Decided before it is written, so
  // that on a terminal every question comes before the list.
  let webhookInEffect = existing?.notify.webhook ?? ''
  let pinnedTo = existing?.github.account ?? null
  let write: { text: string; said: string; changes?: string[] } | null = null
  let ownYes: boolean
  if (existing === null) {
    ownYes = await askOwn()
    webhookInEffect = wantWebhook ?? ''
    const text = newConfigText({
      repos: wantRepos ?? [],
      webhook: webhookInEffect,
      macos: setup.platform === 'darwin',
      account,
      ownPrivate: ownYes,
    })
    write = { text, said: `Wrote ${app.paths.config}` }
    pinnedTo = account
  } else {
    const changes = describeChanges(existing, {
      repos: wantRepos,
      webhook: wantWebhook,
      account,
    })
    run.settings = 'kept'
    // beside the list nothing is asked with --yes, so the changes are told once they are made
    if (changes.length > 0 && !(view.live && flags.yes)) {
      say(`${app.paths.config} would change:`)
      for (const line of changes) say(`  - ${line}`)
    }
    const apply =
      changes.length > 0 &&
      (flags.yes || (asking && yes(await question(context, 'Apply these changes? [y/N] '))))
    ownYes = await askOwn()
    if (changes.length === 0) {
      if (!ownYes) view.chatter(`Kept ${app.paths.config}; nothing to change.`)
    } else if (!apply) {
      say(
        ownYes
          ? OTHERS_LEFT
          : 'Left it as it was. To apply the changes, run init again with --yes.',
      )
    }
    if (apply || ownYes) {
      const wanted = {
        ...(apply ? { repos: wantRepos, webhook: wantWebhook, account } : {}),
        ownPrivate: ownYes,
      }
      const edited =
        file.kind === 'text' ? applyEdits(file.text, wanted, app.systemTimeZone()) : null
      if (edited === null) {
        view.failed('settings', 'could not be edited safely')
        view.error(
          `prowlet: ${app.paths.config} could not be edited safely; change it by hand`,
          `PRowlet could not change your settings file safely. Edit ${app.paths.config} by hand.`,
        )
        return EXIT_FAILED
      }
      write = { text: edited, said: 'Changed it.', ...(apply ? { changes } : {}) }
      if (apply) {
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
    wantRepos !== undefined && write !== null && (existing === null || write.changes !== undefined)
      ? wantRepos.join(', ')
      : 'as they were',
  )
  view.start('settings')
  if (write !== null) {
    try {
      await setup.files.writeAtomic(app.paths.config, write.text, 0o600, true)
    } catch (error) {
      view.failed('settings', `could not be written (${errorCodeOf(error)})`)
      view.error(
        `prowlet: ${app.paths.config} could not be written (${errorCodeOf(error)})`,
        `PRowlet could not write your settings file at ${app.paths.config}. Check that you can write to that folder, then run \`prowlet init\` again.`,
      )
      return EXIT_FAILED
    }
    run.settings = 'saved'
    if (!view.live || write.changes === undefined) view.chatter(write.said)
    else if (!flags.yes) say(write.said)
    else {
      say(`${app.paths.config} changed:`)
      for (const line of write.changes) say(`  - ${line}`)
    }
  }
  if (ownYes) say(OWN_SAID)
  const configTouched = write !== null

  if (pinnedTo === null) {
    // An older file the owner chose not to change: PRowlet refuses to run until it is pinned.
    view.failed('settings', 'no GitHub account in it')
    view.error(
      `prowlet: ${app.paths.config} still does not say which GitHub account PRowlet acts as, so PRowlet will not run; run \`prowlet init --yes\` to set it to @${account}`,
      `Your settings file does not say which GitHub account PRowlet acts as, so PRowlet will not run. Run \`prowlet init --yes\` to set it to @${account}.`,
    )
    return EXIT_FAILED
  }
  say(`GitHub account: PRowlet acts as @${pinnedTo}, even if you switch accounts in gh.`)
  // the reads of recorded repository ids can take a while: the step stays running, and says what it does
  view.start('settings', {
    why: 'Checking the recorded repository ids with GitHub.',
    maxMs: TOTAL_LIMIT_MS,
  })
  await askingStep(context, view, (beside) =>
    repinStep(beside, {
      yes: flags.yes,
      account: pinnedTo,
      recorded: (repo) => run.recorded.push(repo),
    }),
  )
  view.done('settings', write === null ? 'kept as they were' : 'saved in config.toml')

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

/**
 * A step that may ask on its own. Beside a drawn list its lines follow the list, and the list leaves the screen for a
 * question. A question that gets no answer at a terminal ends init once the step has returned.
 */
async function askingStep(
  context: CommandContext,
  view: Progress,
  step: (context: CommandContext) => Promise<void>,
): Promise<void> {
  const { io, ports } = context
  const real = ports.setup.terminal
  let cancelled: InitCancelled | undefined
  const terminal = {
    interactive: real.interactive,
    async ask(prompt: string): Promise<string | null> {
      if (cancelled !== undefined) return null
      view.pause()
      try {
        return await question(context, prompt)
      } catch (error) {
        if (!(error instanceof InitCancelled)) throw error
        cancelled = error
        return null
      }
    },
  }
  await step({
    ...context,
    io: view.live ? { err: io.err, out: (text) => view.line(text.replace(/\n$/, '')) } : io,
    ports: { ...ports, setup: { ...ports.setup, terminal } },
  })
  if (cancelled !== undefined) throw cancelled
}

function initSteps(platform: string, background: boolean, owl: boolean): StepSpec[] {
  const signIn = { maxMs: CHECK_TIMEOUT_MS }
  return [
    { id: 'tools', name: platform === 'darwin' ? 'git on this Mac' : 'git here' },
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
    const answer = await question(context, 'Run PRowlet in the background now? [Y/n] ')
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

  const stuck = (step: string, reason: string, advice = NOT_STARTED_ADVICE): number => {
    view.failed(step, shortReason(reason))
    view.error(
      `configured ✔, background ✗: ${reason}. Fix it, then run \`prowlet service install\`.`,
      advice,
    )
    view.error(`The service's output goes to ${app.paths.log}`, null)
    return EXIT_BACKGROUND_FAILED
  }
  // in every mode: a question can still follow, and a cancel says what this step changed
  run.before = await serviceStanding(ports)
  view.start('service')
  const since = ports.clock.now()
  const installed = await installService(ports, {
    restart: configTouched,
    onStop: () => view.start('service', { why: OWNER_STOPS, maxMs: BOOTOUT_TIMEOUT_MS }),
  })
  if (!installed.ok) return stuck('service', installed.reason, installed.advice)
  view.chatter(installed.message)
  view.done(
    'service',
    installed.change === 'none' ? 'already set up' : 'installed, starts when you log in',
  )
  view.start('look', {
    why: 'Reading which pull requests ask for you.',
    maxMs: setup.heartbeat.waitMs,
  })
  const liveness = await confirmRunning(ports, since, installed)
  const alive = describeLiveness(liveness, app.paths.log)
  if (!alive.ok) {
    return stuck(
      'look',
      alive.line,
      `PRowlet is installed, but its ${lookThat(liveness)}. Run \`prowlet doctor\` to see why.`,
    )
  }
  run.running = true
  run.confirmed = liveness.kind !== 'foreground'
  // another PRowlet holds the lock: nothing to tick, and the sentence is shown whole
  if (liveness.kind === 'foreground') view.line(alive.line)
  else {
    view.chatter(alive.line)
    view.done('look', alive.line.replace(/^PRowlet (is |was )?/, ''))
  }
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
    const answer = await question(context, 'Add the PRowlet owl to your menu bar? [Y/n] ')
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
    view.failed('owl', shortReason(outcome.reason))
    view.error(
      `The menu bar owl was not added: ${outcome.reason}. Reviews are not affected; \`prowlet menubar install\` tries again.`,
      outcome.advice ??
        'The menu bar owl was not added. Reviews are not affected. Run `prowlet menubar install` to try again.',
    )
    return
  }
  view.done('owl', 'installed')
  view.line(outcome.message)
}
