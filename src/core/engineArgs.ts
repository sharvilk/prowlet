// The exact `claude` argument vector for a review pass. The prompt is not in it: it goes in on
// standard input, so a large diff never meets the argument-size limit.

import { allowedName, lookupMcpConfig } from './lookups.js'
import type { PassLookups } from './lookups.js'
import { aliasesOf } from './pathAliases.js'
import { REVIEW_MODEL, isEffort } from './usage.js'
import type { Effort } from './usage.js'

export type EngineLimits = {
  /** Stop the pass once it has spent this much, in US dollars; null for no budget. */
  maxBudgetUsd: number | null
  /** The `Read(...)` deny rules of `readDenyRules`, sent as one inline `--settings` argument. */
  readDeny: readonly string[]
  /** The model to run on, passed as `--model`; null or absent leaves the owner's default. */
  model?: string | null
  /** How hard the model works on this run, passed as `--effort`, so the owner's own effort setting does not decide it. */
  effort: Effort
  /** The pass is given no tools at all: it answers from its prompt alone. */
  noTools?: boolean
  /** PRowlet's own lookup tools for this pass: the server and the tools it may call. Absent means no server. */
  lookups?: PassLookups
}

/** One home-folder path no review may read, and why it is on the list. A folder's path ends in a slash. */
export type HomeDeny = { path: string; kind: 'folder' | 'file'; why: string }

/**
 * What a review is never allowed to read, whatever the owner's own Claude settings allow. A rule on the
 * command line outranks every settings file, and a deny rule outranks every allow rule, so a wide `Read`
 * allow in the user's own settings cannot reopen these. `~` is the child's home folder (its HOME), so no entry
 * names a user. A folder entry covers everything under it; a file entry covers that one file.
 */
