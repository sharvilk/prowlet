// The window's brand: the owl face at the top of the side menu beside the wordmark, the favicon, one shape per owl state, the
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

const owlSource = read('owl.js')

/** The face's pairs of eyes that owl.css shows for a state. */
function eyesShown(state: string): string[] {
  const rules = css.matchAll(/((?:\.s-[a-z-]+ \.e-[a-z]+,?\s*)+)\{\s*opacity: 1;/g)
  const shown = [...rules].flatMap((rule) => [
    ...(rule[1] ?? '').matchAll(new RegExp(`\\.s-${state} \\.(e-[a-z]+)`, 'g')),
  ])
  return shown.map((m) => m[1] ?? '')
}

describe('the lockup at the top of the side menu', () => {
  it('has the owl beside the name in the interface type, near white, and the state word under it', () => {
    const box = /<div class="brand-box">([\s\S]*?)<\/div>\s*<nav/.exec(html)?.[1] ?? ''
    assert.ok(box.indexOf('id="owl"') < box.indexOf('brand-name'))
    assert.match(box, /<span class="brand-name">PRowlet<\/span>\s*<span id="owl-word"/)
    const name = /\.brand-name \{([^}]*)\}/.exec(css)?.[1] ?? ''
    assert.match(name, /font-weight: 600/)
    assert.match(name, /color: var\(--text\)/)
  })

  it('draws the decided face: the favicon head with its ears, a beak, ringed eyes with pupils', () => {
    const head = /const HEAD =\s*'([^']+)'/.exec(owlSource)?.[1] ?? ''
    // the same head as the favicon: the two ear tips and the dip between them
    for (const point of ['M .8 2.2', 'L12 8.4', 'L23.2 2.2']) assert.ok(head.includes(point), point)
    for (const point of ['L 0.8 2.2', 'L 23.2 2.2', 'L 12 8.4'])
      assert.ok(favicon.includes(point), point)
    assert.ok(owlSource.includes('M 14.3 17.2 12 21.4 9.7 17.2Z'), 'the beak')
    for (const eye of ["circle('ink', '7', '3.9')", "circle('ink', '17', '3.9')"])
      assert.ok(owlSource.includes(eye), eye)
    assert.ok(owlSource.includes("circle('glint', '7', '1.75')"), 'a pupil')
  })

  it('uses the decided palette as the stylesheet tokens', () => {
    for (const [name, value] of Object.entries(PALETTE)) {
      assert.ok(css.includes(`--brand-${name}: ${value.toLowerCase()}`), name)
    }
    assert.match(
      css,
      /\.o-body \{[^}]*fill: var\(--brand-green\);[^}]*stroke: var\(--brand-black\)/,
    )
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
  it('show a different shape for what each means, never colour or movement alone', () => {
    const shapes = ['idle', 'reviewing', 'paused', 'problem', 'waiting', 'approved'].map((state) =>
      eyesShown(state).join('+'),
    )
    assert.deepEqual(shapes, ['e-open', 'e-read', 'e-shut', 'e-cross', 'e-one', 'e-happy'])
    // needing you tilts the head, and quiet hours bring the moon
    assert.match(css, /\.s-needs \.o-tilt,[^{]*\{\s*transform:/)
    assert.match(css, /\.s-quiet \.o-moon \{\s*opacity: 1;/)
  })

  it('draws every pair of eyes, so a state only has to show one', () => {
    for (const part of ['e-open', 'e-read', 'e-shut', 'e-one', 'e-happy', 'e-cross'])
      assert.ok(owlSource.includes(`'${part}'`), part)
  })
})

describe('the owl animations', () => {
  it('live on named parts of the face: the open eyes blink, the reading pupils scan', () => {
    assert.match(css, /\.s-idle \.o-blink \{\s*animation: owlBlinkA/)
    assert.match(
      css,
      /\.s-reviewing \.o-scan,\s*\.s-needs-reviewing \.o-scan \{\s*animation: owlRead/,
    )
  })

  it('leave a paused or unknown owl still', () => {
    for (const state of ['paused', 'unknown'])
      assert.doesNotMatch(css, new RegExp(`\\.s-${state}\\b[^{]*\\{[^}]*animation:`), state)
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
