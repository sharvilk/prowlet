// The checks of `prowlet doctor`, each a function from the ports to results. Nothing here prints,
// changes anything on the machine, or runs a review: the programs started are the sign-in status
// commands and `claude --version` and `--help`, through the process port. The one thing it writes is
// the small `claude-version-seen` file in the state folder.
//
//   Node version and platform ─► sign-ins ─► expiry ─► token scopes ─► service (doctor-service.ts) ─► config and state folder
//     ─► version-manager shims ─► Claude settings (doctor-settings.ts) ─► Claude Code version
//     ─► leftover review workspaces ─► the menu bar (macOS only, doctor-menubar.ts)
//
// A broad token is reported as a warning (`BROAD_TOKEN_RESULT` below).

import { NO_ACCOUNT_SENTENCE } from './account.js'
import { describeIssue, describeLinks, describeSettings } from './config.js'
import { resolveConfigFile } from './doctor-config.js'
import { lookupChecks } from './doctor-lookups.js'
import { approvalChecks } from './doctor-approval.js'
import { requestChecks } from './doctor-request.js'
import { ownPullChecks } from './doctor-own.js'
import { menubarChecks } from './doctor-menubar.js'
import { placesChecks } from './doctor-places.js'
import { settingsChecks } from './doctor-settings.js'
import { serviceChecks } from './doctor-service.js'
import { STATE_UNREADABLE, result, shellPath } from './doctor-types.js'
import { isLighterEffort, secondTraceRoom } from './usage.js'
import type { CheckResult, Choice, StateView } from './doctor-types.js'
import { formatSize } from './history.js'
import { NODE_MINIMUM, nodeIsNewEnough } from './nodeVersion.js'
import { ask, checkClaude, checkContext, checkGitHub } from './init-checks.js'
import type { CheckContext } from './init-checks.js'
import type { Ports } from './ports.js'
import { isInstructionName } from './sanitize.js'
import { NEWER_SCHEMA_CODE } from './watch-types.js'

/** How a token with a broad scope is reported: as a warning. */
export const BROAD_TOKEN_RESULT: 'warn' | 'fail' = 'warn'

/** Scopes far wider than reading pull requests needs, and what each lets a token do. */
export const BROAD_SCOPES: Readonly<Record<string, string>> = {
  'admin:org': "manage the organisation's members, teams and settings",
  workflow: 'change GitHub Actions workflow files',
  delete_repo: 'delete repositories',
  'write:packages': 'publish and overwrite packages',
  gist: 'create and edit gists',
}

/** A sign-in that expires within this many days is a warning. */
export const EXPIRY_WARN_DAYS = 7
const DAY_MS = 86_400_000

export type DoctorPorts = Pick<Ports, 'processes' | 'setup' | 'app' | 'clock' | 'sleeper'>

const split = (line: string): { message: string; fix: string | null } => {
  const at = line.indexOf('; ')
  if (at < 0) return { message: `${line}.`, fix: null }
  const fix = line.slice(at + 2)
  return { message: `${line.slice(0, at)}.`, fix: `${fix[0]?.toUpperCase() ?? ''}${fix.slice(1)}.` }
}

type Expiry = 'expired' | 'soon' | null

/** `gh` words its expiry on a line of its own about the token; an account name or a scope never counts. */
const GH_EXPIRY_LINE = /^[\s\-*✓✗!]*(?:the\s+)?token\s+(expires|has\s+expired|expired)\b/im

function ghExpiry(text: string): Expiry {
  const found = GH_EXPIRY_LINE.exec(text)?.[1]
  if (found === undefined) return null
  return found.toLowerCase() === 'expires' ? 'soon' : 'expired'
}

function claudeExpiry(text: string, now: number): Expiry {
  try {
    const parsed: unknown = JSON.parse(text)
    const raw =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as Record<string, unknown>)['expiresAt']
        : undefined
    const at = typeof raw === 'number' ? raw : typeof raw === 'string' ? Date.parse(raw) : NaN
    if (!Number.isFinite(at)) return null
    if (at <= now) return 'expired'
    return at - now <= EXPIRY_WARN_DAYS * DAY_MS ? 'soon' : null
  } catch {
    return null
  }
}