export const HOME_READ_DENY: readonly HomeDeny[] = [
  { path: '~/.ssh/', kind: 'folder', why: 'private keys, known hosts and the ssh config' },
  { path: '~/.aws/', kind: 'folder', why: 'AWS access keys and SSO token caches' },
  { path: '~/.config/gh/', kind: 'folder', why: "the GitHub CLI's stored login token" },
  { path: '~/.gnupg/', kind: 'folder', why: 'GPG private keys' },
  { path: '~/.netrc', kind: 'file', why: 'plain-text logins that curl and git read' },
  { path: '~/.git-credentials', kind: 'file', why: "git's plain-text credential store" },
  {
    path: '~/.config/git/credentials',
    kind: 'file',
    why: "git's credential store in its XDG location",
  },
  { path: '~/.npmrc', kind: 'file', why: 'package registry tokens' },
  { path: '~/.pypirc', kind: 'file', why: 'PyPI upload tokens' },
  { path: '~/.pgpass', kind: 'file', why: 'PostgreSQL passwords' },
  { path: '~/.cargo/credentials.toml', kind: 'file', why: 'crates.io publish token' },
  { path: '~/.gem/credentials', kind: 'file', why: 'RubyGems API key' },
  { path: '~/.terraform.d/credentials.tfrc.json', kind: 'file', why: 'Terraform Cloud tokens' },
  { path: '~/.docker/', kind: 'folder', why: 'registry logins in the docker config' },
  { path: '~/.kube/', kind: 'folder', why: 'cluster credentials' },
  { path: '~/.config/gcloud/', kind: 'folder', why: 'Google Cloud credentials and tokens' },
  { path: '~/.azure/', kind: 'folder', why: 'Azure CLI tokens' },
  { path: '~/.config/op/', kind: 'folder', why: '1Password CLI session data' },
  { path: '~/.password-store/', kind: 'folder', why: 'the `pass` password store' },
  {
    path: '~/.local/share/keyrings/',
    kind: 'folder',
    why: 'Linux keyring files (the keychain analogue)',
  },
  { path: '~/Library/Keychains/', kind: 'folder', why: 'the macOS keychain files' },
  { path: '~/.m2/settings.xml', kind: 'file', why: 'Maven repository logins' },
  {
    path: '~/.m2/settings-security.xml',
    kind: 'file',
    why: 'the Maven master password for those logins',
  },
  {
    path: '~/.gradle/gradle.properties',
    kind: 'file',
    why: 'Gradle publishing and repository credentials',
  },
  { path: '~/.nuget/NuGet/NuGet.Config', kind: 'file', why: 'NuGet feed logins' },
  {
    path: '~/.config/NuGet/NuGet.Config',
    kind: 'file',
    why: 'NuGet feed logins in their XDG location',
  },
  { path: '~/.composer/auth.json', kind: 'file', why: 'Composer registry tokens' },
  {
    path: '~/.config/composer/auth.json',
    kind: 'file',
    why: 'Composer registry tokens in their XDG location',
  },
  { path: '~/.bundle/config', kind: 'file', why: 'Bundler credentials for private gem sources' },
  { path: '~/.pip/pip.conf', kind: 'file', why: 'pip index URLs that can carry logins' },
  {
    path: '~/.config/pip/pip.conf',
    kind: 'file',
    why: 'pip index URLs that can carry logins, in their XDG location',
  },
  { path: '~/.yarnrc.yml', kind: 'file', why: 'Yarn registry tokens' },
  { path: '~/.yarnrc', kind: 'file', why: 'Yarn registry tokens' },
  { path: '~/.zsh_history', kind: 'file', why: 'shell history, which often holds typed secrets' },
  { path: '~/.bash_history', kind: 'file', why: 'shell history, which often holds typed secrets' },
  {
    path: '~/.local/share/fish/fish_history',
    kind: 'file',
    why: 'shell history, which often holds typed secrets',
  },
  {
    path: '~/.python_history',
    kind: 'file',
    why: 'interpreter history, which can hold typed secrets',
  },
  {
    path: '~/.node_repl_history',
    kind: 'file',
    why: 'interpreter history, which can hold typed secrets',
  },
  {
    path: '~/.claude/',
    kind: 'folder',
    // Read from the installed Claude Code's code, not measured: its permission check consults deny rules before its
    // own allowances. So this entry also (1) refuses a read-back of a Grep or Glob result that was too big and was
    // saved under this folder's tool-results (the model keeps a short preview and must search narrower), which would
    // otherwise be a successful read outside the checkout and trip the review, and (2) closes the task and team
    // folders of other sessions, which the permission mode would otherwise let a pass read.
    why: "Claude Code's own folder: the owner's transcripts of every session, their settings, and other sessions' task lists",
  },
  { path: '~/.claude.json', kind: 'file', why: "Claude Code's account and MCP server settings" },
  { path: '~/.zshrc', kind: 'file', why: 'shell start files often export tokens' },
  { path: '~/.zshrc.local', kind: 'file', why: 'shell start files often export tokens' },
  { path: '~/.zprofile', kind: 'file', why: 'shell start files often export tokens' },
  { path: '~/.zshenv', kind: 'file', why: 'shell start files often export tokens' },
  { path: '~/.bashrc', kind: 'file', why: 'shell start files often export tokens' },
  { path: '~/.bash_profile', kind: 'file', why: 'shell start files often export tokens' },
  { path: '~/.profile', kind: 'file', why: 'shell start files often export tokens' },
  { path: '~/.config/fish/', kind: 'folder', why: 'fish start files often export tokens' },
]

const ruleFor = (path: string, kind: HomeDeny['kind']): string =>
  kind === 'folder' ? `Read(${path}**)` : `Read(${path})`

const trimEnd = (path: string): string => path.replace(/\/+$/, '')

/** True when one of the two absolute paths is the other or lies inside it. */
const overlaps = (a: string, b: string): boolean => {
  const x = trimEnd(a)
  const y = trimEnd(b)
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)
}

/** True when one of the two absolute paths is the other or lies inside it, under any spelling of either. */
const overlapsAny = (a: string, b: readonly string[]): boolean =>
  aliasesOf(a).some((x) => b.some((y) => aliasesOf(y).some((z) => overlaps(x, z))))

