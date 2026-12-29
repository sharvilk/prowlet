// The window's brand: the owl face in the top bar beside the wordmark, the favicon, one shape per owl state, the
// animations living in the stylesheet and switching off for people who ask for less motion, and the mascot pictures.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { pageCss } from './pageCss.js'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')
const read = (name: string): string => readFileSync(join(FOLDER, name), 'utf8')
const html = read('index.html')
const css = pageCss(FOLDER)
const favicon = read('favicon.svg')

const PALETTE = {
  black: '#0B0E14',
  green: '#5CF25C',
  mid: '#2FB84A',
  deep: '#17702F',
  pale: '#D8FFD8',
}
const STATES = ['idle', 'needs', 'reviewing', 'paused', 'problem'] as const
const PARTS = ['owl-open', 'owl-narrow', 'owl-closed', 'owl-x', 'owl-dot'] as const

// The parts of the face a state shows: the stylesheet hides every part but the plain eyes by default, and each state
// switches its own parts on and the plain eyes off.
function visibleParts(state: string): string[] {
  const shown = new Map<string, boolean>(PARTS.map((part) => [part, part === 'owl-open']))
  const defaults = [...css.matchAll(/^\.owl \.(owl-[a-z]+) \{\s*display: (none|inline);/gm)]
  for (const [, part, display] of defaults) {
    if (part !== undefined && shown.has(part)) shown.set(part, display === 'inline')
  }
  const own = new RegExp(
    `^\\.owl\\[data-state='${state}'\\] \\.(owl-[a-z]+) \\{\\s*display: (none|inline);`,
    'gm',
  )
  for (const [, part, display] of css.matchAll(own)) {
    if (part !== undefined) shown.set(part, display === 'inline')
  }
  return PARTS.filter((part) => shown.get(part) === true)
}

describe('the header lockup', () => {
  it('has the face beside the wordmark in bold monospace, and the owl is the one the app sets the state of', () => {
    const brand = /<a class="brand"[^>]*>([\s\S]*?)<\/a>/.exec(html)?.[1] ?? ''
    assert.match(brand, /<svg\s+id="owl"\s+class="owl"/)
    assert.match(brand, /<span class="brand-name">PRowlet<\/span>/)
    assert.ok(brand.indexOf('id="owl"') < brand.indexOf('brand-name'))
    const name = /\.brand-name \{([^}]*)\}/.exec(css)?.[1] ?? ''
    assert.match(name, /font-family: var\(--mono\)/)
    assert.match(name, /font-weight: 700/)
  })

  it('draws the decided face: round-eared head, a beak, ringed eyes with pupils, never the old shield', () => {
    const owl = /<svg\s+id="owl"[\s\S]*?<\/svg>/.exec(html)?.[0] ?? ''
    assert.ok(owl.includes('d="M 0.8 13.8L 0.8 14.2L 0.819 14.789'), 'the head outline')
    assert.ok(owl.includes('d="M 14.3 16.6L 12 21.6L 9.7 16.6Z"'), 'the beak')
    for (const cx of ['7', '17']) {
      assert.ok(owl.includes(`class="owl-socket" cx="${cx}" cy="13.4" r="3.9"`), `socket ${cx}`)
      assert.ok(owl.includes(`class="owl-pupil" cx="${cx}" cy="13.4" r="1.5"`), `pupil ${cx}`)
    }
    assert.equal(owl.includes('class="owl-body"'), false)
    assert.equal(owl.includes('m 12 14 l 12 8'), false)
  })

  it('cuts the beak out of the face as the logo does, in the ink of the top bar', () => {
    assert.match(
      css,
      /\.owl \.owl-beak,\s*\.owl \.owl-socket,\s*\.owl \.owl-x \{\s*fill: var\(--chrome\)/,
    )
  })

  it('uses the decided palette as the stylesheet tokens', () => {
    for (const [name, value] of Object.entries(PALETTE)) {
      assert.ok(
        css.includes(`--brand-${name === 'black' ? 'black' : name}: ${value.toLowerCase()}`),
        name,
      )
    }
  })

  it('shares the head outline with the favicon', () => {
    const head = /class="owl-head"\s+d="([^"]+)"/.exec(html)?.[1] ?? ''
    assert.ok(head.length > 500)
    assert.ok(favicon.includes(head), 'the favicon draws the same head')
  })
})

