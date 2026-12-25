// The text of `config.toml` as `init` writes and edits it.
//
//   a new file   newConfigText ─► [watch] [schedule] [notify] [github] (the pinned account) [repos."o/n"]… (comments none)
//   an old file  describeChanges ─► what would change, in words (never the webhook address)
//                applyEdits ─► the same text with only those lines changed: comments, [skip],
//                              [schedule] and every other table stay byte for byte
//
// An edit is checked by reading the result back with the strict reader; one that would not read
// is refused and the file stays as it was.

import { resolveUnpinnedConfig } from './config.js'
import type { UnpinnedConfig } from './config.js'
import { parseRepoReference } from './github-ref.js'
import { PATTERN } from './watch-scope.js'

const listed = (text: string): string[] =>
  text
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')

/** One list entry: `owner/*`, or a repository in any form `parseRepoReference` reads, as a lower-case pattern. */
function entryPattern(entry: string): string | null {
  const lower = entry.toLowerCase()
  if (PATTERN.test(lower) && lower.endsWith('/*')) return lower
  const result = parseRepoReference(entry)
  return result.ok ? result.repo : null
}

/**
 * `a/b, c/*, https://github.com/d/e.git` as lower-case patterns in order, without repeats; null when anything is
 * malformed or nothing is listed.
 */
export function parseRepoList(text: string): string[] | null {
  const entries = listed(text).map(entryPattern)
  if (entries.length === 0 || entries.some((entry) => entry === null)) return null
  return [...new Set(entries as string[])]
}

/** Why a list that does not read was refused, when that is a pull request link or another host; else null. */
export function listRefusal(text: string): 'pull' | 'host' | null {
  const reasons = listed(text).map((entry) => {
    const result = parseRepoReference(entry)
    return result.ok ? null : result.why
  })
  if (reasons.includes('pull')) return 'pull'
  return reasons.includes('host') ? 'host' : null
}

const quote = (text: string): string => JSON.stringify(text)

export function newConfigText(input: {
  repos: readonly string[]
  webhook: string
  macos: boolean
  /** The login to pin, written as `[github] account`. */
  account: string
  /** The owner said yes to having their own pull requests reviewed. */
  ownPrivate?: boolean
}): string {
  return [
    '# PRowlet settings, written by `prowlet init`. A key that is not here has its default.',
    '[watch]',
    'allow = "list"',
    ...(input.ownPrivate === true ? ['own_pull_requests = "private"'] : []),
    '',
    '[schedule]',
    'wait_for_interactive = false',
    '',
    '[notify]',
    `macos = ${input.macos}`,
    `webhook = ${quote(input.webhook)}`,
    '',
    '[github]',
    `account = ${quote(input.account)}`,
    ...input.repos.flatMap((repo) => ['', `[repos.${quote(repo)}]`]),
    '',
  ].join('\n')
}

export type Wanted = {
  repos?: readonly string[] | undefined
  webhook?: string | undefined
  /** The login to pin. */
  account?: string | undefined
  /** Set `[watch] own_pull_requests = "private"`; asked for by a question of its own, so `describeChanges` has no line. */
  ownPrivate?: boolean
}

const sameAccount = (have: string | null, want: string): boolean =>
  have !== null && have.toLowerCase() === want.toLowerCase()

const same = (a: readonly string[], b: readonly string[]): boolean => {
  const left = [...a].sort()
  const right = [...b].sort()
  return left.length === right.length && left.every((value, i) => value === right[i])
}

/** One sentence per difference between the file and what was asked for; empty when none. */
export function describeChanges(current: UnpinnedConfig, wanted: Wanted): string[] {
  const lines: string[] = []
  const have = current.watch.repos.map((r) => r.pattern)
  if (wanted.repos !== undefined && (current.watch.allow === 'all' || !same(have, wanted.repos))) {
    const before =
      current.watch.allow === 'all'
        ? 'every repository'
        : have.length === 0
          ? 'none'
          : have.join(', ')
    lines.push(`allow-list: ${before} -> ${wanted.repos.join(', ')}`)
  }
  if (wanted.webhook !== undefined && wanted.webhook !== current.notify.webhook) {
    const before = current.notify.webhook === '' ? 'none' : 'set'
    const after = wanted.webhook === '' ? 'none' : current.notify.webhook === '' ? 'set' : 'changed'
    lines.push(`webhook: ${before} -> ${after}`)
  }
  if (wanted.account !== undefined && !sameAccount(current.github.account, wanted.account)) {
    const before = current.github.account === null ? 'none' : `@${current.github.account}`
    lines.push(`GitHub account: ${before} -> @${wanted.account}`)
  }
  return lines
}

type Block = { header: string | null; lines: string[] }

const HEADER = /^\s*\[\s*([^[\]]+?)\s*\]\s*(#.*)?$/
const REPO_HEADER = /^repos\s*\.\s*"([^"]+)"$/

function blocksOf(text: string): Block[] {
  const blocks: Block[] = [{ header: null, lines: [] }]
  for (const line of text.split('\n')) {
    const m = HEADER.exec(line)
    if (m === null) blocks[blocks.length - 1]?.lines.push(line)
    else blocks.push({ header: m[1] as string, lines: [line] })
  }
  return blocks
}

function setKey(blocks: Block[], table: string, key: string, value: string): void {
  const block = blocks.find((b) => b.header === table)
  const line = `${key} = ${value}`
  if (block === undefined) {
    blocks.push({ header: table, lines: [`[${table}]`, line, ''] })
    return
  }
  const own = new RegExp(`^\\s*${key}\\s*=`)
  const at = block.lines.findIndex((l, i) => i > 0 && own.test(l))
  if (at >= 0) {
    const comment = new RegExp(
      `^\\s*${key}\\s*=\\s*(?:"(?:[^"\\\\]|\\\\.)*"|'[^']*')(\\s*#.*)$`,
    ).exec(block.lines[at] as string)?.[1]
    block.lines[at] = `${line}${comment ?? ''}`
  } else block.lines.splice(1, 0, line)
}

/**
 * The file's text with the allow-list, the webhook and the pinned account set as asked, or null when the result would
 * not read back as a valid configuration (a file with no account still reads here: `init` always asks for one). Repository tables that stay keep their own settings.
 */
export function applyEdits(text: string, wanted: Wanted, timeZone: string): string | null {
  const blocks = blocksOf(text)
  if (wanted.repos !== undefined) {
    const keep = new Set(wanted.repos)
    const present = new Set<string>()
    for (let i = blocks.length - 1; i >= 1; i--) {
      const m = REPO_HEADER.exec((blocks[i] as Block).header ?? '')
      if (m === null) continue
      const pattern = (m[1] as string).toLowerCase()
      if (keep.has(pattern)) present.add(pattern)
      else blocks.splice(i, 1)
    }
    setKey(blocks, 'watch', 'allow', quote('list'))
    for (const repo of wanted.repos) {
      if (present.has(repo)) continue
      blocks.push({ header: `repos.${quote(repo)}`, lines: [`[repos.${quote(repo)}]`, ''] })
    }
  }
  if (wanted.webhook !== undefined) setKey(blocks, 'notify', 'webhook', quote(wanted.webhook))
  if (wanted.account !== undefined) setKey(blocks, 'github', 'account', quote(wanted.account))
  if (wanted.ownPrivate === true) setKey(blocks, 'watch', 'own_pull_requests', quote('private'))
  const edited = blocks.flatMap((b) => b.lines).join('\n')
  return resolveUnpinnedConfig(edited, timeZone).ok ? edited : null
}