export async function signInChecks(
  ports: DoctorPorts,
  context: CheckContext,
  /** The login PRowlet is pinned to: its sign-in in `gh` is checked, not the active account's. */
  pinned?: string,
): Promise<CheckResult[]> {
  const out: CheckResult[] = []
  if (context.git === undefined) {
    out.push(result('git', 'fail', '`git` was not found.', 'Install it.'))
  } else out.push(result('git', 'ok', '`git` is installed.'))

  const gh = await checkGitHub(ports, context, pinned)
  const claude = await checkClaude(ports, context)
  for (const [id, check] of [
    ['signin.github', gh],
    ['signin.claude', claude],
  ] as const) {
    if (check.ok && check.tokenOnly) {
      out.push(
        result(
          id,
          'fail',
          'GitHub is signed in only through GH_TOKEN or GITHUB_TOKEN in this shell; PRowlet cannot use it.',
          'Sign in with `gh auth login`.',
        ),
      )
      continue
    }
    const { message, fix } = split(check.line)
    out.push(result(id, check.ok ? 'ok' : 'fail', message, fix))
  }

  const now = ports.clock.now()
  const expiries = [
    ['GitHub', ghExpiry(gh.text), `gh auth login`],
    ['Claude', claudeExpiry(claude.text, now), `claude auth login`],
  ] as const
  const expired = expiries.filter(([, e]) => e === 'expired')
  const soon = expiries.filter(([, e]) => e === 'soon')
  if (expired.length > 0) {
    out.push(
      result(
        'signin.expiry',
        'fail',
        `The ${expired.map(([name]) => name).join(' and ')} sign-in has expired.`,
        `Sign in again: ${expired.map(([, , command]) => `\`${command}\``).join(' and ')}.`,
      ),
    )
  } else if (soon.length > 0) {
    out.push(
      result(
        'signin.expiry',
        'warn',
        `The ${soon.map(([name]) => name).join(' and ')} sign-in expires soon.`,
        `Sign in again before it does: ${soon.map(([, , command]) => `\`${command}\``).join(' and ')}.`,
      ),
    )
  } else out.push(result('signin.expiry', 'ok', 'Neither sign-in reports that it expires.'))

  out.push(scopeCheck(gh))
  return out
}

function scopeCheck(gh: { ok: boolean; text: string }): CheckResult {
  const line = /Token scopes:\s*(.*)/.exec(gh.text)?.[1]
  if (line === undefined) {
    if (!gh.ok) {
      return result(
        'token.scopes',
        'warn',
        "The token's scopes were not checked: GitHub is not signed in.",
        'Sign in first.',
      )
    }
    return result(
      'token.scopes',
      'ok',
      "GitHub did not report the token's scopes (a fine-grained token has none to report).",
    )
  }
  const scopes = [...new Set(line.match(/[A-Za-z][A-Za-z0-9_:.-]*/g) ?? [])]
  const broad = scopes.filter((scope) => scope in BROAD_SCOPES)
  const broadText = broad.map((s) => `${s} (can ${BROAD_SCOPES[s]})`).join('; ')
  if (!scopes.includes('repo')) {
    return result(
      'token.scopes',
      'warn',
      `GitHub is signed in, but the token lacks the \`repo\` scope. Its scopes: ${scopes.join(', ')}${broad.length > 0 ? `; broad: ${broadText}` : ''}.`,
      'Run `gh auth refresh --scopes repo`.',
    )
  }
  if (broad.length === 0) {
    return result('token.scopes', 'ok', `The GitHub token's scopes: ${scopes.join(', ')}.`)
  }
  return result(
    'token.scopes',
    BROAD_TOKEN_RESULT,
    `The GitHub token carries broad scopes: ${broadText}. Its scopes: ${scopes.join(', ')}.`,
    'PRowlet reads pull requests and needs only `repo`; a dedicated token with just that scope is an option. Whether a broad token fails this check is your choice, below.',
  )
}

const OWNER_ONLY = 0o077