describe('the favicon', () => {
  it('is the green face on the black rounded tile', () => {
    assert.match(favicon, /<rect [^>]*width="64" height="64" rx="14" fill="#0B0E14"\/>/)
    assert.ok(favicon.includes(`fill="${PALETTE.green}"`))
    assert.ok(favicon.includes('M 14.3 16.6L 12 21.6L 9.7 16.6Z'), 'the beak is part of the face')
    assert.equal(favicon.includes('m 12 14 l 12 8'), false, 'not the old shield')
    assert.ok(favicon.length > 5000, 'the full face, not two dots')
  })
})

describe('the owl states', () => {
  it('show a different shape for each state, never colour or movement alone', () => {
    const shapes = STATES.map((state) => visibleParts(state).join('+'))
    assert.deepEqual(shapes, ['owl-open', 'owl-open+owl-dot', 'owl-narrow', 'owl-closed', 'owl-x'])
    assert.equal(new Set(shapes).size, STATES.length)
  })

  it('draws every part of every shape in the page, so a state only has to show it', () => {
    const owl = /<svg\s+id="owl"[\s\S]*?<\/svg>/.exec(html)?.[0] ?? ''
    for (const part of PARTS) assert.ok(owl.includes(`class="${part}"`), part)
    assert.ok(owl.includes('class="owl-narrow"'))
  })
})

describe('the owl animations', () => {
  it('live on named parts of the face: the open eyes blink, the narrowed pupils scan, the dot pulses', () => {
    assert.match(css, /\.owl\[data-state='idle'\] \.owl-open \{\s*animation: owl-blink/)
    assert.match(
      css,
      /\.owl\[data-state='reviewing'\] \.owl-narrow \.owl-pupil \{\s*animation: owl-scan/,
    )
    assert.match(css, /\.owl\[data-state='needs'\] \.owl-dot \{\s*animation: owl-pulse/)
    for (const name of ['owl-blink', 'owl-scan', 'owl-pulse']) {
      assert.ok(css.includes(`@keyframes ${name}`), name)
    }
  })

  it('leave a paused or problem owl still', () => {
    for (const state of ['paused', 'problem', 'unknown']) {
      const rules = [
        ...css.matchAll(new RegExp(`\\.owl\\[data-state='${state}'\\][^{]*\\{[^}]*\\}`, 'g')),
      ]
      assert.equal(
        rules.some((rule) => /animation/.test(rule[0])),
        false,
        state,
      )
    }
  })

  it('all stop under prefers-reduced-motion: reduce', () => {
    const at = css.indexOf('@media (prefers-reduced-motion: reduce)')
    assert.ok(at >= 0, 'a reduced-motion rule exists')
    const reduced = css.slice(at)
    assert.match(reduced, /\*\s*\{[^}]*animation: none !important;/)
    // The sheets after this one add movement of their own; only an !important there could outrank the switch-off.
    const block = /@media \(prefers-reduced-motion: reduce\) \{\s*\*[^}]*\}\s*\}/g
    assert.equal(css.replace(block, '').match(/(animation|transition)[^;{}]*!important/g), null)
  })
})

describe('the mascot', () => {
  it('ships two pictures without a background tile, drawn by the stylesheet', () => {
    for (const name of ['watching', 'problem']) {
      const svg = read(`mascot-${name}.svg`)
      assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="480" height="480"/)
      assert.equal(svg.includes('<rect width="480" height="480"'), false)
      assert.ok(css.includes(`.mascot-${name} {\n  background-image: url('/mascot-${name}.svg');`))
    }
  })
})
