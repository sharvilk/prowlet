// The process `claude` starts for one pass: it reads JSON-RPC lines on standard input, answers on standard
// output (and writes nothing else there), and runs git in the run folder's private repository. It ends when its
// input closes or the process that started it is gone.
//
//   <run folder>/facts.json ─► the commit, where its objects are, the comments and checks
//   <run folder>/scratch/.git, <run folder>/index ─► the private repository of the checkout: no configuration,
//   hook or attribute of the reviewed repository or of its clone is in it

import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

import { gitEnv } from '../core/checkout.js'
import { isRegular, parseTree } from '../core/gitText.js'
import { LOOKUP_GIT_ARGS, answerLine } from '../core/lookupServer.js'
import type { LookupGit, LookupSource } from '../core/lookupServer.js'
import type { LookupFacts } from '../core/lookupFacts.js'
import { LOOKUP_TOOLS } from '../core/lookups.js'
import type { ProcessPort } from '../core/ports.js'

export const FACTS_FILE = 'facts.json'
/** The longest one git command of a lookup may take. */
export const LOOKUP_GIT_MS = 15_000
const GIT_OUTPUT_CAP = 4 * 1024 * 1024
const TREE_LIST_CAP = 64 * 1024 * 1024
/** A request line past this is thrown away: no call a tool takes is near it. */
const MAX_LINE = 256 * 1024
const PARENT_POLL_MS = 1000

/** What the file holds: the facts and where the clone's objects are. */
export type StoredFacts = LookupFacts & { objectsDir: string }

type ServerDeps = {
  processes: ProcessPort
  env: Readonly<Record<string, string | undefined>>
  input: NodeJS.ReadableStream
  output: NodeJS.WritableStream
  /** The tools this pass was given, comma separated; absent means none. */
  tools: string | undefined
  /** The process that started this one, as it is now. */
  parent?: () => number
  gitTimeoutMs?: number
}

async function readFacts(runDir: string): Promise<StoredFacts | null> {
  try {
    const value = JSON.parse(await readFile(join(runDir, FACTS_FILE), 'utf8')) as StoredFacts
    const usable =
      /^[0-9a-f]{40}$/.test(value.commit) &&
      typeof value.objectsDir === 'string' &&
      isAbsolute(value.objectsDir)
    return usable ? value : null
  } catch {
    return null
  }
}

async function sourceFor(runDir: string, deps: ServerDeps): Promise<LookupSource> {
  const facts = await readFacts(runDir)
  const scratch = join(runDir, 'scratch')
  const env =
    facts === null
      ? null
      : {
          ...gitEnv(deps.env, {
            indexFile: join(runDir, 'index'),
            home: runDir,
            gitDir: join(scratch, '.git'),
            objectsDir: facts.objectsDir,
          }),
          GIT_NO_LAZY_FETCH: '1',
        }
  const run = async (args: readonly string[], cap: number): Promise<string | null> => {
    if (env === null) return null
    try {
      const ran = await deps.processes.run('git', [...LOOKUP_GIT_ARGS, ...args], {
        cwd: scratch,
        env,
        timeoutMs: deps.gitTimeoutMs ?? LOOKUP_GIT_MS,
        outputCap: cap,
        endAtCap: true,
        // Not a group of its own: git stays in the group of the pass, so it ends when the pass is ended.
        graceMs: 1000,
      })
      return ran.timedOut || ran.truncated || ran.aborted || ran.exit.code !== 0 ? null : ran.stdout
    } catch {
      return null
    }
  }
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
  const given = (deps.tools ?? '').split(',')
  return {
    facts,
    git,
    files: () => (files ??= listFiles()),
    tools: LOOKUP_TOOLS.filter((tool) => given.includes(tool)),
  }
}

/** Serves one run folder until the input ends or the parent is gone. Resolves; never rejects for bad input. */
export async function serveLookups(runDir: string, deps: ServerDeps): Promise<void> {
  const source = await sourceFor(runDir, deps)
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
        const answer = await answerLine(source, line)
        if (answer !== null) deps.output.write(`${answer}\n`)
      })
    }
    const watch = setInterval(() => {
      if (parent() !== startedBy) end()
    }, PARENT_POLL_MS)
    let ended = false
    const end = (): void => {
      if (ended) return
      ended = true
      clearInterval(watch)
      deps.input.removeAllListeners('data')
      deps.input.pause()
      void queue.finally(() => resolve())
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
  })
}
