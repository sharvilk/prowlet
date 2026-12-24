// A command run at a terminal in memory: what it writes to both streams lands on one screen, and every wait draws a
// frame there, which is kept.

import { main } from '../src/core/cli.js'
import type { Ports } from '../src/core/ports.js'
import { fakeLive } from './liveScreen.js'
import type { FakeLive } from './liveScreen.js'

export type LiveRun = {
  code: number
  screen: string
  /** The screen at each wait, oldest first. */
  frames: string[]
  terminal: FakeLive
}

export async function liveRun(
  ports: Ports,
  argv: readonly string[],
  terminal: FakeLive = fakeLive(100),
): Promise<LiveRun> {
  const frames: string[] = []
  const { sleep } = ports.sleeper
  const watched: Ports = {
    ...ports,
    live: terminal,
    sleeper: {
      sleep(ms, signal) {
        const slept = sleep(ms, signal)
        terminal.tick()
        frames.push(terminal.text())
        return slept
      },
    },
  }
  const io = { out: terminal.write, err: terminal.write }
  const code = await main(argv, io, watched, { version: '0' })
  return { code, screen: terminal.text(), frames, terminal }
}