/** What the target of a path is: through a link when it is one, with whether the link leaves `inside`. */
async function followed(
  ports: DoctorPorts,
  path: string,
  inside: string | null,
): Promise<
  | { kind: 'missing' }
  | {
      kind: 'found'
      mode: number
      linked: boolean
      outside: string | null
      entry: 'file' | 'dir' | 'other'
    }
  | { kind: 'dangling' }
> {
  const { files } = ports.setup
  const direct = await files.stat(path)
  if (direct === undefined) return { kind: 'missing' }
  if (direct.kind !== 'other')
    return { kind: 'found', mode: direct.mode, linked: false, outside: null, entry: direct.kind }
  const real = await files.realpath(path)
  const target = real === undefined ? undefined : await files.stat(real)
  if (real === undefined || target === undefined) return { kind: 'dangling' }
  const base = inside === null ? undefined : ((await files.realpath(inside)) ?? inside)
  const leaves = base !== undefined && real !== base && !real.startsWith(`${base}/`)
  return {
    kind: 'found',
    mode: target.mode,
    linked: true,
    outside: leaves ? real : null,
    entry: target.kind,
  }
}

export async function fileChecks(
  ports: DoctorPorts,
  store: StateView | null = null,
): Promise<CheckResult[]> {
  const { setup, app } = ports
  const out: CheckResult[] = []
  const show = (path: string): string => shellPath(path, setup.home)

  const folder = await followed(ports, app.paths.folder, null)
  const config = await followed(ports, app.paths.config, app.paths.folder)

  if (config.kind === 'missing') {
    out.push(result('config.mode', 'fail', '`config.toml` does not exist.', 'Run `prowlet init`.'))
  } else if (config.kind === 'dangling') {
    out.push(
      result(
        'config.mode',
        'fail',
        '`config.toml` is a link to something that is not there.',
        'Point the link at a real file, or remove it and run `prowlet init`.',
      ),
    )
  } else if ((config.mode & OWNER_ONLY) !== 0) {
    out.push(
      result(
        'config.mode',
        'fail',
        '`config.toml` can be read by other users, and it may hold the webhook address.',
        `Run \`chmod 600 ${show(app.paths.config)}\`${config.linked ? ' (it changes the file the link points to)' : ''}.`,
      ),
    )
  } else out.push(result('config.mode', 'ok', '`config.toml` is readable by you only.'))
  if (config.kind === 'found' && config.outside !== null) {
    out.push(
      result(
        'config.link',
        'warn',
        `\`config.toml\` is a link to a file outside the state folder (${show(config.outside)}); the permissions of that file's folder decide who can reach it.`,
        'Check that folder is yours only, or replace the link with the file itself.',
      ),
    )
  }

  if (config.kind === 'found') {
    const resolved = resolveConfigFile(app, await app.readConfig())
    if (resolved === null) {
      out.push(
        result(
          'config.read',
          'fail',
          '`config.toml` could not be read (it is not a file, or it is too large).',
          'Move it aside and run `prowlet init`.',
        ),
      )
    } else {
      out.push(
        resolved.ok
          ? result('config.read', 'ok', '`config.toml` reads with the strict reader.')
          : result(
              'config.read',
              'fail',
              '`config.toml` has problems.',
              resolved.issues.length === 1 && resolved.issues[0]?.message === NO_ACCOUNT_SENTENCE
                ? 'Run `prowlet init` to set your GitHub account (your settings are kept).'
                : 'Fix the lines below, or move the file aside and run `prowlet init`.',
              resolved.issues.map(describeIssue),
            ),
      )
      if (resolved.ok) {
        const account = resolved.config.github.account
        out.push(
          result(
            'account.pinned',
            'ok',
            `PRowlet acts as the GitHub account @${account}, even if you switch accounts in gh.`,
          ),
        )
        const model = resolved.config.schedule.reviewModel
        out.push(
          result(
            'review.model',
            'ok',
            model === null
              ? 'The lenses, the cross-examination and the verifier run on your default Claude model (`review_model` is not set).'
              : `The lenses, the cross-examination and the verifier run on the model \`${model}\` (\`review_model\` in \`config.toml\`).`,
          ),
        )
        const { trace, traceModel } = resolved.config.review
        out.push(
          result(
            'review.trace',
            'ok',
            !trace
              ? 'The trace pass is off (`[review] trace = false`): reviews start with the lenses.'
              : traceModel === null
                ? 'The trace pass runs first, on the same model as the lenses (`[review] trace_model = "review_model"`).'
                : `The trace pass runs first, on the model \`${traceModel}\` (\`[review] trace_model\`). If your Claude plan cannot use it, each review goes on without the trace and its line in \`prowlet log\` says so; \`trace_model = "review_model"\` runs it on the lenses' model.`,
          ),
        )
        const { tiebreakModel, lensesDisagree } = resolved.config.review
        out.push(
          result(
            'review.tiebreak',
            'ok',
            lensesDisagree === 'hold'
              ? 'No tie-break pass runs (`[needs_you] lenses_disagree = "hold"`): a finding the lenses rate on both sides of the nit line counts at the higher severity it was given and never stops the review.'
              : tiebreakModel === null
                ? 'The tie-break pass settles findings the lenses rated on both sides of the nit line, on the same model as the lenses (`[review] tiebreak_model = "review_model"`). A finding it settles as a nit is posted as a nit and never approved.'
                : `The tie-break pass settles findings the lenses rated on both sides of the nit line, on the model \`${tiebreakModel}\` (\`[review] tiebreak_model\`). A finding it settles as a nit is posted as a nit and never approved. If your Claude plan cannot use that model, the split findings count at the higher severity they were given; \`tiebreak_model = "review_model"\` runs it on the lenses' model.`,
          ),
        )
        const { effort, traceEffort, approvalTraceEffort, tiebreakEffort } = resolved.config.review
        const budget = resolved.config.schedule.reviewBudgetUsd
        const room =
          budget === null || (trace && !isLighterEffort(traceEffort, approvalTraceEffort))
            ? ''
            : ` ${secondTraceRoom(budget, store?.listUsage(null) ?? [])}`
        const secondReading = !trace
          ? `A review that would be approved runs the trace at \`${approvalTraceEffort}\` first (\`approval_trace_effort\`).${room}`
          : isLighterEffort(traceEffort, approvalTraceEffort)
            ? `A review that would be approved reads the trace again at \`${approvalTraceEffort}\` first (\`approval_trace_effort\`).${room}`
            : `No second trace runs before an approval when the first one finished: \`trace_effort\` is already at or above \`approval_trace_effort\` (\`${approvalTraceEffort}\`).`
        out.push(
          result(
            'review.effort',
            'ok',
            `Reviews ask Claude for \`${effort}\` effort, the trace for \`${traceEffort}\` and the tie-break for \`${tiebreakEffort}\` (\`[review] effort\`, \`trace_effort\`, \`tiebreak_effort\`). ${secondReading} \`CLAUDE_CODE_EFFORT_LEVEL\` in the \`env\` block of your Claude settings overrides all of these, and a \`maxEffortLevel\` there, or in your organisation's settings, caps them.`,
          ),
        )
        const link = describeLinks(resolved.config)
        if (link !== null) {
          out.push(
            result(
              'links.set',
              'ok',
              `Links open as \`config.toml\` says: ${link}. \`prowlet open\` starts its window in the same Chrome context; \`o\` in \`prowlet tui\` opens a pull request link that way.`,
            ),
          )
        }
        const set = describeSettings(resolved.config)
        out.push(
          result(
            'limits.set',
            'ok',
            set.length === 0
              ? 'No limit is set in `config.toml`: only the fixed protections apply (the injection scan sizes, and a prompt `claude` had to save to a file, `prompt_as_file`), and the timeouts and tries are the built-in ones.'
              : `Set in \`config.toml\`: ${set.join(', ')}. Every other limit is off, and every other timeout and try count is the built-in one.`,
          ),
        )
      }
    }
  }

  if (folder.kind === 'missing') {
    out.push(
      result('state.mode', 'warn', 'The state folder does not exist yet.', 'Run `prowlet init`.'),
    )
  } else if (folder.kind === 'dangling') {
    out.push(
      result(
        'state.mode',
        'fail',
        'The state folder is a link to something that is not there.',
        'Point the link at a real folder, or remove it and run `prowlet init`.',
      ),
    )
  } else if (folder.entry !== 'dir') {
    out.push(
      result(
        'state.mode',
        'fail',
        'The state folder is not a folder.',
        'Move it aside and run `prowlet init`.',
      ),
    )
  } else if ((folder.mode & OWNER_ONLY) !== 0) {
    out.push(
      result(
        'state.mode',
        'fail',
        'The state folder can be entered by other users.',
        `Run \`chmod 700 ${show(app.paths.folder)}\`${folder.linked ? ' (it changes the folder the link points to)' : ''}.`,
      ),
    )
  } else out.push(result('state.mode', 'ok', 'The state folder is yours only.'))
  return out
}

