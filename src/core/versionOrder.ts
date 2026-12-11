// PRowlet's version strings (`0.1.0-beta.12`, `1.2.3`) put in order the way semantic versioning does: the numbers
// first, then a version with a pre-release part comes before the same numbers without one, and pre-release parts
// compare piece by piece (numbers as numbers, and a number before a word).

const VERSION =
  /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z-]{1,40}(?:\.[0-9A-Za-z-]{1,40}){0,9}))?$/

type Parsed = { numbers: [number, number, number]; pre: string[] }

function parse(text: string): Parsed | null {
  const m = VERSION.exec(text)
  if (m === null) return null
  return {
    numbers: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] === undefined ? [] : m[4].split('.'),
  }
}

/** Whether the text is a version this module can order. */
export const isVersion = (text: string): boolean => parse(text) !== null

/** Negative when `a` is older than `b`, positive when newer, 0 when equal; null when either is not a version. */
export function compareVersions(a: string, b: string): number | null {
  const x = parse(a)
  const y = parse(b)
  if (x === null || y === null) return null
  for (let i = 0; i < 3; i++) {
    const d = (x.numbers[i] as number) - (y.numbers[i] as number)
    if (d !== 0) return d
  }
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i] as string
    const q = y.pre[i] as string
    const pn = /^\d+$/.test(p)
    const qn = /^\d+$/.test(q)
    if (pn && qn) {
      if (Number(p) !== Number(q)) return Number(p) - Number(q)
    } else if (pn !== qn) return pn ? -1 : 1
    else if (p !== q) return p < q ? -1 : 1
  }
  return x.pre.length - y.pre.length
}
