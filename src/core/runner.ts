// The shared parts of a review run: a sanitized checkout, the lookup of `claude`, one sandboxed
// `claude -p` pass, and the small check that ends a usage-limit wait. The review panel (panel.ts)
// sequences the passes; this file does the touching through the workspace port and the process port.
//
//   checkout commit ─► list ─► planSanitize ─► apply ─► list again ─► no violations?
//        │                                                              │ no: fail closed
//        ▼                                                              ▼
//   (always) dispose ◄── the panel's passes (claude -p, cwd = checkout)
//
// `list` is what the plan is made from; `kernelHits` asks the real file system for each instruction
// name in every folder and catches a spelling the listing's folding missed; the second `list` plus
// those hits are what "no violations" means. `claude` is looked up before the first pass, in the
// absolute folders of the cleaned PATH only, and started by its absolute path.

import { engineEnv } from './engineEnv.js'
import type { Timeouts } from './giveUp.js'
import { buildClaudeArgs, readDenyRules } from './engineArgs.js'
import { DEFAULT_REVIEW_SETTINGS } from './reviewSettings.js'
import type { LookupFacts } from './lookupFacts.js'
import { allowedName } from './lookups.js'
import type { LookupProgram, PassLookups } from './lookups.js'
import type { Effort } from './usage.js'
import { errorCodeOf, fail } from './engineTypes.js'
import { withoutFileMentions } from './promptText.js'
import type { EngineFailure, Result } from './engineTypes.js'
import type { UsageLimitHit } from './usageLimit.js'
import type { ProcessPort, ProgramFinder } from './ports.js'
import { findViolations, planSanitize } from './sanitize.js'
import type { SanitizeAction, TreeEntry } from './sanitize.js'
import { STREAM_OUTPUT_CAP, parseStream } from './streamRun.js'

export type FileFacts = { regular: boolean; executable: boolean; hasNul: boolean }

export type CheckoutOptions = {
  /**
   * Only these paths of the commit are written, named literally (not patterns); a path the commit's
   * tree does not hold is skipped. Left out, the whole tree is written. `treePaths` still lists the whole
   * tree, because it reads the index, not the folder.
   */
  only?: readonly string[]
}

/** What the runner needs to do to files; the adapter lives in the ports folder (workspace). */
export type WorkspacePort = {
  /**
   * A fresh folder under PRowlet's own temp root, holding the commit's files and no .git. `realRoot` is the
   * folder's real path when that differs from `root` (the temp folder is reached through a link): `claude`
   * prints and checks paths by the real one, so the tripwire and the deny rules know both. `repoDir` is the
   * clone's git directory (for PRowlet's bare clones, the clone folder itself), named to git with `--git-dir`.
   */
  checkout(
    repoDir: string,
    commit: string,
    signal?: AbortSignal,
    options?: CheckoutOptions,
  ): Promise<Result<{ root: string; realRoot?: string }>>
  list(root: string): Promise<TreeEntry[]>
  /**
   * Every path in the commit's tree as git has it (links and submodules included), read from the
   * index the checkout made, not from the folder: a case-insensitive file system keeps two paths that
   * differ only in case or Unicode form as one file, so the folder lists one of them. Throws when git
   * fails.
   */
  treePaths(root: string): Promise<string[]>
  /**
   * Asks the real file system for each instruction name in every folder of the tree, so a name the
   * system folds onto one (a spelling the listing alone would not recognise) is found. Returns the
   * paths that exist.
   */
  kernelHits(root: string): Promise<string[]>
  /**
   * What one path of the checkout is, without following a link: `regular` is false for a link, a
   * folder or a missing path (and then the other two are false too). For a regular file, `executable`
   * is whether any execute bit is set and `hasNul` whether a NUL byte is among its first 8,000 bytes
   * (git's own test for binary). One `lstat` and one bounded read. Any other failure throws.
   */
  fileFacts(root: string, path: string): Promise<FileFacts>
  /**
   * The text of one regular file of the checkout, without following a link, or null when the path is not a regular
   * file, is longer than `maxBytes` or cannot be read. Absent on a port that cannot read text: a caller treats that as null.
   */
  readText?(root: string, path: string, maxBytes: number): Promise<string | null>
  apply(root: string, actions: readonly SanitizeAction[]): Promise<void>
  /**
   * Writes what the lookup tools answer from into the run folder of the checkout `root` made (outside the files
   * the model reads, mode 0600), with where the objects of `repoDir` are, and returns that folder. Absent on a
   * port that cannot: the review then runs without the tools.
   */
  shareWithLookups?(root: string, repoDir: string, facts: LookupFacts): Promise<string>
  /** Removes the folder `checkout` made, and only such a folder. */
  dispose(root: string): Promise<void>
}

