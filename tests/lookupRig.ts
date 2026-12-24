// A real repository, checked out by the real workspace, and the real lookup tool server started on its run
// folder as its own process, spoken to over its pipes.

import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { LookupFacts } from '../src/core/lookupFacts.js'
import { LOOKUP_COMMAND, LOOKUP_TOOLS, LOOKUP_TOOLS_ENV } from '../src/core/lookups.js'
import { nodeProcesses } from '../src/ports/process.js'
import { nodeWorkspace } from '../src/ports/workspace.js'

export const ENTRY = fileURLToPath(new URL('./lookupEntry.js', import.meta.url))

export const factsFor = (commit: string, over: Partial<LookupFacts> = {}): LookupFacts => ({
  commit,
  // no commit of the pull request's own unless a test names the base
  base: commit,
  comments: { ok: true, complete: true, entries: [] },
  checks: { ok: true, complete: true, entries: [] },
  ...over,
})

/** Checks `commit` out of the repository and writes its facts; returns the checkout and the run folder. */
export async function prepare(
  temp: string,
  repoDir: string,
  facts: LookupFacts,
): Promise<{ root: string; runDir: string }> {
  const env = { PATH: process.env.PATH }
  const workspace = nodeWorkspace(nodeProcesses, env, temp)
  const made = await workspace.checkout(repoDir, facts.commit)
  if (!made.ok) throw new Error(made.failure.detail)
  const runDir = await workspace.shareWithLookups!(made.value.root, repoDir, facts)
  if (runDir !== dirname(made.value.root)) throw new Error('not the run folder')
  return { root: made.value.root, runDir }
}

type Answer = {
  id: unknown
  result?: {
    protocolVersion?: string
    tools?: { name: string }[]
    content?: { text: string }[]
    isError?: boolean
  }
  error?: { code: number }
}

// Stands where `claude` stands: it starts the server, writes it every line and closes its input only after
// the answer to the last one, so that no call is still waiting when the input closes.
const CALLER = `
const { spawn } = require('node:child_process')
const server = spawn(process.execPath, process.argv.slice(1), { stdio: ['pipe', 'pipe', 'inherit'] })
let input = ''
let said = ''
server.stdin.on('error', () => undefined)
process.stdin.on('data', (d) => (input += d)).on('end', () => server.stdin.write(input))
server.stdout.setEncoding('utf8').on('data', (d) => {
  said += d
  process.stdout.write(d)
  if (said.includes('"id":"last-line"')) server.stdin.end()
})
server.on('close', (code) => (process.exitCode = code ?? 1))
`
const LAST = 'last-line'

/** One server process, given every line at once; it answers them in order. */
export async function talk(
  runDir: string,
  lines: readonly string[],
  env: Record<string, string> = {},
  tools: string = LOOKUP_TOOLS.join(','),
): Promise<Answer[]> {
  const ran = await nodeProcesses.run(
    process.execPath,
    ['-e', CALLER, ENTRY, LOOKUP_COMMAND, runDir],
    {
      cwd: runDir,
      env: { PATH: process.env.PATH ?? '', HOME: runDir, [LOOKUP_TOOLS_ENV]: tools, ...env },
      stdin: [...lines, request('ping', undefined, LAST)].map((line) => `${line}\n`).join(''),
      timeoutMs: 60_000,
      group: true,
    },
  )
  if (ran.exit.code !== 0 || ran.timedOut || ran.stderr !== '') {
    throw new Error(`the server did not end cleanly: ${ran.stderr}`)
  }
  return ran.stdout
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Answer)
    .filter((answer) => answer.id !== LAST)
}

export const request = (method: string, params?: unknown, id: number | string = 1): string =>
  JSON.stringify({ jsonrpc: '2.0', id, method, params })

export type Said = { text: string; error: boolean }

/** The answers to several tool calls made of one server. */
export async function callAll(
  runDir: string,
  calls: readonly (readonly [string, unknown?])[],
  env?: Record<string, string>,
  tools?: string,
): Promise<Said[]> {
  const answers = await talk(
    runDir,
    calls.map(([name, args], id) => request('tools/call', { name, arguments: args }, id)),
    env,
    tools,
  )
  if (answers.length !== calls.length) throw new Error('not one answer for each call')
  return answers.map((answer) => ({
    text: answer.result?.content?.[0]?.text ?? '',
    error: answer.result?.isError === true,
  }))
}
