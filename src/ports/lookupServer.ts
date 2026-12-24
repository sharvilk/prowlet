// The process `claude` starts for one pass: it reads JSON-RPC lines on standard input, answers on standard
// output (and writes nothing else there), and runs git in the run folder's private repository. It ends when its
// input closes, on SIGINT or SIGTERM, or when the process that started it is gone: the git that is running is
// ended and the tool calls still waiting are dropped.
//
//   <run folder>/facts.json ─► the commit, where its objects are, the comments and checks
//   <run folder>/scratch/.git, <run folder>/index ─► the private repository of the checkout (workspace.ts, lookupGit)

import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

import { isRegular, parseTree } from '../core/gitText.js'
import { answerLine, isToolCall } from '../core/lookupServer.js'
import type { LookupGit, LookupSource } from '../core/lookupServer.js'
import { FACTS_FILE } from '../core/lookupFacts.js'
import type { StoredFacts } from '../core/lookupFacts.js'
import { LOOKUP_TOOLS } from '../core/lookups.js'
import type { ProcessPort } from '../core/ports.js'
import { lookupGit } from './workspace.js'

/** The longest one git command of a lookup may take. */
export const LOOKUP_GIT_MS = 15_000
const GIT_OUTPUT_CAP = 4 * 1024 * 1024
const TREE_LIST_CAP = 64 * 1024 * 1024
/** A request line past this is thrown away: no call a tool takes is near it. */
const MAX_LINE = 256 * 1024
const PARENT_POLL_MS = 1000

type ServerDeps = {
  processes: ProcessPort
  env: Readonly<Record<string, string | undefined>>
  input: NodeJS.ReadableStream
  output: NodeJS.WritableStream
  /** The tools this pass was given, comma separated; absent means none. */
  tools: string | undefined
  /** The form of history this pass was given; anything but `marked` is the bare one. */
  history: string | undefined
  /** Where SIGINT and SIGTERM arrive; this process unless a test says otherwise. */
  signals?: Pick<NodeJS.EventEmitter, 'on' | 'off'>
  /** The process that started this one, as it is now. */
  parent?: () => number
  gitTimeoutMs?: number
}

async function readFacts(runDir: string): Promise<StoredFacts | null> {
  try {
    const value = JSON.parse(await readFile(join(runDir, FACTS_FILE), 'utf8')) as StoredFacts
    const usable =
      /^[0-9a-f]{40}$/.test(value.commit) &&
      /^[0-9a-f]{40}$/.test(value.base) &&
      typeof value.objectsDir === 'string' &&
      isAbsolute(value.objectsDir)
    return usable ? value : null
  } catch {
    return null
  }
}

async function sourceFor(
  runDir: string,
  deps: ServerDeps,
  stop: AbortSignal,
): Promise<LookupSource> {
  const facts = await readFacts(runDir)
  const run =
    facts === null
      ? () => Promise.resolve(null)
      : lookupGit(
          deps.processes,
          deps.env,
          runDir,
          facts.objectsDir,
          deps.gitTimeoutMs ?? LOOKUP_GIT_MS,
          stop,
        )
  const git: LookupGit = (args) => run(args, GIT_OUTPUT_CAP)
  let files: Promise<ReadonlySet<string> | null> | undefined
  const listFiles = async (): Promise<ReadonlySet<string> | null> => {
    if (facts === null) return null
    const listed = await run(['ls-tree', '-r', '-z', facts.commit], TREE_LIST_CAP)
    if (listed === null) return null
    return new Set(
      parseTree(listed)
        .filter(isRegular)
        .map((entry) => entry.name),
    )
  }
  let own: Promise<ReadonlySet<string> | null> | undefined
  const listOwn = async (): Promise<ReadonlySet<string> | null> => {
    if (facts === null) return null
    // What the commit under review reaches and the base does not: the same commits as since their merge base.
    const listed = await run(['rev-list', facts.commit, `^${facts.base}`, '--'], GIT_OUTPUT_CAP)
    return listed === null ? null : new Set(listed.split('\n').filter((id) => id !== ''))
  }
  const given = (deps.tools ?? '').split(',')
  return {
    facts,
    git,
    files: () => (files ??= listFiles()),
    own: () => (own ??= listOwn()),
    history: deps.history === 'marked' ? 'marked' : 'bare',
    tools: LOOKUP_TOOLS.filter((tool) => given.includes(tool)),
  }
}

/** Serves one run folder until the input ends or the parent is gone. Resolves; never rejects for bad input. */
export async function serveLookups(runDir: string, deps: ServerDeps): Promise<void> {
  // Listened for from the start, so that a signal never leaves a git running.
  const stop = new AbortController()
  const signals = deps.signals ?? process
  let end = (): void => stop.abort()
  const signalled = (): void => end()
  signals.on('SIGINT', signalled)
  signals.on('SIGTERM', signalled)
  const source = await sourceFor(runDir, deps, stop.signal)
  const parent = deps.parent ?? (() => process.ppid)
  const startedBy = parent()
  deps.output.on('error', () => undefined)

  await new Promise<void>((resolve) => {
    let queue = Promise.resolve()
    let buffered = ''
    let skipping = false
    // One at a time, in the order asked, so no more than one git runs.
    const take = (line: string): void => {
      queue = queue.then(async () => {
        // After the end a waiting tool call is dropped; the handshake's own requests are still answered.
        if (ended && isToolCall(line)) return
        const answer = await answerLine(source, line)
        if (answer !== null) deps.output.write(`${answer}\n`)
      })
    }
    const watch = setInterval(() => {
      if (parent() !== startedBy) end()
    }, PARENT_POLL_MS)
    let ended = false
    end = (): void => {
      if (ended) return
      ended = true
      stop.abort()
      clearInterval(watch)
      deps.input.removeAllListeners('data')
      deps.input.pause()
      void queue.finally(() => {
        signals.off('SIGINT', signalled)
        signals.off('SIGTERM', signalled)
        resolve()
      })
    }
    deps.input.setEncoding('utf8')
    deps.input.on('data', (chunk: string) => {
      const parts = (buffered + chunk).split('\n')
      buffered = parts.pop() ?? ''
      for (const line of parts) {
        if (skipping) skipping = false
        else if (line.length <= MAX_LINE) take(line)
      }
      if (buffered.length > MAX_LINE) {
        buffered = ''
        skipping = true
      }
    })
    deps.input.on('end', end)
    deps.input.on('close', end)
    deps.input.on('error', end)
    // a signal that came while the facts were being read
    if (stop.signal.aborted) end()
  })
}
