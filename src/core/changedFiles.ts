// The changed files of a unified diff, in the shape the publication policy reads: the new path, the
// old path of a rename, and the added and removed lines of each file (each still starting with `+` or
// `-`). Paths come from `parseDiff`, so they match the ones the findings were anchored on.
//
//   diff ──► split at each `diff --git` line ──► parseDiff on the section (its path) ──► the section's changed lines
//
// A line that starts with `diff --git ` is never inside a hunk (a hunk's lines start with a space, `+`,
// `-` or a backslash), so the split cannot cut a hunk. Where the lines of a file cannot be told (a diff
// with no `diff --git` lines, a section no path could be read from), `changedLines` is null, which
// the policy reads as "not known", never as "no changes".

import { parseDiff } from './diffParse.js'
import type { ChangedFile } from './publication-types.js'

const GIT_HEADER = 'diff --git '
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/

/** The added and removed lines of one section's hunks; the hunk headers' counts say where each ends. */
function changedLinesOf(section: readonly string[]): string[] {
  const out: string[] = []
  let i = 0
  while (i < section.length) {
    const hunk = HUNK.exec(section[i] ?? '')
    i++
    if (hunk === null) continue
    let oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1])
    let newLeft = hunk[2] === undefined ? 1 : Number(hunk[2])
    while ((oldLeft > 0 || newLeft > 0) && i < section.length) {
      const row = section[i] ?? ''
      const tag = row.charAt(0)
      if (tag === '\\') {
        i++
        continue
      }
      if (tag === '+') {
        newLeft--
        out.push(row)
      } else if (tag === '-') {
        oldLeft--
        out.push(row)
      } else if (tag === ' ' || row === '') {
        oldLeft--
        newLeft--
      } else break
      i++
    }
  }
  return out
}

export function changedFilesOf(diff: string): ChangedFile[] {
  const rows = diff.replace(/\r\n/g, '\n').split('\n')
  const parsed = parseDiff(diff).files
  const sections: string[][] = []
  for (const row of rows) {
    if (row.startsWith(GIT_HEADER)) sections.push([row])
    else sections.at(-1)?.push(row)
  }
  if (sections.length === 0) {
    return parsed.map((f) => ({
      path: f.path,
      oldPath: f.oldPath,
      changedLines: null,
      modes: f.modes,
    }))
  }
  const lines = new Map<string, string[]>()
  for (const section of sections) {
    const file = parseDiff(section.join('\n')).files[0]
    if (file === undefined) continue
    lines.set(file.path, [...(lines.get(file.path) ?? []), ...changedLinesOf(section)])
  }
  return parsed.map((f) => ({
    path: f.path,
    oldPath: f.oldPath,
    changedLines: lines.get(f.path) ?? null,
    modes: f.modes,
  }))
}
