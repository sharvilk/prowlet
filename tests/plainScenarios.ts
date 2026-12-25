// Every command that shows progress at a terminal, run on a machine in memory through each way it can end. The
// transcript of one run (each write to standard output and standard error, each question, the exit code) is what a
// script sees, and is compared with the stored file byte for byte.

import { rm } from 'node:fs/promises'

import { main } from '../src/core/cli.js'
import type { Ports, StopSignal } from '../src/core/ports.js'
import type { WatchStore } from '../src/core/watch-ports.js'
import { openWatchStore } from '../src/ports/watch-store.js'
import { record, NUMBER, REPO } from './askRig.js'
import { fakePorts, fakeSetup, fixedClock, scriptedTerminal } from './fakes.js'
import { machine, plistOf, seedFolder } from './resetRig.js'
import { PLIST, ran, rig } from './setup-rig.js'
import type { Options } from './setup-rig.js'

/** What a variant of a run changes: more words on the command line, or the ports it runs on. */
export type Variant = {
  args?: readonly string[]
  env?: Record<string, string>
  ports?: (ports: Ports) => Ports
  /** Hears each write to standard output and standard error too. */
  tap?: (text: string) => void
}

export type Scenario = { name: string; run: (variant: Variant) => Promise<string> }

async function transcript(
  ports: Ports,
  argv: readonly string[],
  variant: Variant,
): Promise<string> {
  const lines: [string, string | number][] = []
  const terminal = ports.setup.terminal
  const asking: Ports = {
    ...ports,
    setup: {
      ...ports.setup,
      env: { ...ports.setup.env, ...variant.env },
      terminal: {
        interactive: terminal.interactive,
        ask(question) {
          lines.push(['ask', question])
          return terminal.ask(question)
        },
      },
    },
  }
  const code = await main(
    [...argv, ...(variant.args ?? [])],
    {
      out: (t) => {
        lines.push(['out', t])
        variant.tap?.(t)
      },
      err: (t) => {
        lines.push(['err', t])
        variant.tap?.(t)
      },
    },
    variant.ports?.(asking) ?? asking,
    { version: '0' },
  )
  lines.push(['exit', code])
  return lines.map((line) => JSON.stringify(line)).join('\n') + '\n'
}

const onMachine =
  (options: Options, argv: readonly string[], before?: (r: Rigged) => Promise<unknown>) =>
  async (variant: Variant): Promise<string> => {
    const r = await rig(options)
    await before?.(r)
    return transcript(r.ports, argv, variant)
  }

type Rigged = Awaited<ReturnType<typeof rig>>

const INIT = ['init', '--yes', '--repos', 'octo/app']
const CONFIG = '/home/test/.prowlet/config.toml'
const KEPT = '[github]\naccount = "octo-cat"\n[repos."octo/app"]\n'
const installed = (r: Rigged): Promise<unknown> => r.prowlet('service', 'install')

async function restartable(): Promise<Options> {
  return { loaded: true, files: { [PLIST]: await plistOf() } }
}

const restart =
  (more: Options) =>
  async (variant: Variant): Promise<string> =>
    onMachine({ ...(await restartable()), ...more }, ['restart'])(variant)

const reset =
  (options: Parameters<typeof machine>[0], argv: readonly string[], seed = true) =>
  async (variant: Variant): Promise<string> => {
    const plist = await plistOf()
    const r = await machine({
      ...options,
      rig: { loaded: true, files: { [PLIST]: plist }, ...options?.rig },
    })
    await rm(r.paths.state, { force: true })
    await rm(r.paths.log, { force: true })
    if (seed) await seedFolder()
    const out = await transcript(r.ports, argv, variant)
    return out.replaceAll(r.paths.folder, '<FOLDER>')
  }

const ask =
  (options: { interactive?: boolean; end?: 'answered' | 'failed' | null; ref?: string }) =>
  async (variant: Variant): Promise<string> => {
    const store: WatchStore = await openWatchStore(':memory:')
    try {
      const T0 = Date.parse('2026-12-02T17:00:00Z')
      store.saveReviewRecord(record())
      store.patchState({
        startedWith: { version: '0', nodePath: '/n', cliPath: '/c', at: T0, pid: 4123 },
      })
      const clock = fixedClock(T0)
      let sleeps = 0
      const base = fakePorts({ clock })
      const ports: Ports = {
        ...base,
        sleeper: {
          sleep(ms) {
            sleeps += 1
            clock.set(clock.now() + ms)
            if (sleeps === 1) store.claimNextTurn()
            const running = store.listPendingTurns()[0]
            if (sleeps === 2 && running !== undefined) store.setTurnStage(running.id, 'reading')
            if (sleeps === 3 && running !== undefined && options.end !== null) {
              const answered = options.end !== 'failed'
              store.finishTurn(
                running.id,
                {
                  state: answered ? 'answered' : 'failed',
                  answer: answered ? 'The loop stops after three tries.' : null,
                  sources: null,
                  cannotTell: false,
                  failure: answered ? null : 'engine_error',
                  model: 'claude-opus-5-5',
                  costUsd: 0.1,
                  inputTokens: 1,
                  outputTokens: 1,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  durationMs: 12_300,
                  redactions: 0,
                },
                T0 + 20_000,
              )
            }
            if (sleeps > 1000) throw new Error('the ask never ended')
            return Promise.resolve()
          },
        },
        signals: { subscribe: (_handler: (s: StopSignal) => void) => () => undefined },
        processes: { run: () => Promise.resolve(ran(1)) },
        setup: fakeSetup({
          version: '0',
          terminal: scriptedTerminal([], options.interactive ?? false),
        }),
        app: {
          ...base.app,
          readConfig: () =>
            Promise.resolve({
              kind: 'text' as const,
              text: '[github]\naccount = "octo-owner"\n[watch]\nallow = "all"\n',
            }),
          openStore: () => Promise.resolve({ ...store, close: () => undefined }),
          lock: {
            ...base.app.lock,
            inspect: () => Promise.resolve({ held: true as const, pid: 4123 }),
          },
        },
      }
      return await transcript(ports, ['ask', options.ref ?? `${REPO}#${NUMBER}`, 'why?'], variant)
    } finally {
      store.close()
    }
  }