export type ReviewOptions = {
  /** Dollars one pass may spend; null for no budget. */
  reviewerBudgetUsd: number | null
  disproveBudgetUsd: number | null
  graceMs?: number
}

/** The longest a checkout can honestly take at these timeouts: a first clone, then the fetch of the pull request and of its base. */
export function checkoutLimitMs(timeouts: Pick<Timeouts, 'cloneMs' | 'gitNetworkMs'>): number {
  return timeouts.cloneMs + 2 * timeouts.gitNetworkMs
}

export const DEFAULT_REVIEW_OPTIONS: ReviewOptions = {
  reviewerBudgetUsd: null,
  disproveBudgetUsd: null,
}

export type ReviewDeps = {
  processes: ProcessPort
  workspace: WorkspacePort
  /** The caller's environment; only the allow-listed names reach `claude`. */
  env: Readonly<Record<string, string | undefined>>
  /** Looks `claude` up on PATH; the answer is started by its absolute path. */
  programs: ProgramFinder
  /** The program to start: an absolute path as it is, a name looked up on PATH. Default `claude`. */
  claudeFile?: string
  /** How the lookup tool server is started; absent means no pass is given lookup tools. */
  lookupProgram?: LookupProgram
  /** PRowlet's state folder, which no pass may read; left out, no rule names it. */
  stateFolder?: string
  /** The state folder's real path when `stateFolder` is a link; it gets its own deny rule. */
  stateFolderReal?: string | undefined
  /** Writes down each `claude` run when it starts and strikes it out when it ends, so a start after a kill can end what the dead service left. */
  passes?: PassTracker
}

/**
 * `begin` is called with the process group a `claude` run leads and the folder it runs in, just after it is spawned;
 * the function it returns is called when the run is over, on every path. It never throws.
 */
export type PassTracker = { begin(pgid: number, folder: string): () => void }

/** The two callbacks that keep a run on the tracker's list: `onStart` for the process port, `end` for after the run. */
function tracked(
  tracker: PassTracker | undefined,
  folder: string,
): { onStart: (started: { pid: number }) => void; end: () => void } {
  let end: (() => void) | undefined
  return {
    onStart: ({ pid }) => {
      end = tracker?.begin(pid, folder)
    },
    end: () => end?.(),
  }
}

/** The argument vector of every pass and of the clear check: the deny rules are made here, for the folder it runs in. */
function passArgs(
  deps: Pick<ReviewDeps, 'env' | 'stateFolder' | 'stateFolderReal'>,
  checkout: string | readonly string[],
  maxBudgetUsd: number | null,
  model: string | null,
  effort: Effort,
  noTools = false,
  lookups?: PassLookups,
): string[] {
  return buildClaudeArgs({
    ...(noTools ? { noTools } : {}),
    ...(lookups === undefined ? {} : { lookups }),
    maxBudgetUsd,
    model,
    effort,
    readDeny: readDenyRules({
      home: deps.env['HOME'],
      stateFolder: deps.stateFolder,
      stateFolderReal: deps.stateFolderReal,
      claudeConfigDir: deps.env['CLAUDE_CONFIG_DIR'],
      checkout,
    }),
  })
}

export async function locateClaude(
  deps: Pick<ReviewDeps, 'env' | 'programs' | 'claudeFile'>,
  root: string,
): Promise<Result<string>> {
  const wanted = deps.claudeFile ?? 'claude'
  if (wanted.startsWith('/')) return { ok: true, value: wanted }
  const found = await deps.programs
    .find(wanted, engineEnv(deps.env).PATH ?? '', root)
    .catch(() => undefined)
  if (found === undefined) {
    return fail('spawn-failed', 'claude was not found in any absolute PATH folder')
  }
  return { ok: true, value: found }
}

