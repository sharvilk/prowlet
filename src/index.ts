// The shell around the core: wires the real clock, randomness, process port and terminal to
// `main`. The `prowlet` bin calls `run` and nothing else.

import { readFileSync, realpathSync } from 'node:fs'
import { homedir, hostname, tmpdir, userInfo } from 'node:os'
import { fileURLToPath } from 'node:url'

import { EXIT, main } from './core/cli.js'
import { factsOf, useThisComputer } from './core/localFacts.js'
import { lookAt } from './core/lastLook.js'
import { LOOKUP_COMMAND, LOOKUP_HISTORY_ENV, LOOKUP_TOOLS_ENV } from './core/lookups.js'
import type { Io } from './core/commands.js'
import { nodeApp, StateHomeError, stateFolder } from './ports/app.js'
import { systemClock } from './ports/clock.js'
import { nodeFiles } from './ports/files.js'
import { sha256 } from './ports/fingerprint.js'
import { serveLookups } from './ports/lookupServer.js'
import { nodeProcesses } from './ports/process.js'
import { createNotifier } from './ports/notifier.js'
import { nodeProgramFinder } from './ports/program.js'
import { systemRng } from './ports/random.js'
import { nodeScreen } from './ports/screen.js'
import { processSignals } from './ports/signals.js'
import { systemSleeper } from './ports/sleep.js'
import { nodeTerminal } from './ports/terminal.js'
import { quietWriter } from './ports/terminalOutput.js'
import { nodeBrowser } from './ports/browser.js'
import { nodeLinks } from './ports/links.js'
import { nodeLiveTerminal } from './ports/liveTerminal.js'
import { nodeAppletFiles } from './ports/menubar.js'
import { nodeWindow } from './ports/window.js'
import { nodeWindowClient } from './ports/windowClient.js'

type Manifest = { version: string; homepage?: string }

function manifest(): Manifest {
  const file = new URL('../package.json', import.meta.url)
  return JSON.parse(readFileSync(file, 'utf8')) as Manifest
}

const version = (): string => manifest().version

/** PRowlet's own page as the package states it, which its reviews link to. */
function address(): { prowletAddress?: string } {
  const page = manifest().homepage?.replace(/#readme$/, '')
  return page === undefined ? {} : { prowletAddress: page }
}

/** What `read` gives, or nothing when the system cannot say. */
function known(read: () => string): string {
  try {
    return read()
  } catch {
    return ''
  }
}

/** This computer's facts, which the cleaners take out of everything that leaves it (core/localFacts.ts). */
function readThisComputer(env: Readonly<Record<string, string | undefined>>, home: string): void {
  const state = known(() => stateFolder(env, home))
  useThisComputer(
    factsOf({
      home,
      realHome: known(() => realpathSync(home)),
      user: known(() => userInfo().username),
      hostName: known(hostname),
      temp: known(tmpdir),
      realTemp: known(() => realpathSync(tmpdir())),
      stateFolder: state,
      configFolder: env['CLAUDE_CONFIG_DIR'] ?? '',
    }),
  )
}

/**
 * Runs the command line and returns the exit code. A `PROWLET_HOME` that is set but not absolute
 * stops every command before it touches anything: one stderr line, the usage exit code.
 */
export function run(
  argv: readonly string[],
  shell: { env: Readonly<Record<string, string | undefined>>; home: string; io?: Io } = {
    env: process.env,
    home: homedir(),
  },
): Promise<number> {
  // only a real command reads the machine: a caller that hands in its own streams is a test
  if (shell.io === undefined) readThisComputer(shell.env, shell.home)
  // The tool server a review pass starts (lookups). Not a command a person runs: it is in no help and no table,
  // and it opens neither PRowlet's state nor GitHub.
  if (argv[0] === LOOKUP_COMMAND) {
    const folder = argv[1]
    if (argv.length !== 2 || folder === undefined) return Promise.resolve(EXIT.usage)
    return serveLookups(folder, {
      processes: nodeProcesses,
      env: shell.env,
      input: process.stdin,
      output: process.stdout,
      tools: shell.env[LOOKUP_TOOLS_ENV],
      history: shell.env[LOOKUP_HISTORY_ENV],
    }).then(() => {
      process.stdin.destroy()
      return EXIT.ok
    })
  }
  // A reader that stops early (`prowlet --help | head -1`) or a closed terminal ends the output
  // quietly rather than with a crash.
  const io = shell.io ?? { out: quietWriter(process.stdout), err: quietWriter(process.stderr) }
  let app: ReturnType<typeof nodeApp>
  try {
    app = nodeApp({
      env: shell.env,
      home: shell.home,
      processes: nodeProcesses,
      clock: systemClock,
      selfPid: process.pid,
      warn: (line) => io.err(line),
    })
  } catch (error) {
    if (!(error instanceof StateHomeError)) throw error
    io.err(`prowlet: ${error.message}\n`)
    return Promise.resolve(EXIT.usage)
  }
  const browser = nodeBrowser({ env: shell.env })
  // an error nothing caught is one line with no path of this computer, never a stack trace
  const uncaught = (error: unknown): number => {
    const message = error instanceof Error ? error.message : String(error)
    io.err(`prowlet: ${lookAt(message).text}\n`)
    return EXIT.failed
  }
  return main(
    argv,
    io,
    {
      clock: systemClock,
      sleeper: systemSleeper,
      rng: systemRng,
      deadlines: systemSleeper,
      notifier: (settings) => createNotifier(settings, { processes: nodeProcesses }),
      processes: nodeProcesses,
      fingerprint: sha256,
      screen: nodeScreen(),
      ...(shell.io === undefined ? { live: nodeLiveTerminal() } : {}),
      signals: processSignals,
      app,
      window: nodeWindow({ folder: app.paths.folder, files: nodeFiles }),
      windowClient: nodeWindowClient(),
      browser,
      links: nodeLinks({
        platform: process.platform,
        home: shell.home,
        env: shell.env,
        browser,
        programs: nodeProgramFinder,
      }),
      appletFiles: nodeAppletFiles(),
      setup: {
        platform: process.platform,
        uid: process.getuid?.() ?? -1,
        user: userInfo().username,
        home: shell.home,
        env: shell.env,
        nodePath: process.execPath,
        nodeVersion: process.versions.node,
        cliPath: fileURLToPath(new URL('../bin/prowlet.mjs', import.meta.url)),
        version: version(),
        ...address(),
        files: nodeFiles,
        programs: nodeProgramFinder,
        terminal: nodeTerminal(),
        heartbeat: { waitMs: 90_000, pollMs: 2_000 },
      },
    },
    { version: version() },
  ).catch(uncaught)
}