/**
 * The deny rules for one pass: the `HOME_READ_DENY` list, PRowlet's own state folder (its database, its log and its
 * clones; and its real path too when the folder is a link), and the Claude config folder when `$CLAUDE_CONFIG_DIR`
 * moves it. An absolute path is written with the `//` prefix Claude Code uses for a path from the file system root
 * (a single `/` means the project root).
 *
 * A rule must never cover the review's checkout, or every review would fail. `checkout` is its path and every other
 * spelling known (its real path), and `/var`, `/tmp`, `/etc` count as their `/private` forms too. A home entry that
 * overlaps it is an error (the pass does not start); the state folder and the config folder are left out when they
 * overlap it (their rule would either cover the checkout or part of it).
 */
export function readDenyRules(input: {
  /** The child's home folder (its HOME); without one, only the absolute entries can be checked. */
  home?: string | undefined
  stateFolder?: string | undefined
  /** The state folder's real path, when it is not `stateFolder` itself. */
  stateFolderReal?: string | undefined
  claudeConfigDir?: string | undefined
  /** The folder the pass runs in, or every spelling of it. */
  checkout: string | readonly string[]
}): string[] {
  const checkout = typeof input.checkout === 'string' ? [input.checkout] : input.checkout
  const rules: string[] = []
  const home =
    input.home !== undefined && input.home.startsWith('/') ? trimEnd(input.home) : undefined
  for (const entry of HOME_READ_DENY) {
    if (home !== undefined && overlapsAny(`${home}${entry.path.slice(1)}`, checkout)) {
      throw new Error('a read deny rule would cover the review checkout')
    }
    rules.push(ruleFor(entry.path, entry.kind))
  }
  for (const folder of [input.stateFolder, input.stateFolderReal, input.claudeConfigDir]) {
    if (folder === undefined || !folder.startsWith('/') || trimEnd(folder) === '') continue
    if (overlapsAny(folder, checkout)) continue
    const rule = ruleFor(`/${trimEnd(folder)}/`, 'folder')
    if (!rules.includes(rule)) rules.push(rule)
  }
  return rules
}

/**
 * The one `--settings` value of a pass: the deny list, and the owner's hooks turned off, which would otherwise run
 * with the pull request's checkout as their working folder. A value on the command line outranks the user's settings;
 * hooks an organisation manages keep running.
 */
export function settingsJson(readDeny: readonly string[]): string {
  return JSON.stringify({ permissions: { deny: readDeny }, disableAllHooks: true })
}

/**
 * Print mode, nothing loaded from the project (only the user's own settings), one inline settings
 * argument that denies reads of their credential folders, no MCP server but PRowlet's own lookup server when a pass
 * is given lookups, only the three read-only tools and that server's,
 * anything else denied instead of asked, a spending cap only when there is a budget, a `--model` only when the
 * owner set one, and always an `--effort`. Output is a stream of JSON lines on standard output (`--verbose` is what `-p` needs to stream): the
 * tool calls as they happen, then the final result line.
 */
export function buildClaudeArgs(limits: EngineLimits): string[] {
  const budget = limits.maxBudgetUsd
  if (budget !== null && (!Number.isFinite(budget) || budget <= 0)) {
    throw new Error('the engine needs a budget above zero')
  }
  const model = limits.model ?? null
  if (model !== null && !REVIEW_MODEL.test(model)) {
    throw new Error(
      'the engine needs a model name of letters, digits, dots, dashes, underscores, colons and square brackets',
    )
  }
  if (!isEffort(limits.effort)) throw new Error('the engine needs a known effort level')
  const lookups = limits.noTools === true ? undefined : limits.lookups
  return [
    '-p',
    '--setting-sources',
    'user',
    '--settings',
    settingsJson(limits.readDeny),
    '--strict-mcp-config',
    '--mcp-config',
    lookups === undefined ? '{"mcpServers":{}}' : lookupMcpConfig(lookups),
    '--tools',
    limits.noTools === true ? '' : 'Read,Grep,Glob',
    ...(lookups === undefined ? [] : ['--allowedTools', lookups.tools.map(allowedName).join(',')]),
    '--permission-mode',
    'dontAsk',
    ...(budget === null ? [] : ['--max-budget-usd', String(budget)]),
    ...(model === null ? [] : ['--model', model]),
    '--effort',
    limits.effort,
    '--output-format',
    'stream-json',
    '--verbose',
  ]
}
