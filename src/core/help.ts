// The help text, made from the command table.

import type { Command } from './commands.js'

const TAGLINE = 'prowlet — a careful first review of every pull request that asks for you.'

/** The aligned rows of the help: how a command is typed, then what it does. */
export function helpRows(commands: readonly Command[]): [string, string][] {
  return commands.flatMap((command): [string, string][] => [
    [`  prowlet ${command.synopsis}`, command.summary],
    ...(command.options
      ? [[`    ${command.options.synopsis}`, command.options.summary] as [string, string]]
      : []),
  ])
}

export function help(commands: readonly Command[]): string {
  const rows = helpRows(commands)
  const width = Math.max(...rows.map(([left]) => left.length)) + 2
  return [
    TAGLINE,
    '',
    'Usage:',
    ...rows.map(([left, right]) => `${left.padEnd(width)}${right}`),
    '  prowlet --help | --version',
    '',
  ].join('\n')
}
