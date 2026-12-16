// A headless Chrome driven over the DevTools protocol with Node's own WebSocket: no browser library. One Chrome child
// process per run, with a throwaway profile folder; `close()` stops it and removes the folder, and the runner calls it
// on failure too.

import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { nodeProcesses } from '../../../src/ports/process.js'

const CHROME_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
]

type Pending = { resolve(value: unknown): void; reject(error: Error): void }

/** How long one protocol call may wait for its answer before the run fails, naming the call. */
export const SEND_LIMIT_MS = 30_000

/** What the page said to its console or threw, with the level the browser gave it. */
export type ConsoleLine = { level: string; text: string }

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

export class Cdp {
  private next = 1
  private pending = new Map<number, Pending>()
  private listeners: ((
    method: string,
    params: Record<string, unknown>,
    session: string,
  ) => void)[] = []
  private constructor(
    private socket: WebSocket,
    private limitMs = SEND_LIMIT_MS,
  ) {
    // Chrome going away must not leave a call waiting: each one is rejected, saying why.
    socket.addEventListener('close', () =>
      this.rejectAll(new Error('Chrome closed the connection')),
    )
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number
        result?: unknown
        error?: { message: string }
        method?: string
        params?: Record<string, unknown>
        sessionId?: string
      }
      if (message.id !== undefined) {
        const waiting = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (waiting === undefined) return
        if (message.error !== undefined) waiting.reject(new Error(message.error.message))
        else waiting.resolve(message.result)
      } else if (message.method !== undefined) {
        for (const listener of this.listeners)
          listener(message.method, message.params ?? {}, message.sessionId ?? '')
      }
    })
  }

  private rejectAll(error: Error): void {
    const waiting = [...this.pending.values()]
    this.pending.clear()
    for (const call of waiting) call.reject(error)
  }

  static async connect(url: string, limitMs = SEND_LIMIT_MS): Promise<Cdp> {
    const socket = new WebSocket(url)
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true })
      socket.addEventListener('error', () => reject(new Error('could not reach Chrome')), {
        once: true,
      })
    })
    return new Cdp(socket, limitMs)
  }

  send(method: string, params: Record<string, unknown> = {}, session = ''): Promise<unknown> {
    const id = this.next++
    return new Promise((resolve, reject) => {
      if (this.socket.readyState !== WebSocket.OPEN) {
        reject(new Error(`${method}: Chrome is not connected`))
        return
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} got no answer from Chrome in ${this.limitMs} ms`))
      }, this.limitMs)
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      this.socket.send(
        JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }),
      )
    })
  }

  on(listener: (method: string, params: Record<string, unknown>, session: string) => void): void {
    this.listeners.push(listener)
  }

  close(): void {
    this.socket.close()
  }
}

export type Chrome = {
  cdp: Cdp
  /** Stops Chrome and removes its profile folder. */
  close(): Promise<void>
}

export function chromePath(): string | null {
  return CHROME_PATHS.find((path) => existsSync(path)) ?? null
}

/** Starts headless Chrome and connects to its browser endpoint. */
export async function startChrome(): Promise<Chrome> {
  const path = chromePath()
  if (path === null) throw new Error('Chrome was not found; the flows need a local Chrome')
  const profile = await mkdtemp(join(tmpdir(), 'prowlet-flows-chrome-'))
  await writeFile(join(profile, 'First Run'), '')
  // Started through the process port, in its own process group; aborting ends Chrome and every helper it started.
  const stopper = new AbortController()
  const running = nodeProcesses.run(
    path,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--mute-audio',
      '--use-mock-keychain',
      '--password-store=basic',
      '--force-device-scale-factor=1',
      'about:blank',
    ],
    {
      cwd: profile,
      env: { HOME: process.env['HOME'], TMPDIR: process.env['TMPDIR'], PATH: process.env['PATH'] },
      timeoutMs: 30 * 60_000,
      group: true,
      signal: stopper.signal,
    },
  )
  const stop = async (): Promise<void> => {
    stopper.abort()
    await Promise.race([running.catch(() => undefined), sleep(15_000)])
    await rm(profile, { recursive: true, force: true })
  }
  try {
    let endpoint = ''
    for (let waited = 0; waited < 15000 && endpoint === ''; waited += 100) {
      try {
        const text = await readFile(join(profile, 'DevToolsActivePort'), 'utf8')
        const [port, socketPath] = text.split('\n')
        if (port && socketPath) endpoint = `ws://127.0.0.1:${port}${socketPath}`
      } catch {
        await sleep(100)
      }
    }
    if (endpoint === '') throw new Error('Chrome did not open its debugging port')
    const cdp = await Cdp.connect(endpoint)
    return {
      cdp,
      close: async () => {
        cdp.close()
        await stop()
      },
    }
  } catch (error) {
    await stop()
    throw error
  }
}
