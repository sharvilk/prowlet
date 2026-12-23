// What the pass across the groups is told about each group, since it is given no diff: the declarations and
// exported names its changed, added and removed lines name, the functions its hunks sit in, and the files it
// renames. Read by code from the hunk headers and the `+` and `-` lines, so nothing a model says is in it.

import type { BigFile } from './bigFacts.js'
import type { BigPlan } from './bigPlan.js'

/** The most characters of names the pass across is given over all groups. */
export const DECLARATIONS_CHARS = 100_000

const WORD = '[A-Za-z_$][\\w$]*'
const DECLARATIONS: readonly RegExp[] = [
  new RegExp(
    `^\\s*(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:pub(?:\\([a-z]+\\))?\\s+)?(?:public\\s+|static\\s+)*(?:abstract\\s+)?(?:async\\s+)?(?:function\\s*\\*?|class|interface|type|enum|def|func(?:\\s*\\([^)]*\\))?|fn|struct|trait|message|service)\\s+(${WORD})`,
  ),
  new RegExp(`^(?:export\\s+(?:default\\s+)?)?(?:const|let|var)\\s+(${WORD})`),
  /^\s*(?:create|alter|drop|rename)\s+(?:or\s+replace\s+)?(?:table|view|index|type|function)\s+(?:if\s+(?:not\s+)?exists\s+)?[`"]?([\w.]+)/i,
]
const EXPORT_LIST = /^\s*export\s*(?:type\s*)?\{([^}]*)\}/

function namesOfLine(line: string): string[] {
  for (const pattern of DECLARATIONS) {
    const found = pattern.exec(line)
    if (found?.[1] !== undefined) return [found[1]]
  }
  const list = EXPORT_LIST.exec(line)?.[1]
  if (list === undefined) return []
  return list.split(',').flatMap(
    (one) =>
      one
        .trim()
        .split(/\s+as\s+/)
        .at(-1) || [],
  )
}

export type Declared = {
  file: string
  renamedFrom?: string
  added?: string[]
  removed?: string[]
  changed?: string[]
}

export function declarationsOf(file: BigFile): Declared | null {
  const added = new Set<string>()
  const removed = new Set<string>()
  const around = new Set<string>()
  let renamedFrom: string | undefined
  let inHunk = false
  for (const row of file.section.split('\n')) {
    const hunk = /^@@ [^@]*@@ ?(.*)$/.exec(row)
    if (hunk !== null) {
      inHunk = true
      for (const name of namesOfLine(hunk[1] ?? '')) around.add(name)
    } else if (row.startsWith('diff --git ')) inHunk = false
    else if (!inHunk && row.startsWith('rename from ')) renamedFrom = row.slice(12)
    else if (inHunk && row.startsWith('+')) {
      for (const name of namesOfLine(row.slice(1))) added.add(name)
    } else if (inHunk && row.startsWith('-')) {
      for (const name of namesOfLine(row.slice(1))) removed.add(name)
    }
  }
  const changed = [...added].filter((name) => removed.has(name))
  for (const name of changed) {
    added.delete(name)
    removed.delete(name)
  }
  for (const name of around) if (!added.has(name) && !removed.has(name)) changed.push(name)
  if (renamedFrom === undefined && added.size + removed.size + changed.length === 0) return null
  return {
    file: file.path,
    ...(renamedFrom === undefined ? {} : { renamedFrom }),
    ...(added.size === 0 ? {} : { added: [...added] }),
    ...(removed.size === 0 ? {} : { removed: [...removed] }),
    ...(changed.length === 0 ? {} : { changed: [...new Set(changed)] }),
  }
}

/** Each group's declarations, risk files first, until the size is met; the files left out are counted. */
export function declarations(plan: BigPlan): { groups: object[]; filesLeftOut: number } {
  const all = plan.groups.flatMap((group, at) => group.files.map((file) => ({ at, file })))
  const riskFirst = [
    ...all.filter(({ file }) => file.kind === 'sensitive'),
    ...all.filter(({ file }) => file.kind !== 'sensitive'),
  ]
  const kept = new Map<number, Declared[]>()
  let size = 0
  let filesLeftOut = 0
  for (const { at, file } of riskFirst) {
    const found = declarationsOf(file)
    if (found === null) continue
    const length = JSON.stringify(found).length
    if (size + length > DECLARATIONS_CHARS) {
      filesLeftOut++
      continue
    }
    size += length
    kept.set(at, [...(kept.get(at) ?? []), found])
  }
  return {
    groups: [...kept].map(([at, files]) => ({ group: plan.groups[at]!.name, files })),
    filesLeftOut,
  }
}
