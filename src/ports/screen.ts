// The full-screen terminal behind `prowlet tui`: raw mode on a real terminal only, keys in, text out, and a
// resize notice. Raw mode and the listeners are undone by the function `open` returns, and a process that exits
// any other way (an uncaught exception, `process.exit`) still gets the terminal put back by an exit handler, so
// the shell is never left in raw mode with a hidden cursor.

import type { Screen } from '../core/ports.js'
import { LEAVE_SCREEN } from '../core/tui-sequences.js'
import { quietWriter } from './terminalOutput.js'

const FALLBACK = { columns: 80, rows: 24 }

export function nodeScreen(): Screen {
  const write = quietWriter(process.stdout)
  return {
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    size: () => ({
      columns: process.stdout.columns > 0 ? process.stdout.columns : FALLBACK.columns,
      rows: process.stdout.rows > 0 ? process.stdout.rows : FALLBACK.rows,
    }),
    write,
    open({ onInput, onResize }) {
      const { stdin, stdout } = process
      let open = true
      const onData = (chunk: string | Buffer): void => onInput(chunk.toString())
      const putBack = (): void => {
        if (!open) return
        open = false
        stdin.off('data', onData)
        stdout.off('resize', onResize)
        process.off('exit', onExit)
        if (stdin.isTTY) stdin.setRawMode(false)
        stdin.pause()
      }
      const onExit = (): void => {
        putBack()
        write(LEAVE_SCREEN)
      }
      stdin.setEncoding('utf8')
      if (stdin.isTTY) stdin.setRawMode(true)
      stdin.on('data', onData)
      stdin.resume()
      stdout.on('resize', onResize)
      process.on('exit', onExit)
      return putBack
    },
  }
}
