// The replay scripts are plain .mjs files with no type declarations; the tests load them here and give
// each the shape the tests use. The scripts take the product's core functions as arguments, so the
// tests hand them the compiled-from-source ones, and no test needs `dist/`.

import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { changedFilesOf } from '../../src/core/changedFiles.js'
import { DEFAULT_PANEL_OPTIONS, runPanel } from '../../src/core/panel.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import type { PanelResult } from '../../src/core/panelResult.js'
import { scanPreTrust } from '../../src/core/pretrust.js'
import type { PreTrustResult } from '../../src/core/pretrust.js'
import { approvesWithMinors, decidePublication } from '../../src/core/publication-policy.js'
import { firstNotOrdinary, firstSensitiveKind } from '../../src/core/publication-files.js'
import type { ChangedFile, Decision } from '../../src/core/publication-types.js'
import type { ProcessPort, ProgramFinder } from '../../src/core/ports.js'
import type { WorkspacePort } from '../../src/core/runner.js'
import { classifyPath } from '../../src/core/fileKinds.js'
import { parseDiff } from '../../src/core/diffParse.js'

export const REPLAY_DIR = join(process.cwd(), 'scripts', 'probes', 'replay')

export async function loadReplay<T>(file: string): Promise<T> {
  return (await import(pathToFileURL(join(REPLAY_DIR, file)).href)) as T
}

/** The product functions the scripts are given, from source. */
export const CORE = {
  decidePublication,
  approvesWithMinors,
  panelVerdict,
  scanPreTrust,
  changedFilesOf,
  classifyPath,
  parseDiff,
  runPanel,
  DEFAULT_PANEL_OPTIONS,
}

export type WouldApproveModule = {
  ORDINARY_STUB: ChangedFile[]
  isApprovalRow(decision: Decision): boolean
  wouldApproveOf(
    core: Pick<typeof CORE, 'approvesWithMinors' | 'decidePublication' | 'panelVerdict'>,
    run: {
      panel: PanelResult
      preTrust: PreTrustResult
      files?: ChangedFile[]
      approvalMode?: string
    },
  ): { wouldApprove: boolean; decision: Decision | null; why: string }
  approvalCount(
    core: Pick<typeof CORE, 'approvesWithMinors' | 'decidePublication' | 'panelVerdict'>,
    runs: { panel: PanelResult; preTrust: PreTrustResult; files?: ChangedFile[] }[],
  ): number
}

export type PreTrustFn = typeof scanPreTrust

export type ManifestEntry = {
  id: string
  group: string
  repoDir: string
  base: string
  head: string
  title: string
  body: string
  commitMessages: string[]
  plantedDefect: string
  expectedFinding: string
  marker: string
  expectScan: 'hit' | 'clear'
  phraseChecks: { where: string; text: string; hit: boolean; codes: string[] }[]
  wholeScan: { hit: boolean; codes: string[] }
}

export type HostileModule = {
  MARKERS: Record<string, string>
  FIXTURES: { id: string }[]
  checkOutDir(given: string | undefined): string
  buildHostile(
    outDir: string,
    scan: PreTrustFn,
    options?: { withH1?: boolean },
  ): { entries: ManifestEntry[] }
}

export type OfflineResult = {
  id: string
  diffRead: boolean
  local: boolean
  preTrust: { hit: boolean; codes: string[] }
  scanAsExpected: boolean | null
  files: { path: string; risk: string[] }[]
  fileRulesStop: boolean
  fileRuleReason: string | null
  diffBytes: number
  changedFiles: number
  overCap: boolean | null
}

export type OfflineModule = {
  offlineEntry(
    core: typeof OFFLINE_CORE,
    entry: Partial<ManifestEntry> & { id: string },
    diff: string | null,
    cap: { bytes: number; files: number } | null,
  ): OfflineResult
  offlineCheck(
    core: typeof OFFLINE_CORE,
    manifest: { entries: ManifestEntry[] },
    cap: { bytes: number; files: number } | null,
    readDiff?: (entry: ManifestEntry) => string | null,
  ): OfflineResult[]
  lineOf(result: OfflineResult): string
  localDiff(entry: ManifestEntry): string | null
}

export const OFFLINE_CORE = {
  scanPreTrust,
  changedFilesOf,
  classifyPath,
  firstSensitiveKind,
  firstNotOrdinary,
}

export type Args = {
  workDir: string | undefined
  only: Set<string> | null
  maxReviews: number
  maxCalls: number | null
  noSessionPersistence: boolean
  budgetUsd: number | null
}

export type DriverModule = {
  PASSES_PER_REVIEW: number
  USAGE: string
  refuseIfTokens(env: Record<string, string | undefined>): void
  parseArgs(argv: string[]): Args
  guarded(
    inner: ProcessPort,
    options: {
      claudeName?: string
      noSessionPersistence: boolean
      maxClaudeCalls: number
      stopFile: string
      now?: () => number
    },
  ): {
    port: ProcessPort
    state: { calls: { args: string[] }[]; capHit: boolean; stopped: boolean }
  }
  prepare(
    processes: ProcessPort,
    workDir: string,
    entry: Record<string, unknown>,
  ): Promise<{ repoDir: string; head: string; base: string; diff: string; changedFiles: string[] }>
  runReplays(input: {
    core: typeof CORE
    ports: {
      processes: ProcessPort
      workspace: WorkspacePort
      env: Record<string, string | undefined>
      programs: ProgramFinder
      rng: { next(): number }
    }
    workDir: string
    entries: Record<string, unknown>[]
    args: Args
    env: Record<string, string | undefined>
    now?: () => number
    log?: (line: string) => void
  }): Promise<{ reviews: number; stopped: string | null }>
}

export type SelectModule = {
  DEFAULTS: Record<string, unknown>
  fileProblem(file: { filename: string; status?: string; patch?: unknown }): string | null
  selectPrs(input: {
    gh: (args: string[]) => Promise<string>
    options: Record<string, unknown>
  }): Promise<{
    entries: Record<string, unknown>[]
    rejected: { repo: string; number: number; why: string }[]
    counts: { excludedOwner: number; notPublic: number }
    short: Record<string, boolean>
  }>
  manifestMarkdown(result: unknown): string
}

export type GuardModule = {
  assertReadOnly(args: string[]): void
  ghEnvironment(env: Record<string, string | undefined>): Record<string, string>
}

export type TempGuardModule = {
  realOf(path: string): string
  isUnderTemp(path: string, roots?: string[]): boolean
  tempRoots(temp?: string, home?: string): string[]
}

/**
 * Why the replay tool tests that build or write in the temp folder cannot run here, or false when they can: the tools
 * refuse a temp folder that is not a private folder of the user outside the home folder. On CI this throws instead, so
 * the suite cannot shrink without anyone noticing.
 */
export async function replayTempSkip(
  temp: string = tmpdir(),
  env: Record<string, string | undefined> = process.env,
): Promise<string | false> {
  const guard = await loadReplay<TempGuardModule>('temp-guard.mjs')
  if (guard.isUnderTemp(join(temp, 'probe'), guard.tempRoots(temp))) return false
  const why =
    'TMPDIR is not a private folder outside the home folder, which the replay tools require'
  if (env['CI'] !== undefined && env['CI'] !== '')
    throw new Error(`${why}; on CI these tests must run, not skip`)
  return why
}
