// A big review against a real store of kept passes, for the tests of keeping finished parts.

import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runPanel } from '../src/core/panel.js'
import type { PanelOptions, PanelReviewResult } from '../src/core/panel.js'
import type { KeptPassSettings } from '../src/core/keptPasses.js'
import type { WatchStore } from '../src/core/watch-ports.js'
import { openWatchStore } from '../src/ports/watch-store.js'
import { BIG_OPTIONS, WIDE, bigPanel, diffOfFiles, passOf, request } from './bigRig.js'
import type { Answer, Call, Sized } from './bigRig.js'

export const REPO = 'octo/app'
export const NUMBER = 7
export const DAY = 86_400_000
export const OTHER = 'lib/other.ts'
export const sha = (n: number): string => String(n).repeat(40)

/** A plan that names one group for each folder, as a diagnosis that answers does. */
export const planFor = (files: readonly Sized[]): string =>
  JSON.stringify({
    shape: 'parts',
    groups: files.map(([path]) => ({ name: path.split('/')[0], files: [path] })),
  })

/** Three folders of code, each too large to share a part. */
export const THREE: Sized[] = [
  ['a/f.ts', 1600, WIDE],
  ['b/f.ts', 1600, WIDE],
  ['c/f.ts', 1600, WIDE],
]

export type Kept = {
  store: WatchStore
  settings: (over?: Partial<KeptPassSettings>) => KeptPassSettings
  clock: { now: number }
  reopen(): Promise<void>
  close(): Promise<void>
}

export async function keptStore(): Promise<Kept> {
  const folder = await mkdtemp(join(tmpdir(), 'prowlet-kept-'))
  const path = join(folder, 'state.db')
  const kept: Kept = {
    store: await openWatchStore(path),
    clock: { now: 1_000_000_000 },
    settings: (over) => ({
      version: '1.0.0',
      base: 'main',
      now: () => kept.clock.now,
      find: (hash) => kept.store.findKeptPass(REPO, NUMBER, hash, kept.clock.now),
      save: (row) => kept.store.saveKeptPass(REPO, NUMBER, row),
      ...over,
    }),
    async reopen() {
      kept.store.close()
      kept.store = await openWatchStore(path)
    },
    async close() {
      kept.store.close()
      await rm(folder, { recursive: true, force: true })
    },
  }
  return kept
}

export type Turn = {
  files?: readonly Sized[]
  commit?: string
  messages?: readonly string[]
  /** What git lists as changed since an earlier commit; a function answers for each. */
  changed?: readonly string[] | null | ((from: string) => readonly string[])
  options?: PanelOptions
  settings?: KeptPassSettings | null
  reply?: (pass: string, prompt: string) => Answer
  body?: string
  signal?: AbortSignal
  /** Every text that was hashed to tell a pass from another. */
  hashed?: string[]
  /** The passes get the lookup tools. */
  lookups?: boolean
}

export const ROOMY: PanelOptions = { ...BIG_OPTIONS, totalBudgetUsd: null }

export async function turn(
  kept: Kept,
  input: Turn = {},
): Promise<{ result: PanelReviewResult; calls: Call[]; passes: string[] }> {
  const files = input.files ?? THREE
  const names = files.map(([path]) => path)
  const rig = bigPanel([...names, OTHER], (pass, prompt) => ({
    ...(pass === 'diagnosis' ? { text: planFor(files) } : {}),
    ...input.reply?.(pass, prompt),
  }))
  const settings = input.settings === undefined ? kept.settings() : input.settings
  const changed = input.changed === undefined ? [] : input.changed
  const { workspace } = rig.deps
  const result = await runPanel(
    {
      ...rig.deps,
      hash: (text) => {
        input.hashed?.push(text)
        return createHash('sha256').update(text).digest('hex')
      },
      ...(input.lookups === true
        ? {
            lookupProgram: { file: '/nonexistent', args: [] },
            workspace: { ...workspace, shareWithLookups: async () => '/tmp/prowlet-lookups' },
          }
        : {}),
    },
    {
      ...request(diffOfFiles(files), names),
      commit: input.commit ?? sha(1),
      commitMessages: input.messages ?? ['one'],
      changedSince: async (from) => (typeof changed === 'function' ? changed(from) : changed),
      ...(input.body === undefined ? {} : { body: input.body }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(input.lookups === true
        ? { lookupFacts: async () => ({ log: [], blame: [], ciLogs: [], comments: [] }) as never }
        : {}),
    },
    {
      ...(input.options ?? ROOMY),
      ...(input.lookups === true ? { lookups: true } : {}),
      ...(settings === null ? {} : { keptPasses: settings }),
    },
  )
  return { result, calls: rig.calls, passes: rig.calls.map((c) => label(c.prompt)) }
}

/** The pass and, for a pass of a part, which part it was given. */
export function label(prompt: string): string {
  const pass = passOf(prompt)
  if (['diagnosis', 'skimmed', 'across', 'verifier', 'cross'].includes(pass)) return pass
  const part = /^\+\+\+ b\/([a-z]+)\//m.exec(prompt)?.[1] ?? '?'
  return `${pass} ${part}`
}
