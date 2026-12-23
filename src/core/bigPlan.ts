// Which files of a big pull request are reviewed together. The diagnosis pass proposes; code decides:
//
//   facts ──► closer reads raised (never lowered) ──► full files into groups ──► risk groups first
//                                                 ──► lighter files into batches
//                                                 ──► skimmed files aside
//
// Every file ends in exactly one place. A file the diagnosis forgot, or a diagnosis that failed or made no sense,
// falls back to grouping by folder; a group larger than a pass can take is split.

import { LEVELS } from './bigFacts.js'
import type { BigFile } from './bigFacts.js'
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

/** A group with a file of the risk list is read before one without: the money may run out. */
const risky = (group: BigGroup): boolean => group.files.some((file) => file.kind === 'sensitive')

export function planBig(files: readonly BigFile[], diagnosis: Diagnosis | null): BigPlan {
  const closer = new Set(diagnosis?.closer ?? [])
  const raised = files.map((file): BigFile =>
    closer.has(file.path) ? { ...file, level: LEVELS[LEVELS.length - 1]! } : file,
  )
  const left = new Map(raised.filter((file) => file.level === 'full').map((f) => [f.path, f]))
  const groups: BigGroup[] = []
  for (const proposed of diagnosis?.groups ?? []) {
    const own: BigFile[] = []
    for (const path of proposed.files) {
      const file = left.get(path)
      if (file === undefined) continue
      left.delete(path)
      own.push(file)
    }
    const runs = inRuns(own)
    runs.forEach((run, i) => {
      const name = runs.length === 1 ? proposed.name : `${proposed.name} (${i + 1})`
      groups.push({ name, files: run })
    })
  }
  groups.push(...byFolder([...left.values()]))
  return {
    shape: diagnosis?.shape ?? 'parts',
    groups: [...groups.filter(risky), ...groups.filter((group) => !risky(group))],
    lighter: inRuns(raised.filter((file) => file.level === 'lighter')),
    skimmed: raised.filter((file) => file.level === 'skimmed'),
  }
}
