// The router: reads the command line, finds the command in the table and runs its handler. A
// command without a handler is not built yet: it says so on one stderr line and exits non-zero.
//
//   argv ──► no args / --help / --version ──► help or version text, exit 0
//        └─► first word ──► not in the table ──► "unknown command", exit 2
//                       └─► in the table, bad first argument ──► usage line, exit 2
//                       └─► no handler yet ──► "not built yet", exit 1
//                       └─► handler(context) ──► its exit code

import { COMMANDS } from './commands.js'
import type { Command, Io } from './commands.js'
import { help } from './help.js'
import type { Ports } from './ports.js'

/** Exit codes: done, a command that failed or is not built yet, and a command line not understood. */
export const EXIT = { ok: 0, failed: 1, usage: 2 } as const

export async function main(
  argv: readonly string[],
  io: Io,
  ports: Ports,
  options: { version: string; commands?: readonly Command[] },
): Promise<number> {
  const commands = options.commands ?? COMMANDS
  const [first, ...args] = argv

  if (first === undefined || first === '--help' || first === '-h') {
    io.out(help(commands))
    return EXIT.ok
  }
  if (first === '--version' || first === '-v') {
    io.out(`${options.version}\n`)
    return EXIT.ok
  }

  const command = commands.find((each) => each.name === first)
  if (command === undefined) {
    io.err(`prowlet: unknown command '${first}'; see prowlet --help\n`)
    return EXIT.usage
  }
  if (command.choices !== undefined && !command.choices.includes(args[0] ?? '')) {
    io.err(`prowlet: usage: prowlet ${command.synopsis}\n`)
    return EXIT.usage
  }
  if (command.handler === undefined) {
    io.err(`prowlet: '${command.name}' is not built yet\n`)
    return EXIT.failed
  }
  return command.handler({ args, io, ports })
}
