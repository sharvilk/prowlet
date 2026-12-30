// `prowlet doctor --share`: the same report made safe to paste into a public issue. The account, the repository
// names, paths, process ids and the computer's name are replaced by fixed words.
//
//   one line of the report ─► paths ─► PATH ─► the last look (core/lastLook.ts) ─► repository names ─► REPOSITORY ─► accounts and mail ─► ACCOUNT
//        ─► process ids ─► PID

import { lookAt } from './lastLook.js'
import { thisComputer } from './localFacts.js'

/** The names this installation knows: they may stand in a sentence with no mark around them. */
export type Known = { account: string | null; repos: readonly string[] }

// A rooted path, `~/...` or `$HOME/...`. A slash after a word, dot, colon or dash is part of something else.
const PATH = /(?<![\w.:/*-])(?:~|\$HOME)?(?:\/[^\s'"`<>()[\],;]+)+/g
const PULL = /(?<![\w./-])[\w.-]+\/[\w.*-]+#\d+/g
const AT_NAME = /(?<![\p{L}\p{N}_.+'’-])(?:[\p{L}\p{N}_.+'’-]+)?@[\p{L}\p{N}_.-]+/gu
const PID = /\b(pid|process(?: id)?)([ :=]+)\d+/gi

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function wordsOf(text: string, names: readonly string[], word: string): string {
  return names
    .filter((name) => name !== '')
    .sort((a, b) => b.length - a.length)
    .reduce(
      (out, name) =>
        out.replace(new RegExp(`(?<![\\w-])${escape(name)}(?![\\w-])`, 'gi'), () => word),
      text,
    )
}

export function shareable(text: string, known: Known): string {
  const owners = known.repos.map((repo) => repo.split('/')[0] ?? '')
  // paths first, then the last look while a computer's name is still whole, then the names known here
  let out = lookAt(text.replace(PATH, 'PATH')).text
  out = out.replace(PULL, 'PULL-REQUEST')
  out = wordsOf(out, known.repos, 'REPOSITORY')
  out = out.replace(AT_NAME, 'ACCOUNT')
  out = wordsOf(out, [known.account ?? '', thisComputer().user], 'ACCOUNT')
  out = wordsOf(out, owners, 'REPOSITORY')
  out = out.replace(PID, (_all, label: string, gap: string) => `${label}${gap}PID`)
  return out
    .replaceAll('REDACTED-computer-name', 'COMPUTER')
    .replace(/REDACTED-[a-z-]+/g, 'REMOVED')
}
