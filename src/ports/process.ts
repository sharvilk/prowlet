// The one place PRowlet starts another program. It takes a file and an argument vector and passes
// them straight to the operating system (`shell: false`), so an argument such as `; rm -rf ~` is
// just a string the program receives. A program that outlives its time is asked to end with
// SIGTERM so it can clean up; one that ignores that for the grace period is killed with SIGKILL.
// With `group: true` the program leads its own process group and every signal goes to the whole
// group, so its grandchildren end with it. A run resolves when the program exits, not when its
// pipes close: a grandchild that keeps a pipe open cannot hold the result back.

import { execFileSync, spawn } from 'node:child_process'
import type { Readable } from 'node:stream'

import type { ProcessPort, Ran, StartOptions } from '../core/ports.js'

/** The most of each output stream kept when the caller names no cap of its own; the rest is dropped. */
export const OUTPUT_CAP = 1024 * 1024

/** How long to wait, after asking a program to end, before killing it. */
export const END_GRACE_MS = 10_000

/** After the program exits, how long its pipes may stay open before the output is taken as it is. */
export const DRAIN_MS = 500

/** The longest the look at this process's own state may take. */
const STATE_LOOK_MS = 1_000

/**
 * Whether this process is in its terminal's foreground group: `ps` marks such a process's state with `+`. Node has no
 * call for it, and the answer is needed before the next frame, so this one waits for the program. Where there is no `ps`
 * the answer is yes; one that takes too long says nothing, and then it is no, since drawing over the shell is worse
 * than drawing late.
 */
export function inForeground(ps = '/bin/ps', limitMs = STATE_LOOK_MS): boolean {
  try {
    const state = execFileSync(ps, ['-o', 'stat=', '-p', String(process.pid)], {
      encoding: 'utf8',
      env: {},
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: limitMs,
      killSignal: 'SIGKILL',
    })
    return state.includes('+')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ETIMEDOUT'
  }
}

/** Drops a trailing, cut-off UTF-8 sequence so the text never ends in a broken character. */
function wholeCharacters(bytes: Buffer): Buffer {
  for (let back = 1; back <= Math.min(4, bytes.length); back++) {
    const byte = bytes[bytes.length - back]
    if (byte === undefined || (byte & 0xc0) === 0x80) continue // a continuation byte: keep looking
    const needed = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1
    return needed > back ? bytes.subarray(0, bytes.length - back) : bytes
  }
  return bytes
}

function collect(
  cap: number,
  onDrop?: () => void,
): {
  add(chunk: Buffer): void
  text(): string
  truncated(): boolean
} {
  const chunks: Buffer[] = []
  let size = 0
  let dropped = false
  let undecodable = false
  return {
    add(chunk) {
      const kept = chunk.subarray(0, Math.max(0, cap - size))
      if (kept.length < chunk.length) {
        if (!dropped) onDrop?.()
        dropped = true
      }
      if (kept.length === 0) return
      chunks.push(kept)
      size += kept.length
    },
    text() {
      // A string longer than the engine allows throws here; the stream then counts as cut and has no text,
      // so a huge output ends a run as an ordinary cut stream and never as an uncaught exception.
      try {
        const all = Buffer.concat(chunks)
        return (dropped ? wholeCharacters(all) : all).toString('utf8')
      } catch {
        undecodable = true
        return ''
      }
    },
    truncated: () => dropped || undecodable,
  }
}

function definedOnly(env: StartOptions['env']): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) out[key] = value
  }
  return out
}

export const nodeProcesses: ProcessPort = {
  run(file, args, options: StartOptions) {
    return new Promise<Ran>((resolve, reject) => {
      const grouped = options.group === true
      const child = spawn(file, [...args], {
        cwd: options.cwd,
        env: definedOnly(options.env),
        shell: false,
        detached: grouped,
        stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      })
      if (child.pid !== undefined) options.onStart?.({ pid: child.pid })
      const out = child.stdout as Readable // piped above
      const err = child.stderr as Readable
      const atCap = (): void => {
        if (options.endAtCap === true) end()
      }
      const cap = options.outputCap ?? OUTPUT_CAP
      const stdout = collect(options.stdoutCap ?? cap, atCap)
      const stderr = collect(cap, atCap)
      let timedOut = false
      let aborted = false
      let killed = false
      let settled = false
      let exited = false
      let grace: NodeJS.Timeout | undefined
      let drain: NodeJS.Timeout | undefined

      const signalProgram = (signal: NodeJS.Signals): void => {
        try {
          if (grouped && child.pid !== undefined) process.kill(-child.pid, signal)
          else child.kill(signal)
        } catch {
          // already gone
        }
      }
      const cleanup = (): void => {
        clearTimeout(timer)
        clearTimeout(grace)
        clearTimeout(drain)
        options.signal?.removeEventListener('abort', onAbort)
      }
      const finish = (exit: Ran['exit']): void => {
        if (settled) return
        settled = true
        cleanup()
        child.removeAllListeners('close')
        child.removeAllListeners('exit')
        out.removeAllListeners('data')
        err.removeAllListeners('data')
        out.destroy()
        err.destroy()
        const stdoutText = stdout.text()
        const stderrText = stderr.text()
        resolve({
          exit,
          stdout: stdoutText,
          stderr: stderrText,
          timedOut,
          aborted,
          killed,
          truncated: stdout.truncated() || stderr.truncated(),
          stdoutTruncated: stdout.truncated(),
        })
      }
      const asExit = (code: number | null, signal: NodeJS.Signals | null): Ran['exit'] =>
        signal === null ? { code: code ?? 0, signal: null } : { code: null, signal }

      out.on('data', stdout.add)
      err.on('data', stderr.add)
      child.once('error', (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      })
      child.once('close', (code, signal) => finish(asExit(code, signal)))
      child.once('exit', (code, signal) => {
        exited = true
        clearTimeout(grace)
        // Anything the program left running in its group goes now; its pipes get a moment to drain.
        if (grouped) signalProgram('SIGKILL')
        drain = setTimeout(() => finish(asExit(code, signal)), DRAIN_MS)
      })
      if (options.stdin !== undefined && child.stdin !== null) {
        child.stdin.on('error', () => undefined) // the program may exit without reading its input
        child.stdin.end(options.stdin)
      }

      const end = (): void => {
        if (exited || settled) return
        signalProgram('SIGTERM')
        clearTimeout(grace)
        grace = setTimeout(() => {
          if (exited) return
          killed = true
          signalProgram('SIGKILL')
          finish({ code: null, signal: 'SIGKILL' })
        }, options.graceMs ?? END_GRACE_MS)
      }
      const timer = setTimeout(() => {
        timedOut = true
        end()
      }, options.timeoutMs)
      function onAbort(): void {
        aborted = true
        end()
      }
      if (options.signal?.aborted) onAbort()
      else options.signal?.addEventListener('abort', onAbort, { once: true })
    })
  },
}

/**
 * Starts a program that is meant to outlive this command (a browser) without waiting for it: its own session, no
 * input or output, never a shell. Resolves true once it has started, false when it could not be.
 */
export function launchDetached(
  file: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(file, [...args], {
        env: definedOnly(env),
        shell: false,
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      })
      child.once('error', () => resolve(false))
      child.once('spawn', () => {
        child.unref()
        resolve(true)
      })
    } catch {
      resolve(false)
    }
  })
}
