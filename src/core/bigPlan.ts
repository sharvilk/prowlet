// Which files of a big pull request are reviewed together. The diagnosis pass proposes; code decides:
//
//   facts ──► closer reads raised (never lowered) ──► full files into groups ──► risk groups first
//                                                 ──► lighter files into batches
//                                                 ──► skimmed files aside
//
// Every file ends in one group, or in several when its diff is larger than a pass takes (bigSplit.ts). A file
// the diagnosis forgot, or a diagnosis that failed or made no sense, falls back to grouping by folder. Small
// groups are joined in the diagnosis's order, so the number of groups is never more than grouping by folder
// would give plus two. Large files a tool says it generated are read after the others.

import { LEVELS } from './bigFacts.js'
import type { BigFile } from './bigFacts.js'
import { piecesOf } from './bigSplit.js'
import { isRecord } from './jsonShape.js'
import { readJson } from './passOutput.js'

/** The most diff characters one finder pass is given, and the most files. */
export const GROUP_CHARS = 200_000
export const GROUP_FILES = 60
const NAME_CHARS = 80

export const SHAPES = ['parts', 'mostly_data', 'removal', 'mechanical'] as const
export type Shape = (typeof SHAPES)[number]

export type Diagnosis = {
  shape: Shape
  groups: { name: string; files: string[] }[]
  /** Files to read more closely than code would. */
  closer: string[]
}

export type BigGroup = { name: string; files: BigFile[] }

export type BigPlan = {
  shape: Shape
  groups: BigGroup[]
  lighter: BigFile[][]
  skimmed: BigFile[]
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : []

/** The diagnosis answer, or null when it is not one. */
export function parseDiagnosis(text: string): Diagnosis | null {
  const read = readJson(text, (value) => isRecord(value) && Array.isArray(value['groups']))
  if (!read.ok || !isRecord(read.value) || !Array.isArray(read.value['groups'])) return null
  const shape = SHAPES.find((one) => one === (read.value as Record<string, unknown>)['shape'])
  const groups = (read.value['groups'] as unknown[]).flatMap((group) =>
    isRecord(group) && typeof group['name'] === 'string'
      ? [{ name: group['name'].slice(0, NAME_CHARS), files: strings(group['files']) }]
      : [],
  )
  return { shape: shape ?? 'parts', groups, closer: strings(read.value['closer']) }
}

const folderOf = (path: string): string => path.split('/').slice(0, -1).slice(0, 2).join('/') || '.'

/** Cut a list into runs no larger than a pass takes. */
function inRuns(files: readonly BigFile[]): BigFile[][] {
  const runs: BigFile[][] = []
  let run: BigFile[] = []
  let chars = 0
  for (const file of files) {
    if (
      run.length > 0 &&
      (chars + file.section.length > GROUP_CHARS || run.length >= GROUP_FILES)
    ) {
      runs.push(run)
      run = []
      chars = 0
    }
    run.push(file)
    chars += file.section.length
  }
  if (run.length > 0) runs.push(run)
  return runs
}

/** By folder, small neighbouring folders together. */
function byFolder(files: readonly BigFile[]): BigGroup[] {
  const sorted = [...files].sort(
    (a, b) => folderOf(a.path).localeCompare(folderOf(b.path)) || a.path.localeCompare(b.path),
  )
  return inRuns(sorted).map((run) => ({
    name: [...new Set(run.map((file) => folderOf(file.path)))].slice(0, 3).join(', '),
    files: run,
  }))
}

const charsOf = (files: readonly BigFile[]): number =>
  files.reduce((n, file) => n + file.section.length, 0)

/** Neighbouring groups are joined while the first is under half full and the two fit one pass. */
function joinSmall(groups: readonly BigGroup[]): BigGroup[] {
  const out: BigGroup[] = []
  for (const group of groups) {
    const last = out.at(-1)
    if (
      last !== undefined &&
      charsOf(last.files) < GROUP_CHARS / 2 &&
      last.files.length < GROUP_FILES / 2 &&
      charsOf(last.files) + charsOf(group.files) <= GROUP_CHARS &&
      last.files.length + group.files.length <= GROUP_FILES
    ) {
      last.files.push(...group.files)
      last.name = `${last.name}, ${group.name}`.slice(0, NAME_CHARS)
    } else out.push({ name: group.name, files: [...group.files] })
  }
  return out
}

/** A group with a file of the risk list is read before one without: the money may run out. */
const risky = (group: BigGroup): boolean => group.files.some((file) => file.kind === 'sensitive')

export function planBig(files: readonly BigFile[], diagnosis: Diagnosis | null): BigPlan {
  const closer = new Set(diagnosis?.closer ?? [])
  const raised = files.map((file): BigFile =>
    closer.has(file.path) ? { ...file, level: LEVELS[LEVELS.length - 1]! } : file,
  )
  const full = raised
    .filter((file) => file.level === 'full')
    .flatMap((file) => piecesOf(file, GROUP_CHARS))
  const last = full.filter((file) => file.generatedLarge === true && file.kind !== 'sensitive')
  const first = full.filter((file) => !last.includes(file))
  const left = new Map<string, BigFile[]>()
  for (const file of first) left.set(file.path, [...(left.get(file.path) ?? []), file])
  const proposed: BigGroup[] = []
  for (const group of diagnosis?.groups ?? []) {
    const own: BigFile[] = []
    for (const path of group.files) {
      own.push(...(left.get(path) ?? []))
      left.delete(path)
    }
    const runs = inRuns(own)
    runs.forEach((run, i) => {
      const name = runs.length === 1 ? group.name : `${group.name} (${i + 1})`
      proposed.push({ name, files: run })
    })
  }
  proposed.push(...byFolder([...left.values()].flat()))
  const generated = byFolder(last)
  let groups = [...joinSmall(proposed), ...generated]
  // However the diagnosis cut it, there are never many more groups than folders alone would give.
  if (groups.length > byFolder(full).length + 2) groups = [...byFolder(first), ...generated]
  const inOrder = [
    ...groups.filter((group) => !generated.includes(group)),
    ...groups.filter((group) => generated.includes(group)),
  ]
  return {
    shape: diagnosis?.shape ?? 'parts',
    groups: [...inOrder.filter(risky), ...inOrder.filter((group) => !risky(group))],
    lighter: inRuns(
      raised
        .filter((file) => file.level === 'lighter')
        .sort((a, b) => Number(a.generatedLarge ?? false) - Number(b.generatedLarge ?? false))
        .flatMap((file) => piecesOf(file, GROUP_CHARS)),
    ),
    skimmed: raised.filter((file) => file.level === 'skimmed'),
  }
}
