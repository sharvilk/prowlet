// A file whose part of the diff is larger than one pass takes is cut into pieces that each carry the file's
// header and whole hunks, or, for a hunk too large on its own, a run of its lines under a header of their own.
// Every line of the diff is in one piece, the removed ones included, so a later pass is shown what the first one
// could not hold. Only a single line longer than a piece is cut, and that piece says so.

import type { BigFile } from './bigFacts.js'

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/

/** The hunks of one section, each with the header rows that came before it in its own `diff --git` block. */
function hunksOf(section: string): { head: string[]; rows: string[] }[] {
  const out: { head: string[]; rows: string[] }[] = []
  let head: string[] = []
  let current: string[] | null = null
  for (const row of section.split('\n')) {
    if (row.startsWith('diff --git ')) {
      head = [row]
      current = null
    } else if (row.startsWith('@@ ')) {
      current = [row]
      out.push({ head, rows: current })
    } else if (current === null) head.push(row)
    else current.push(row)
  }
  return out
}

/** A hunk cut into runs of at most `room` characters, each under a header with its own line numbers. */
function cutHunk(rows: readonly string[], room: number): { rows: string[]; cut: boolean }[] {
  const header = HUNK.exec(rows[0] ?? '')
  if (header === null) return [{ rows: [...rows], cut: false }]
  let oldNo = Number(header[1])
  let newNo = Number(header[2])
  const out: { rows: string[]; cut: boolean }[] = []
  let body: string[] = []
  let size = 0
  let cut = false
  let from = { oldNo, newNo }
  const close = (): void => {
    if (body.length === 0) return
    const old = body.filter((r) => r.startsWith('-') || r.startsWith(' ')).length
    const now = body.filter((r) => r.startsWith('+') || r.startsWith(' ')).length
    out.push({
      rows: [`@@ -${from.oldNo},${old} +${from.newNo},${now} @@${header[3] ?? ''}`, ...body],
      cut,
    })
    body = []
    size = 0
    cut = false
    from = { oldNo, newNo }
  }
  for (const whole of rows.slice(1)) {
    const row = whole.length < room ? whole : whole.slice(0, room - 1)
    if (size + row.length + 1 > room) close()
    body.push(row)
    size += row.length + 1
    if (row !== whole) cut = true
    if (row.startsWith('-') || row.startsWith(' ')) oldNo++
    if (row.startsWith('+') || row.startsWith(' ')) newNo++
  }
  close()
  return out
}

/** The file as one piece, or as several that each hold at most `most` characters of diff. */
export function piecesOf(file: BigFile, most: number): BigFile[] {
  if (file.section.length <= most) return [file]
  const hunks = hunksOf(file.section)
  if (hunks.length === 0) return [{ ...file, section: file.section.slice(0, most), cut: true }]
  const pieces: { text: string[]; size: number; cut: boolean; head: string[] | null }[] = []
  const lengthOf = (rows: readonly string[]): number => rows.reduce((n, r) => n + r.length + 1, 0)
  for (const { head, rows } of hunks) {
    const room = Math.max(1_000, most - lengthOf(head))
    const parts = lengthOf(rows) <= room ? [{ rows, cut: false }] : cutHunk(rows, room - 100)
    for (const part of parts) {
      const last = pieces.at(-1)
      const needs = lengthOf(part.rows) + (last?.head === head ? 0 : lengthOf(head))
      if (last !== undefined && last.size + needs <= most) {
        if (last.head !== head) last.text.push(...head)
        last.text.push(...part.rows)
        last.size += needs
        last.head = head
        last.cut ||= part.cut
      } else {
        pieces.push({
          text: [...head, ...part.rows],
          size: lengthOf(head) + lengthOf(part.rows),
          cut: part.cut,
          head,
        })
      }
    }
  }
  return pieces.map((piece) => ({
    ...file,
    section: piece.text.join('\n'),
    ...(piece.cut ? { cut: true } : {}),
  }))
}