export const SCENARIOS: readonly Scenario[] = [
  { name: 'init-running', run: onMachine({ passOnSleep: 2 }, INIT) },
  { name: 'init-no-service', run: onMachine({}, [...INIT, '--no-service']) },
  {
    name: 'init-linux',
    run: onMachine(
      { platform: 'linux', passOnSleep: 1, files: { '/run/systemd/system': '' } },
      INIT,
    ),
  },
  { name: 'init-not-a-terminal', run: onMachine({}, ['init', '--repos', 'octo/app']) },
  {
    name: 'init-questions',
    run: onMachine(
      { interactive: true, answers: ['octo/app', '', 'n', 'y', 'y'], passOnSleep: 1 },
      ['init'],
    ),
  },
  {
    name: 'init-questions-declined',
    run: onMachine({ interactive: true, answers: ['octo/app', '', 'n', 'n'] }, ['init']),
  },
  {
    name: 'init-claude-signed-out',
    run: onMachine({ claude: ran(1, '{"loggedIn":false}\n') }, INIT),
  },
  { name: 'init-github-signed-out', run: onMachine({ gh: ran(1, '', 'not logged in\n') }, INIT) },
  { name: 'init-service-refused', run: onMachine({ load: ran(1, '', 'refused\n') }, INIT) },
  { name: 'init-first-look-never', run: onMachine({}, INIT) },
  {
    name: 'init-config-kept',
    run: onMachine({ files: { [CONFIG]: KEPT }, passOnSleep: 1 }, ['init', '--yes']),
  },
  {
    name: 'init-config-changed',
    run: onMachine({ files: { [CONFIG]: KEPT }, passOnSleep: 1 }, [
      'init',
      '--yes',
      '--repos',
      'octo/other',
    ]),
  },
  { name: 'init-bad-flag', run: onMachine({}, ['init', '--nonsense']) },
  { name: 'restart-done', run: restart({ passOnSleep: 1 }) },
  { name: 'restart-not-installed', run: onMachine({}, ['restart']) },
  { name: 'restart-no-answer', run: restart({}) },
  {
    name: 'restart-first-look-failed',
    run: restart({ failOnSleep: { call: 1, kind: 'network' } }),
  },
  { name: 'doctor-checks', run: onMachine({ passOnSleep: 1 }, ['doctor'], installed) },
  {
    name: 'doctor-signed-out',
    run: onMachine({ claude: ran(1, '{"loggedIn":false}\n') }, ['doctor']),
  },
  { name: 'doctor-json', run: onMachine({}, ['doctor', '--json']) },
  { name: 'menubar-installed', run: onMachine({}, ['menubar', 'install']) },
  { name: 'menubar-linux', run: onMachine({ platform: 'linux' }, ['menubar', 'install']) },
  {
    name: 'menubar-launchd-refuses',
    run: onMachine({ load: ran(1, '', 'refused\n') }, ['menubar', 'install']),
  },
  { name: 'reset-done', run: reset({}, ['reset', '--yes']) },
  { name: 'reset-asked', run: reset({ interactive: true, answers: ['y'] }, ['reset']) },
  { name: 'reset-declined', run: reset({ interactive: true, answers: ['n'] }, ['reset']) },
  { name: 'reset-nothing', run: reset({}, ['reset', '--yes'], false) },
  { name: 'reset-held', run: reset({ lockHeldBy: 4242 }, ['reset', '--yes']) },
  { name: 'reset-move-fails', run: reset({ failRename: 1 }, ['reset', '--yes']) },
  { name: 'ask-answered', run: ask({}) },
  { name: 'ask-failed', run: ask({ end: 'failed' }) },
  { name: 'ask-at-a-terminal', run: ask({ interactive: true }) },
  { name: 'ask-not-reviewed', run: ask({ ref: 'acme/api#999' }) },
]