const COMMIT = /^[0-9a-f]{40}$/

export type Pass = {
  prompt: string
  budgetUsd: number | null
  timeoutMs: number
  /** The model to run on; null or absent for the owner's default. */
  model?: string | null
  /** How hard the model works on this pass. */
  effort: Effort
  /** The pass is given no tools. */
  noTools?: boolean
  /** PRowlet's own lookup tools this pass may call. */
  lookups?: PassLookups
}

export async function runPass(
  deps: ReviewDeps,
  file: string,
  root: string,
  pass: Pass,
  options: Pick<ReviewOptions, 'graceMs'> & { realRoot?: string },
  signal?: AbortSignal,
) {
  const listed = tracked(deps.passes, root)
  try {
    const checkout = options.realRoot === undefined ? root : [root, options.realRoot]
    const ran = await deps.processes.run(
      file,
      passArgs(
        deps,
        checkout,
        pass.budgetUsd,
        pass.model ?? null,
        pass.effort,
        pass.noTools === true,
        pass.lookups,
      ),
      {
        cwd: root,
        env: engineEnv(deps.env),
        timeoutMs: pass.timeoutMs,
        outputCap: STREAM_OUTPUT_CAP,
        endAtCap: true,
        ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }),
        stdin: withoutFileMentions(pass.prompt),
        group: true,
        onStart: listed.onStart,
        ...(signal === undefined ? {} : { signal }),
      },
    )
    return parseStream(ran, pass.lookups?.tools.map(allowedName) ?? [])
  } catch (error) {
    return fail('spawn-failed', `could not start claude (${errorCodeOf(error)})`)
  } finally {
    listed.end()
  }
}

/** What a checkout or the tree it made left wrong, as a failure a result can carry. */
type WorkspaceFailure = {
  ok: false
  failure: EngineFailure
  stage: 'workspace'
  cleanupWarning?: string
}

export type CheckoutRequest = CheckoutOptions & {
  repoDir: string
  commit: string
  signal?: AbortSignal
}

/**
 * Checks out the commit (all of it, or only the paths in `only`), hands the folder to `work`, and removes the folder afterwards whatever
 * `work` returns. If removing it fails the result is kept as it was and `cleanupWarning` says what
 * was left behind. A result never carries an exception.
 */
export async function withCheckout<R extends { cleanupWarning?: string }>(
  deps: ReviewDeps,
  request: CheckoutRequest,
  work: (root: string, realRoot?: string) => Promise<R>,
): Promise<R | WorkspaceFailure> {
  let root: string | undefined
  let result: R | WorkspaceFailure
  try {
    result = await checkoutAndWork(deps, request, work, (made) => (root = made))
  } catch (error) {
    // The checkout port is meant to return failures; this is the net under it.
    const detail = `the review failed unexpectedly (${errorCodeOf(error)})`
    result = { ok: false, stage: 'workspace', failure: { kind: 'checkout-failed', detail } }
  }
  if (root === undefined) return result
  try {
    await deps.workspace.dispose(root)
  } catch (error) {
    return {
      ...result,
      cleanupWarning: `the workspace was not removed (${errorCodeOf(error)})`,
    }
  }
  return result
}

async function checkoutAndWork<R>(
  deps: ReviewDeps,
  request: CheckoutRequest,
  work: (root: string, realRoot?: string) => Promise<R>,
  rootMade: (root: string) => void,
): Promise<R | WorkspaceFailure> {
  if (!COMMIT.test(request.commit)) {
    return {
      ok: false,
      stage: 'workspace',
      failure: { kind: 'checkout-failed', detail: 'the commit is not 40 hex digits' },
    }
  }
  const checkout = await deps.workspace.checkout(
    request.repoDir,
    request.commit,
    request.signal,
    request.only === undefined ? undefined : { only: request.only },
  )
  if (!checkout.ok) return { ok: false, stage: 'workspace', failure: checkout.failure }
  const { root, realRoot } = checkout.value
  rootMade(root)
  const unsafe = await sanitizeTree(deps, root)
  if (unsafe !== null) return { ok: false, stage: 'workspace', failure: unsafe }
  return work(root, realRoot)
}

