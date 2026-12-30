/**
 * What a page must not do at any size, found on the page as it is drawn: the page itself scrolling, text that spills or
 * is clipped with no ellipsis, text that is off the window with no way to scroll to it, two texts over each other, text
 * under 9 px, and text under 4.5:1 against what is behind it. An expression for the page; it gives one line for each finding.
 */
export const PROBLEMS = `(() => {
  const out = []
  const d = document.documentElement
  if (d.scrollHeight > innerHeight) out.push('PAGE scrolls down ' + d.scrollHeight)
  if (d.scrollWidth > innerWidth) out.push('PAGE scrolls sideways ' + d.scrollWidth)
  const name = (e) => e.tagName.toLowerCase() + '.' + String(e.className.baseVal ?? e.className).split(' ').join('.') + ' "' + (e.textContent || '').trim().slice(0, 30) + '"'
  const faded = (e) => { for (let p = e; p; p = p.parentElement) if (getComputedStyle(p).opacity === '0') return true; const th = e.closest('thead'); return th !== null && th.getBoundingClientRect().width <= 2 };
  const shown = (e) => e.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden' && !faded(e) && !e.matches('.axis span,.rhead') && !e.closest('.sr,[hidden],.skip,[inert]')
  const texts = []
  for (const e of document.querySelectorAll('body *')) {
    if (!shown(e) || e.closest('svg')) continue
    const own = [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim() !== '')
    if (!own && !e.matches('button,input,select,textarea')) continue
    const s = getComputedStyle(e)
    let r = e.getBoundingClientRect()
    if (parseFloat(s.fontSize) < 9 && own) out.push('TINY ' + s.fontSize + ' ' + name(e))
    if (r.width <= 1) continue
    if (e.scrollWidth > e.clientWidth + 1 && s.display !== 'inline' && s.textOverflow !== 'ellipsis' && !['auto','scroll'].includes(s.overflowX) && !e.matches('input,textarea,select'))
      out.push('SPILL ' + (e.scrollWidth - e.clientWidth) + ' ' + name(e))
    if (s.textOverflow === 'ellipsis' && e.scrollWidth > e.clientWidth + 1 && e.clientWidth < 40) out.push('CRUSHED to ' + e.clientWidth + ' ' + name(e))
    let box = { l: r.left, t: r.top, r: r.right, b: r.bottom }
    let canX = false, canY = false
    for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) {
      const ps = getComputedStyle(p), pr = p.getBoundingClientRect()
      const sx = ['auto','scroll'].includes(ps.overflowX), sy = ['auto','scroll'].includes(ps.overflowY)
      if (sx && p.scrollWidth > p.clientWidth) canX = true
      if (sy && p.scrollHeight > p.clientHeight) canY = true
      if (ps.overflowX !== 'visible') {
        if (!canX && !sx && ps.textOverflow !== 'ellipsis' && (box.r > pr.right + 1.5 || box.l < pr.left - 1.5) && !e.closest('[class*=cut],.repo,.att-title')) out.push('CLIPPED-X by ' + name(p).slice(0, 40) + ' : ' + name(e))
        box.l = Math.max(box.l, pr.left); box.r = Math.min(box.r, pr.right)
      }
      if (ps.overflowY !== 'visible') {
        if (!canY && !sy && box.b > pr.bottom + 2 && box.t < pr.bottom) out.push('CLIPPED-Y by ' + name(p).slice(0, 40) + ' : ' + name(e))
        box.t = Math.max(box.t, pr.top); box.b = Math.min(box.b, pr.bottom)
      }
    }
    if (r.right > innerWidth + 1 && !canX) out.push('OFF-RIGHT ' + name(e))
    if (r.bottom > innerHeight + 1 && !canY) out.push('OFF-BOTTOM ' + name(e))
    if (box.r - box.l > 2 && box.b - box.t > 2 && !e.closest('[role=menu],details > :not(summary),dialog,.notice')) texts.push({ e, box, lines: [...e.getClientRects()].length })
  }
  // what sticks while the page scrolls under it covers what passes beneath, which is no two texts drawn over each other
  const stuck = (e) => e.closest('.pr-tabrow,.ask-foot,thead')
  for (let i = 0; i < texts.length; i++) for (let j = i + 1; j < texts.length; j++) {
    const a = texts[i], b = texts[j]
    if (a.e.contains(b.e) || b.e.contains(a.e) || a.lines > 1 || b.lines > 1) continue
    if (stuck(a.e) !== stuck(b.e)) continue
    const w = Math.min(a.box.r, b.box.r) - Math.max(a.box.l, b.box.l)
    const h = Math.min(a.box.b, b.box.b) - Math.max(a.box.t, b.box.t)
    if (w > 3 && h > 4) out.push('OVERLAP ' + name(a.e) + ' x ' + name(b.e))
  }
  for (const e of document.querySelectorAll('body *')) {
    if (!shown(e) || e.closest('svg,[disabled],[aria-disabled=true]')) continue
    if (![...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim() !== '') || e.getBoundingClientRect().width <= 1) continue
    const rgba = (value) => (value.match(/rgba?\\([^)]*\\)/g) ?? []).map((c) => { const [r, g, b, a = 1] = c.slice(c.indexOf('(') + 1, -1).split(',').map(Number); return [r, g, b, a] })
    const layers = []
    let dim = 1
    for (let p = e; p; p = p.parentElement) {
      const ps = getComputedStyle(p)
      dim *= Number(ps.opacity)
      const fills = ps.backgroundImage.startsWith('linear-gradient') && !ps.backgroundImage.includes('rgba(0, 0, 0, 0)') ? rgba(ps.backgroundImage).slice(0, 1) : rgba(ps.backgroundColor)
      const fill = fills[0]
      if (fill && fill[3] > 0) { layers.unshift(fill); if (fill[3] === 1) break }
    }
    const over = (top, under) => under.map((c, i) => top[i] * top[3] + c * (1 - top[3]))
    const ground = layers.reduce((under, top) => over(top, under), [7, 8, 8])
    const ink = rgba(getComputedStyle(e).color)[0]
    if (!ink) continue
    const lum = (c) => { const [r, g, b] = c.map((v) => v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
    const [hi, lo] = [lum(over([ink[0], ink[1], ink[2], ink[3] * dim], ground)), lum(ground)].sort((x, y) => y - x)
    const ratio = (hi + 0.05) / (lo + 0.05)
    if (ratio < 4.5) out.push('FAINT ' + ratio.toFixed(2) + ' ' + name(e))
  }
  return [...new Set(out)].slice(0, 12)
})()`