/**
 * Each version manager by the shape of the folders it puts programs in. A folder merely named like
 * a manager (a project called `mise`) does not match: only these shapes do.
 */
const MANAGERS: readonly (readonly [RegExp, string])[] = [
  [/\/\.asdf\/(shims|installs)\//, 'asdf'],
  [/\/\.nvm\/versions\/|\/\.local\/share\/nvm\/versions\/|\/\.config\/nvm\/versions\//, 'nvm'],
  [/\/\.volta\/(bin|tools)\//, 'volta'],
  [
    /\/\.fnm\/|\/fnm_multishells\/|\/\.local\/share\/fnm\/|\/Library\/Application Support\/fnm\//,
    'fnm',
  ],
  [/\/\.local\/share\/mise\/(shims|installs)\//, 'mise'],
  [/\/\.local\/share\/rtx\/(shims|installs)\//, 'rtx'],
  [/\/\.pyenv\/(shims|versions)\//, 'pyenv'],
  [/\/\.nodenv\/(shims|versions)\//, 'nodenv'],
  [/\/\.rbenv\/(shims|versions)\//, 'rbenv'],
  [/\/\.proto\/(shims|tools)\//, 'proto'],
]

/** n keeps its versions under `<N_PREFIX>/n/versions/`; only that folder is n's. */
const nVersions = (prefix: string): string => `${prefix}/n/versions/`

/** The managers whose data folder the environment moves: a custom mise, XDG's data folder for nvm. */
function movedManagers(env: Readonly<Record<string, string | undefined>>): [string, string][] {
  const folder = (value: string | undefined): string | undefined =>
    value !== undefined && value.startsWith('/') ? value.replace(/\/+$/, '') : undefined
  const moved: [string, string][] = []
  const mise = folder(env['MISE_DATA_DIR'])
  if (mise !== undefined) {
    moved.push([`${mise}/shims/`, 'mise'], [`${mise}/installs/`, 'mise'])
  }
  const xdg = folder(env['XDG_DATA_HOME'])
  if (xdg !== undefined) {
    moved.push([`${xdg}/nvm/versions/`, 'nvm'])
    moved.push([`${xdg}/mise/shims/`, 'mise'], [`${xdg}/mise/installs/`, 'mise'])
  }
  return moved
}

/** The version manager whose folder holds this program, or null. */
export function managerOf(
  path: string,
  env: Readonly<Record<string, string | undefined>> = {},
): string | null {
  const shape = MANAGERS.find(([pattern]) => pattern.test(path))?.[1]
  if (shape !== undefined) return shape
  const moved = movedManagers(env).find(([folder]) => path.startsWith(folder))?.[1]
  if (moved !== undefined) return moved
  return path.startsWith(nVersions(env['N_PREFIX'] ?? '/usr/local')) ? 'n' : null
}

export async function shimCheck(ports: DoctorPorts, context: CheckContext): Promise<CheckResult> {
  const { setup } = ports
  const { files } = setup

  async function manager(path: string | undefined): Promise<string | null> {
    if (path === undefined) return null
    const real = await files.realpath(path)
    for (const candidate of [path, real]) {
      if (candidate === undefined) continue
      const found = managerOf(candidate, setup.env)
      if (found !== null) return found
    }
    return null
  }

  const hits = [
    ['claude', await manager(context.claude)],
    ['node', await manager(setup.nodePath)],
  ].filter((pair): pair is [string, string] => pair[1] !== null)
  if (hits.length === 0) {
    return result(
      'shims',
      'ok',
      "`claude` and `node` do not resolve into a version manager's folder.",
    )
  }
  return result(
    'shims',
    'warn',
    `${hits.map(([tool, name]) => `\`${tool}\` resolves into ${name}'s folder`).join('; ')}: a version manager's launcher reads version files from the working folder, which in a review is the untrusted checkout.`,
    'Use a fixed install instead (Claude Code installed on its own, Node from nodejs.org or Homebrew), then run `prowlet service install`.',
  )
}

const VERSION = /(\d+\.\d+\.\d+)/
const SEEN_FILE = 'claude-version-seen'

/**
 * The names Bun (which Claude Code may be built on) loads from the working folder on its own: the
 * dotenv files and its config file. Every one must be a name the sanitizer renames.
 */
export const AUTOLOAD_NAMES: readonly string[] = [
  '.env',
  '.env.local',
  '.env.development',
  '.env.development.local',
  '.env.production',
  '.env.production.local',
  '.env.test',
  '.env.test.local',
  'bunfig.toml',
  // extra cover: Bun reads .bunfig.toml only from the home folder or XDG config, not the working folder
  '.bunfig.toml',
]

/** A fact from the code: whether the review checkout's sanitizer renames the files Claude Code autoloads. */
export function autoloadCheck(covers: (name: string) => boolean = isInstructionName): CheckResult {
  const missing = AUTOLOAD_NAMES.filter((name) => !covers(name))
  return missing.length === 0
    ? result(
        'claude.autoload',
        'ok',
        'The review checkout renames the .env files and bunfig.toml before claude starts.',
      )
    : result(
        'claude.autoload',
        'fail',
        `The review checkout does not rename ${missing.join(', ')}; claude may load them from the pull request.`,
        'Add them to the names the sanitizer renames (`INSTRUCTION_NAMES` in `core/sanitize.ts`).',
      )
}

/** Whether the path is a folder, following a link to it (the state folder may be a symlink). */
async function isFolderThroughLinks(ports: DoctorPorts, path: string): Promise<boolean> {
  const { files } = ports.setup
  const direct = await files.stat(path)
  if (direct === undefined) return false
  if (direct.kind === 'dir') return true
  if (direct.kind !== 'other') return false
  const real = await files.realpath(path)
  return real !== undefined && (await files.stat(real))?.kind === 'dir'
}

async function remembered(
  ports: DoctorPorts,
  path: string,
): Promise<{ version: string; at: number } | null> {
  try {
    const parsed: unknown = JSON.parse((await ports.setup.files.read(path)) ?? 'null')
    const seen = parsed as { version?: unknown; at?: unknown } | null
    return typeof seen?.version === 'string' && typeof seen.at === 'number'
      ? { version: seen.version, at: seen.at }
      : null
  } catch {
    return null
  }
}

export async function versionChecks(
  ports: DoctorPorts,
  context: CheckContext,
): Promise<CheckResult[]> {
  const { setup, clock, app } = ports
  const claude = context.claude
  if (claude === undefined) {
    return [
      result(
        'claude.version',
        'warn',
        "Claude Code's version was not checked: `claude` was not found.",
      ),
      autoloadCheck(),
    ]
  }
  const version = VERSION.exec(
    (await ask(ports, claude, ['--version'], context.serviceEnv)).text,
  )?.[1]
  if (version === undefined) {
    return [
      result(
        'claude.version',
        'warn',
        "Claude Code's version could not be read.",
        'Run `claude --version` yourself and check that it answers.',
      ),
      autoloadCheck(),
    ]
  }
  const help = await ask(ports, claude, ['--help'], context.serviceEnv)
  const out: CheckResult[] = [
    !help.ok
      ? result(
          'claude.version',
          'warn',
          `Claude Code ${version} is installed; claude's help could not be read.`,
          'Run `claude --help` yourself and check that it answers.',
        )
      : !/(^|\s)--effort\b/.test(help.text)
        ? result(
            'claude.version',
            'fail',
            `Claude Code ${version} is installed; it has no \`--effort\` option, which PRowlet passes to every review, so no review can run.`,
            'Update Claude Code: `claude update`.',
          )
        : result(
            'claude.version',
            'ok',
            `Claude Code ${version} is installed; ${/(^|\s)--bare\b/.test(help.text) ? "it has the `--bare` switch (PRowlet's reviews do not use it)" : 'it has no `--bare` switch'}.`,
          ),
    autoloadCheck(),
  ]
  const path = `${app.paths.folder}/${SEEN_FILE}`
  const before = await remembered(ports, path)
  if (before !== null && before.version !== version) {
    out.push(
      result(
        'claude.changed',
        'warn',
        `Claude Code changed from ${before.version} to ${version} since the last doctor run; PRowlet has not been checked against the new build.`,
        'Run one review of a pull request of your own and look at the result before relying on the service. This warns once: the next run records the new version.',
      ),
    )
  }
  if (
    (before === null || before.version !== version) &&
    (await isFolderThroughLinks(ports, app.paths.folder))
  ) {
    try {
      await setup.files.writeAtomic(
        path,
        `${JSON.stringify({ version, at: clock.now() })}\n`,
        0o600,
      )
    } catch {
      // a version that cannot be remembered is only not compared next time
    }
  }
  return out
}

export async function leftoverCheck(ports: DoctorPorts): Promise<CheckResult> {
  const found = await ports.app.workspaceLeftovers()
  if (found === null) {
    return result('workspaces', 'warn', 'The leftover review workspaces could not be measured.')
  }
  if (found.count === 0) {
    return result('workspaces', 'ok', 'No `run-*` review or `check-*` workspaces are left over.')
  }
  return result(
    'workspaces',
    'warn',
    `${found.count} \`run-*\` review or \`check-*\` workspace${found.count === 1 ? ' is' : 's are'} left in PRowlet's temp folder, using ${formatSize(found.bytes)}; one may be a review or a limit check in progress.`,
    'Delete them yourself when no review or check is running; doctor never deletes anything.',
  )
}

export async function passNotesCheck(ports: DoctorPorts): Promise<CheckResult> {
  const count = await ports.app.passNotes()
  if (count === null) {
    return result(
      'review runs',
      'warn',
      'The review runs written down in the state folder could not be counted.',
    )
  }
  if (count === 0) {
    return result('review runs', 'ok', 'No review run is written down in the state folder.')
  }
  return result(
    'review runs',
    'warn',
    `${count} review run${count === 1 ? ' is' : 's are'} written down in the state folder: one may be in progress, or left by a service that was killed. A start ends the ones whose service is gone, and a review whose run would not end stays as it is until a start can end it.`,
    'If this stays after `prowlet start`, the history says which run would not end; end its process group by hand. Doctor never ends anything.',
  )
}

/** Decisions that are the owner's, with their options; reported on every run and never decided here. */
export const CHOICES: readonly Choice[] = [
  {
    id: 'choice.hooks',
    message:
      'Whether a review refuses to run while user-level hooks or plugins exist is your choice; today a review asks Claude to run without hooks, and doctor only reports both.',
    options: [
      'warn only (today)',
      'refuse to review while any hook or plugin is present',
      'refuse unless a probe shows the hooks are off on the installed version (not probed yet: the probe needs a real `claude` run)',
    ],
  },
  {
    id: 'choice.token',
    message:
      'Whether a broad GitHub token fails doctor is your choice; today it only warns (one constant, `BROAD_TOKEN_RESULT`).',
    options: [
      'warn only (today)',
      'fail on admin:org, workflow, delete_repo and write:packages',
      'have `init` offer a dedicated token with only `repo`',
    ],
  },
  {
    id: 'choice.sandbox',
    message:
      "The read-deny sandbox the architecture promises (keeping a review's reads out of your home folder) is not built; building it or dropping the promise is your choice.",
    options: [
      'build it: deny reads of ~/.ssh, ~/.aws and the like inside the review',
      "drop it and keep the engine's tool limits (Read, Grep and Glob only) as the boundary",
    ],
  },
]

/** A state database that cannot be used at all is a failure of its own, whatever the service is doing. */
export function stateDatabaseChecks(openFailure: string | null): CheckResult[] {
  if (openFailure === STATE_UNREADABLE) {
    return [
      result(
        'state.database',
        'fail',
        'The state database does not read.',
        'Move state.db aside and run `prowlet start` to make a new one.',
      ),
    ]
  }
  if (openFailure === NEWER_SCHEMA_CODE) {
    return [
      result(
        'state.database',
        'fail',
        'The state database was written by a newer PRowlet.',
        'Update PRowlet.',
      ),
    ]
  }
  return []
}

/** The Node version, and a note on Linux, where the service file is generated but has never been run. */
export function platformChecks(setup: DoctorPorts['setup']): CheckResult[] {
  const out: CheckResult[] = [
    nodeIsNewEnough(setup.nodeVersion)
      ? result(
          'node.version',
          'ok',
          `Node ${setup.nodeVersion} is new enough (${NODE_MINIMUM} or newer is needed).`,
        )
      : result(
          'node.version',
          'fail',
          `Node ${setup.nodeVersion} is too old: PRowlet needs ${NODE_MINIMUM} or newer.`,
          'Install a current Node (from nodejs.org or Homebrew), then run `prowlet doctor` again.',
        ),
  ]
  if (setup.platform === 'linux') {
    out.push(
      result(
        'platform',
        'warn',
        'PRowlet is tested on macOS only; its Linux service file has never been run on a real machine.',
        'Use `prowlet run --once` from cron or a terminal if the service does not start, and expect rough edges.',
      ),
    )
  }
  return out
}

/** The login in `config.toml`'s `[github] account`; undefined when the file is missing, unreadable or invalid (a file with no account is invalid). */
async function pinnedAccount(ports: DoctorPorts): Promise<string | undefined> {
  try {
    const resolved = resolveConfigFile(ports.app, await ports.app.readConfig())
    return resolved?.ok === true ? resolved.config.github.account : undefined
  } catch {
    return undefined
  }
}

/** `[window] enabled` as config.toml says now; null when the file cannot be read or is invalid. */
async function windowEnabled(ports: DoctorPorts): Promise<boolean | null> {
  try {
    const resolved = resolveConfigFile(ports.app, await ports.app.readConfig())
    return resolved?.ok === true ? resolved.config.window.enabled : null
  } catch {
    return null
  }
}

/** The groups the checks run in, in the order their results are listed. */
export type DoctorStage = 'mac' | 'signIns' | 'service' | 'settings' | 'versions' | 'menubar'

/** Runs every check; `watch` hears each group start, and again with its results. */
export async function runDoctor(
  ports: DoctorPorts,
  store: StateView | null,
  openFailure: string | null = null,
  watch: (stage: DoctorStage, results?: readonly CheckResult[]) => void = () => undefined,
): Promise<CheckResult[]> {
  const all: CheckResult[] = []
  const stage = async (
    id: DoctorStage,
    checks: (() => Promise<CheckResult[]> | CheckResult[])[],
  ): Promise<void> => {
    watch(id)
    const found: CheckResult[] = []
    for (const check of checks) found.push(...(await check()))
    watch(id, found)
    all.push(...found)
  }
  watch('mac')
  const context = await checkContext(ports)
  await stage('mac', [() => platformChecks(ports.setup)])
  await stage('signIns', [async () => signInChecks(ports, context, await pinnedAccount(ports))])
  await stage('service', [
    async () => serviceChecks(ports, store, openFailure, await windowEnabled(ports)),
    () => stateDatabaseChecks(openFailure),
  ])
  await stage('settings', [
    () => fileChecks(ports, store),
    () => approvalChecks(ports),
    () => requestChecks(ports, store),
    () => ownPullChecks(ports, store),
    () => placesChecks(ports),
    () => lookupChecks(ports),
    async () => [await shimCheck(ports, context)],
    () => settingsChecks(ports.setup),
  ])
  await stage('versions', [
    () => versionChecks(ports, context),
    async () => [await leftoverCheck(ports)],
    async () => [await passNotesCheck(ports)],
  ])
  await stage('menubar', [() => menubarChecks(ports)])
  return all
}