/** Makes the tree safe to read; the failure it returns is `sanitize-failed` when instruction files were left, `checkout-failed` when the file system failed, or null when it is clean. */
async function sanitizeTree(deps: ReviewDeps, root: string): Promise<EngineFailure | null> {
  let left
  try {
    const actions = planSanitize(await deps.workspace.list(root))
    await deps.workspace.apply(root, actions)
    left = findViolations(await deps.workspace.list(root))
    for (const path of await deps.workspace.kernelHits(root)) {
      left.push({ path, reason: 'the file system opens an instruction name here' })
    }
  } catch (error) {
    // A file system or I/O error says nothing about the pull request: an ordinary failure, so it
    // reaches the circuit breaker and the job runs again once the cause is gone.
    const detail = `the tree could not be sanitized (${errorCodeOf(error)})`
    return { kind: 'checkout-failed', detail }
  }
  if (left.length > 0) {
    const detail = `${left.length} instruction ${left.length === 1 ? 'file was' : 'files were'} left after cleaning`
    return { kind: 'sanitize-failed', detail }
  }
  return null
}

/** What the small check at the end of a usage-limit wait found. */
export type ClearCheck =
  { kind: 'answered' } | { kind: 'limited'; hit: UsageLimitHit } | { kind: 'failed' }

export const CLEAR_CHECK_PROMPT = 'Reply with the single word: ok'
export const CLEAR_CHECK_TIMEOUT_MS = 60_000

/**
 * One tiny `claude -p` call, started the way a review pass is, with the same model argument (the configured
 * review model, none when unset: a limit can be specific to a model, so the check must ask the model the
 * reviews use) and a fixed prompt, to learn whether the seat answers again. `cwd` is a fresh empty folder the caller made for
 * this one check and removes afterwards. A success envelope is an answer whatever its text, and so is a
 * result that stopped on the spending cap (the seat answered; the budget was too small to finish); a usage
 * limit is `limited`; every other outcome, including a throttle or an admin switch-off, is `failed`.
 * The budget argument is the review pass's (the configured review budget when set, none otherwise). The prompt is one fixed word, the run ends at 60
 * seconds, and the process port ends it as soon as an output stream passes its cap (`endAtCap`);
 * `claude -p` has no output-token flag. A stop request aborts it.
 */
export async function runClearCheck(
  deps: Pick<
    ReviewDeps,
    'processes' | 'env' | 'programs' | 'claudeFile' | 'stateFolder' | 'stateFolderReal' | 'passes'
  >,
  cwd: string,
  signal?: AbortSignal,
  /** The budget the review passes run under (the reviewer pass's), null for none: the check passes the same argument. */
  maxBudgetUsd: number | null = null,
  /** The review model the passes run on, null for the owner's default: the check passes the same argument. */
  model: string | null = null,
  /** `[review] effort`, the level of an ordinary pass. */
  effort: Effort = DEFAULT_REVIEW_SETTINGS.effort,
): Promise<ClearCheck> {
  const claude = await locateClaude(deps, cwd)
  if (!claude.ok) return { kind: 'failed' }
  const listed = tracked(deps.passes, cwd)
  const result = await (async () => {
    try {
      const ran = await deps.processes.run(
        claude.value,
        passArgs(deps, cwd, maxBudgetUsd, model, effort),
        {
          cwd,
          env: engineEnv(deps.env),
          timeoutMs: CLEAR_CHECK_TIMEOUT_MS,
          stdin: CLEAR_CHECK_PROMPT,
          group: true,
          endAtCap: true,
          onStart: listed.onStart,
          ...(signal === undefined ? {} : { signal }),
        },
      )
      return parseStream(ran)
    } catch {
      return fail('spawn-failed', 'could not start claude')
    } finally {
      listed.end()
    }
  })()
  if (result.ok) return { kind: 'answered' }
  const { failure } = result
  if (failure.kind === 'budget') return { kind: 'answered' }
  return failure.kind === 'usage-limit' && failure.limit !== undefined
    ? { kind: 'limited', hit: failure.limit }
    : { kind: 'failed' }
}
