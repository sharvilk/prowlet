// Which files of a big pull request are reviewed together. The diagnosis pass proposes; code decides:
//
//   facts ──► closer reads raised (never lowered) ──► full files into groups ──► risk groups first
//                                                 ──► lighter files into batches
//                                                 ──► skimmed files aside
//
// Every file ends in one group, or in several when its diff is larger than a pass takes (bigSplit.ts). A file
// the diagnosis forgot, or a diagnosis that failed or made no sense, falls back to grouping by folder. Small
// groups are joined in the diagnosis's order, so the number of groups is never more than grouping by folder
// would give plus two. Large files a tool says it generated are read after the others. Recorded data and other
// data that changed code names goes after the code and the tests; skimmed files the diagnosis asks to have read go
// last of all, in one part at most, and the rest stay skimmed.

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
  /**
   * Set on the plan of an earlier review (`planFrom`): its groups are final, so they are not joined or replaced by
   * folders again, and each names its files once for every piece it holds.
   */
  settled?: {
    byFolder: boolean
    /**
     * Tests, documents and skimmed files the plan was made without, and those whose diff had another size then
     * (`resized`): nobody has said how closely to read them.
     */
    unlooked: string[]
  }
}

/** The grouping a review of an earlier commit ended with, kept so that a new commit leaves files where they were. */
export type KeptPlan = {
  shape: Shape
  byFolder: boolean
  closer: string[]
  /** The groups of code, with one path for each piece of a file a group holds. */
  groups: { name: string; files: string[] }[]
  /** Every changed path there was when the diagnosis was asked. */
  seen: string[]
  /** The length of the diff of each test, document and skimmed file when the diagnosis was last asked about it. */
  sizes: [path: string, chars: number][]
}

export type BigGroup = {
  name: string
  files: BigFile[]
  /** Recorded data that is read after all: it goes after the code and the tests. */
  data?: true
}

export type BigPlan = {
  shape: Shape
  /** The diagnosis was not used: the files are grouped by folder. */
  byFolder: boolean
  groups: BigGroup[]
  lighter: BigFile[][]
  skimmed: BigFile[]
}

const SHAPE_WORDS: Readonly<Record<Shape, string>> = {
  parts: 'a change in several parts',
  mostly_data: 'mostly recorded data',
  removal: 'mostly a removal',
  mechanical: 'one mechanical change in many places',
}

