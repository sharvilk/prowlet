// Writing to the terminal when the other end may be gone: a reader that quit early closes the pipe
// (EPIPE), and a closed terminal window makes the next write fail with EIO. Neither is an error of
// PRowlet's: the text is dropped and the run goes on, so the lock is still released and the exit code is
// still the right one. Any other write failure is a real fault and is rethrown.

type OutputStream = {
  write(text: string): unknown
  on(event: 'error', listener: (error: NodeJS.ErrnoException) => void): unknown
}

const CLOSED = new Set(['EPIPE', 'EIO'])

const isClosed = (error: unknown): boolean =>
  CLOSED.has((error as NodeJS.ErrnoException | undefined)?.code ?? '')

/** Returns a writer for the stream that drops text once the stream's other end is closed. */
export function quietWriter(stream: OutputStream): (text: string) => void {
  stream.on('error', (error) => {
    if (!isClosed(error)) throw error
  })
  return (text) => {
    try {
      stream.write(text)
    } catch (error) {
      if (!isClosed(error)) throw error
    }
  }
}
