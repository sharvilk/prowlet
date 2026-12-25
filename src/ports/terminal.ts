// Asking the person at the terminal one question at a time. `interactive` is true only when both
// standard input and standard output are a terminal, so a pipe or a cron job never waits for an
// answer. A closed input (Ctrl-D) answers `null`, and so does Ctrl-C,
// which `interrupted` tells apart.

import { createInterface } from 'node:readline'

import type { Terminal } from '../core/ports.js'

export function nodeTerminal(): Terminal {
  let interrupted = false
  return {
    interrupted: () => interrupted,
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    ask(question) {
      return new Promise((resolve) => {
        const rl = createInterface({ input: process.stdin, output: process.stdout })
        let answered = false
        interrupted = false
        rl.once('SIGINT', () => {
          interrupted = true
          rl.close()
        })
        rl.once('close', () => {
          if (!answered) resolve(null)
        })
        rl.question(question, (answer) => {
          answered = true
          rl.close()
          resolve(answer)
        })
      })
    },
  }
}
