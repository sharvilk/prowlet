/**
 * Every colour a text or a meaningful mark is drawn in can be read on every surface it may stand on: the colours and
 * the surfaces come from the style sheets themselves, so a new colour or a changed token is measured without a list to
 * keep. Text needs 4.5:1, a mark that carries meaning 3:1.
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { pageCss } from './pageCss.js'

type Rgb = [number, number, number]
type Paint = { rgb: Rgb; alpha: number }

const css = pageCss(join(process.cwd(), 'src', 'window')).replace(/\/\*[\s\S]*?\*\//g, '')

const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => {
  const declared = new Map<string, string>()
  for (const line of (match[2] ?? '').split(';')) {
    const at = line.indexOf(':')
    if (at > 0)
      declared.set(
        line.slice(0, at).trim(),
        line
          .slice(at + 1)
          .replace(/\s+/g, ' ')
          .trim(),
      )
  }
  return { selector: (match[1] ?? '').replace(/\s+/g, ' ').trim(), declared }
})

const tokens = new Map(
  rules
    .filter((rule) => rule.selector.endsWith(':root'))
    .flatMap((rule) => [...rule.declared].filter(([name]) => name.startsWith('--'))),
)

const resolve = (value: string): string =>
  value.replace(/var\((--[\w-]+)\)/g, (whole, name: string) => {
    const token = tokens.get(name)
    return token === undefined ? whole : resolve(token)
  })

/** The colours a value paints with: one for a colour, one for each stop of a gradient. */
function paints(value: string): Paint[] {
  return [...resolve(value).matchAll(/#[0-9a-f]{6}\b|rgba?\([^)]*\)/gi)].map(([text]) => {
    if (text.startsWith('#')) {
      const rgb = [1, 3, 5].map((i) => parseInt(text.slice(i, i + 2), 16)) as Rgb
      return { rgb, alpha: 1 }
    }
    const [r = 0, g = 0, b = 0, alpha = 1] = text
      .slice(text.indexOf('(') + 1, -1)
      .split(',')
      .map(Number)
    return { rgb: [r, g, b], alpha }
  })
}

const over = (top: Paint, under: Rgb): Rgb =>
  under.map((c, i) => (top.rgb[i] ?? 0) * top.alpha + c * (1 - top.alpha)) as Rgb

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((c) => {
    const v = c / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }) as Rgb
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: Rgb, b: Rgb): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (light + 0.05) / (dark + 0.05)
}

const surface = (names: string[]) =>
  names.flatMap((name) => {
    const value = tokens.get(name)
    assert.ok(value !== undefined, `no token ${name}`)
    return paints(value).map((paint) => ({ name, rgb: paint.rgb }))
  })

/** What a panel, a card or a row is made of: where a mark stands. */
const PANELS = [
  '--bg',
  '--panel',
  '--panel-active',
  '--card-top',
  '--card-bottom',
  '--row-selected-top',
  '--row-selected-bottom',
]
/** Where a word stands: the panels, and the controls, fields, floating boxes and tinted surfaces. */
const SURFACES = surface([
  ...PANELS,
  '--glow',
  '--control',
  '--float',
  '--field',
  '--button-fill',
  '--raised-fill',
  '--status-bg',
  '--accent-tonal-bg',
])

const colourOf = (value: string): Paint | null => paints(value)[0] ?? null

/** A dark ink stands only on a fill of its own: its rule says which, and it is measured there. */
const isInk = (paint: Paint): boolean => luminance(paint.rgb) < 0.02

const marksOf = (name: string) =>
  rules.flatMap((rule) => {
    const value = rule.declared.get(name)
    return value === undefined ? [] : [value]
  })

describe('the colours of the window can be read', () => {
  it('draws every text colour at 4.5:1 or more on every surface', () => {
    const colours = new Set(
      rules.flatMap((rule) => {
        const value = rule.declared.get('color')
        if (value === undefined || value === 'inherit' || value === 'transparent') return []
        return value === 'var(--mark)' ? marksOf('--mark') : [value]
      }),
    )
    assert.ok(colours.size > 10, 'no text colours found: the sheets are not being read')
    const low: string[] = []
    for (const value of colours) {
      const paint = colourOf(value)
      assert.ok(paint !== null, `a text colour that cannot be measured: ${value}`)
      if (isInk(paint)) continue
      for (const under of SURFACES) {
        const ratio = contrast(over(paint, under.rgb), under.rgb)
        if (ratio < 4.5) low.push(`${value} on ${under.name}: ${ratio.toFixed(2)}`)
      }
    }
    assert.deepEqual(low, [])
  })

  it('reads every text on the fill its own rule gives it', () => {
    const low: string[] = []
    let pairs = 0
    for (const rule of rules) {
      const fill = rule.declared.get('background') ?? rule.declared.get('background-color')
      let text = rule.declared.get('color')
      if (text === undefined || fill === undefined) continue
      text = text === 'inherit' ? 'var(--text)' : text
      const ink = colourOf(text)
      if (ink === null) continue
      for (const paint of paints(fill)) {
        for (const under of SURFACES) {
          const ground = over(paint, under.rgb)
          pairs += 1
          const ratio = contrast(over(ink, ground), ground)
          if (ratio < 4.5) low.push(`${rule.selector}: ${text} on ${fill}: ${ratio.toFixed(2)}`)
        }
      }
    }
    assert.ok(pairs > 100, 'no pairs found: the sheets are not being read')
    assert.deepEqual([...new Set(low)], [])
  })

  it('gives every dark ink a fill in the same rule', () => {
    const bare = rules.filter((rule) => {
      const paint = colourOf(rule.declared.get('color') ?? '')
      return paint !== null && isInk(paint) && !rule.declared.has('background')
    })
    assert.deepEqual(
      bare.map((rule) => rule.selector),
      [],
    )
  })

  it('draws the marks that carry meaning at 3:1 or more on a panel', () => {
    const marks = new Set([
      ...marksOf('--mark'),
      ...marksOf('--acc'),
      // the bars and dots of the charts, the severity bars and the edges of the cards
      'var(--amber-2)',
      'var(--amber-3)',
      'var(--nit-bar)',
      'var(--bar-neutral)',
      'var(--owl-grey)',
      'var(--owl-problem)',
      'var(--pink-strong)',
    ])
    const low: string[] = []
    for (const value of marks) {
      const paint = colourOf(value)
      assert.ok(paint !== null, `a mark that cannot be measured: ${value}`)
      for (const under of surface(PANELS)) {
        const ratio = contrast(over(paint, under.rgb), under.rgb)
        if (ratio < 3) low.push(`${value} on ${under.name}: ${ratio.toFixed(2)}`)
      }
    }
    assert.deepEqual(low, [])
  })
})
