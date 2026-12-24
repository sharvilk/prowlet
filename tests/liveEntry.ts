// A command run as its own process on a real terminal: the drawing, the timer and the signal handling are the real
// ones, and everything behind them (files, gh, claude, launchctl, the database) is the machine in memory. The word
// after the file says which run: `<command>-<ok|fail|hang>`. A test drives it through a pseudo-terminal.

import { main } from '../src/core/cli.js'
import type { Ports } from '../src/core/ports.js'
import { systemClock } from '../src/ports/clock.js'
import { nodeLiveTerminal } from '../src/ports/liveTerminal.js'
import { processSignals } from '../src/ports/signals.js'
import { systemSleeper } from '../src/ports/sleep.js'
import { nodeTerminal } from '../src/ports/terminal.js'
import { PLIST, ran, rig } from './setup-rig.js'

/** How long each stand-in program takes, by its name. */
const TAKES: Record<string, number> = { gh: 400, claude: 900, osacompile: 2500 }
/** When the stand-in service records its first check, after it is loaded. */
const FIRST_CHECK_MS = 5_000

/** The startup file an earlier install left, for the runs that need a service already there. */
async function installedService(): Promise<string> {
  const first = await rig()
  await first.prowlet('service', 'install')
  return first.files.files.get(PLIST)?.text ?? ''
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function run(command: string, end: string): Promise<number> {
  const failing = end === 'fail'
  const restart = command === 'restart'
  // `init-ask` asks its questions, on the real terminal
  const asks = end === 'ask'
  const r = await rig({
    ...(restart ? { loaded: true, files: { [PLIST]: await installedService() } } : {}),
    ...(command === 'doctor' && end === 'ok' ? { passOnSleep: 1 } : {}),
    ...(failing && command !== 'restart' && command !== 'menubar'
      ? { claude: ran(1, '{"loggedIn":false}\n') }
      : {}),
    ...(failing && command === 'menubar' ? { load: ran(1, '', 'refused\n') } : {}),
    heartbeat: { waitMs: failing && restart ? 6_000 : 90_000, pollMs: 200 },
  })
  // doctor goes well on a machine that was set up and has just checked
  if (command === 'doctor' && end === 'ok') {
    await r.prowlet('init', '--yes', '--repos', 'octo/app')
    r.store.patchState({ lastPassAt: Date.now() })
  }
  let looked: number | null = null
  const ports: Ports = {
    ...r.ports,
    clock: systemClock,
    live: nodeLiveTerminal(),
    signals: processSignals,
    setup: asks ? { ...r.ports.setup, terminal: nodeTerminal() } : r.ports.setup,
    sleeper: {
      async sleep(ms, signal) {
        looked ??= Date.now()
        await systemSleeper.sleep(ms, signal)
        if (!(failing && restart) && Date.now() - looked >= FIRST_CHECK_MS) {
          r.store.patchState({ lastPassAt: Date.now() })
        }
      },
    },
    processes: {
      async run(file, args, options) {
        const name = file.split('/').pop() as string
        // a sign-in check that never answers: the run is there to be stopped
        if (end === 'hang' && name === 'gh') await wait(600_000)
        await wait(TAKES[name] ?? 100)
        return r.ports.processes.run(file, args, options)
      },
    },
  }
  const argv = asks
    ? ['init']
    : command === 'init'
      ? ['init', '--yes', '--repos', 'octo/app']
      : command === 'menubar'
        ? ['menubar', 'install']
        : [command]
  const io = {
    out: (text: string) => void process.stdout.write(text),
    err: (text: string) => void process.stderr.write(text),
  }
  return main(argv, io, ports, { version: '0' })
}

const [command = '', end = 'ok'] = (process.argv[2] ?? '').split('-')
process.exitCode = await run(command, end)
