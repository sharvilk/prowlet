// The real terminal's guard and timer in a process of their own, so that the process can be ended. The word after the
// file says how: a signal's name (sent to itself), `exit`, `throw`, `idle` (a timer and nothing else to do) or
// `listens` (a command that handles the signal itself). `restored` is written when the guard gives the terminal back.

import { nodeLiveTerminal } from '../src/ports/liveTerminal.js'

const how = process.argv[2] ?? ''
const terminal = nodeLiveTerminal()
const say = (text: string): void => void process.stdout.write(`${text}\n`)

if (how === 'front') {
  say(`front:${terminal.foreground()}`)
} else if (how === 'idle') {
  terminal.every(10, () => undefined)
  say('idle')
} else {
  if (how === 'listens') {
    process.on('SIGINT', () => {
      say('the command heard it')
      setTimeout(() => process.exit(0), 50)
    })
  }
  terminal.guard(() => say('restored'))
  if (how === 'exit') process.exit(3)
  else if (how === 'throw') throw new Error('boom')
  else {
    process.kill(process.pid, how === 'listens' ? 'SIGINT' : (how as NodeJS.Signals))
    setTimeout(() => undefined, how === 'listens' ? 1_000 : 5_000)
  }
}