/** What the diagnosis made of a large pull request, in words; `shape` may come from a stored record. */
export function shapeSentence(shape: string, byFolder: boolean): string {
  if (byFolder) return 'no plan could be made, so it was grouped by folder'
  const known = SHAPES.find((one) => one === shape)
  return `planned as ${SHAPE_WORDS[known ?? 'parts']}`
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

/** The skimmed files the diagnosis asked for that fit one part, in its order. */
function raisedData(files: readonly BigFile[], closer: readonly string[]): BigFile[] {
  const skimmed = new Map(
    files.filter((file) => file.level === 'skimmed').map((file) => [file.path, file]),
  )
  const taken: BigFile[] = []
  for (const path of new Set(closer)) {
    const file = skimmed.get(path)
    if (file === undefined || taken.length >= GROUP_FILES) continue
    if (charsOf(taken) + file.section.length <= GROUP_CHARS) {
      taken.push({ ...file, level: 'full' })
    }
  }
  return taken
}

/** A file's diff length as it is compared: the last file of a diff carries the newline the diff ends with. */
const lengthOf = (file: BigFile): number => file.section.replace(/\n$/, '').length

const sizesOf = (files: readonly BigFile[]): KeptPlan['sizes'] =>
  files.filter((file) => file.level !== 'full').map((file) => [file.path, lengthOf(file)])

/**
 * Whether a file's diff has another size than the plan was made for. Recorded data only gets a glance, so any change
 * counts; a test or a document is read, so it counts once it is more than twice as long, or less than half.
 */
function resized(file: BigFile, was: number | undefined): boolean {
  const now = lengthOf(file)
  if (was === undefined || file.level === 'skimmed') return now !== was
  return now > 2 * was || 2 * now < was
}

const keptSizes = (value: unknown): KeptPlan['sizes'] =>
  Array.isArray(value)
    ? (value as unknown[]).flatMap((one): KeptPlan['sizes'] =>
        Array.isArray(one) && typeof one[0] === 'string' && typeof one[1] === 'number'
          ? [[one[0], one[1]]]
          : [],
      )
    : []

export function keptPlanOf(
  plan: BigPlan,
  closer: readonly string[],
  files: readonly BigFile[],
): KeptPlan {
  return {
    shape: plan.shape,
    byFolder: plan.byFolder,
    closer: [...closer],
    groups: plan.groups
      .filter((group) => group.data !== true)
      .map((group) => ({ name: group.name, files: group.files.map((file) => file.path) })),
    seen: files.map((file) => file.path),
    sizes: sizesOf(files),
  }
}

/**
 * The kept plan as a diagnosis for these files, or null when the diagnosis is to be asked again: the text is not a
 * kept plan, more than a quarter of the files to group are new to it, or none of the files it grouped is left.
 */
export function planFrom(text: string, files: readonly BigFile[]): Diagnosis | null {
  const read = readJson(text, (value) => isRecord(value) && Array.isArray(value['groups']))
  if (!read.ok || !isRecord(read.value)) return null
  const value = read.value as Record<string, unknown>
  const diagnosis = parseDiagnosis(text)
  const { byFolder, seen } = value
  if (diagnosis === null || typeof byFolder !== 'boolean' || !Array.isArray(seen)) return null
  const closer = new Set(diagnosis.closer)
  const toGroup = files.filter(
    (file) =>
      file.named !== true &&
      (file.level === 'full' || (file.level === 'lighter' && closer.has(file.path))),
  )
  const known = new Set(strings(seen))
  if (toGroup.filter((file) => !known.has(file.path)).length * 4 > toGroup.length) return null
  const grouped = new Set(diagnosis.groups.flatMap((group) => group.files))
  if (grouped.size > 0 && !toGroup.some((file) => grouped.has(file.path))) return null
  const sizes = new Map(keptSizes(value['sizes']))
  // A file already asked for is read closely whatever its size; any other is judged by it.
  const unlooked = files.filter(
    (file) =>
      file.level !== 'full' &&
      (!known.has(file.path) || (!closer.has(file.path) && resized(file, sizes.get(file.path)))),
  )
  return { ...diagnosis, settled: { byFolder, unlooked: unlooked.map((file) => file.path) } }
}

/** A kept plan's text after the diagnosis was asked about `files`: its groups stay as they are. */
export function lookedAt(
  text: string,
  closer: readonly string[],
  files: readonly BigFile[],
): string {
  const plan = JSON.parse(text) as KeptPlan
  const seen = [...new Set([...plan.seen, ...files.map((file) => file.path)])]
  const sizes = [...new Map([...keptSizes(plan.sizes), ...sizesOf(files)])]
  return JSON.stringify({ ...plan, closer, seen, sizes })
}

export function planBig(files: readonly BigFile[], diagnosis: Diagnosis | null): BigPlan {
  const closer = new Set(diagnosis?.closer ?? [])
  const data = raisedData(files, diagnosis?.closer ?? [])
  const asData = new Set(data.map((file) => file.path))
  const raised = files.flatMap((file): BigFile[] => {
    if (asData.has(file.path)) return []
    // A test or document may be asked for too; a skimmed file that did not fit stays skimmed.
    return [file.level === 'lighter' && closer.has(file.path) ? { ...file, level: 'full' } : file]
  })
  const full = raised
    .filter((file) => file.level === 'full' && file.named !== true)
    .flatMap((file) => piecesOf(file, GROUP_CHARS))
  const named = inRuns(
    raised.filter((file) => file.named === true).flatMap((file) => piecesOf(file, GROUP_CHARS)),
  )
  const last = full.filter((file) => file.generatedLarge === true && file.kind !== 'sensitive')
  const first = full.filter((file) => !last.includes(file))
  const left = new Map<string, BigFile[]>()
  for (const file of first) left.set(file.path, [...(left.get(file.path) ?? []), file])
  const settled = diagnosis?.settled
  /** How many more times a kept plan names each path: once for each piece. */
  const listings = new Map<string, number>()
  for (const path of settled === undefined
    ? []
    : (diagnosis?.groups ?? []).flatMap((g) => g.files)) {
    listings.set(path, (listings.get(path) ?? 0) + 1)
  }
  /** A group's pieces of a file: all that are left, or one while a kept plan names the file again later. */
  const take = (path: string): BigFile[] => {
    const pieces = left.get(path) ?? []
    const later = (listings.get(path) ?? 1) - 1
    listings.set(path, later)
    if (later > 0) {
      left.set(path, pieces.slice(1))
      return pieces.slice(0, 1)
    }
    left.delete(path)
    return pieces
  }
  const proposed: BigGroup[] = []
  for (const group of diagnosis?.groups ?? []) {
    const own = group.files.flatMap(take)
    const runs = inRuns(own)
    runs.forEach((run, i) => {
      const name = runs.length === 1 ? group.name : `${group.name} (${i + 1})`
      proposed.push({ name, files: run })
    })
  }
  const unnamed = byFolder([...left.values()].flat())
  const generated = byFolder(last)
  // A kept plan's groups stay as they are: only the files it has not placed are joined, among themselves.
  let groups =
    settled === undefined
      ? [...joinSmall([...proposed, ...unnamed]), ...generated]
      : [...proposed, ...joinSmall(unnamed), ...generated]
  // However the diagnosis cut it, there are never many more groups than folders alone would give.
  const tooMany = settled === undefined && groups.length > byFolder(full).length + 2
  if (tooMany) groups = [...byFolder(first), ...generated]
  const inOrder = [
    ...groups.filter((group) => !generated.includes(group)),
    ...groups.filter((group) => generated.includes(group)),
  ]
  return {
    shape: diagnosis?.shape ?? 'parts',
    byFolder: diagnosis === null || tooMany || settled?.byFolder === true,
    groups: [
      ...inOrder.filter(risky),
      ...inOrder.filter((group) => !risky(group)),
      ...named.map((files, i) => ({
        name:
          named.length === 1
            ? 'recorded data the change names'
            : `recorded data the change names (${i + 1})`,
        files,
        data: true as const,
      })),
      ...(data.length === 0
        ? []
        : [{ name: 'recorded data the plan asked for', files: data, data: true as const }]),
    ],
    lighter: inRuns(
      raised
        .filter((file) => file.level === 'lighter')
        .sort((a, b) => Number(a.generatedLarge ?? false) - Number(b.generatedLarge ?? false))
        .flatMap((file) => piecesOf(file, GROUP_CHARS)),
    ),
    skimmed: raised.filter((file) => file.level === 'skimmed'),
  }
}
