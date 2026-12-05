// A real GitHub-flavoured Markdown parser, as the test oracle for cleaned text. The cleaner never
// parses Markdown itself; these tests render what it wrote with micromark and the GFM extensions
// (autolink literals, tables, strikethrough, task lists) and look at the HTML that comes out. micromark
// is a dev dependency only: nothing under src/ imports it.

import { micromark } from 'micromark'
import { gfm, gfmHtml } from 'micromark-extension-gfm'

/** Raw HTML is let through on purpose, so a tag that survived would show in the result. */
export function renderGfm(markdown: string): string {
  return micromark(markdown, {
    allowDangerousHtml: true,
    extensions: [gfm()],
    htmlExtensions: [gfmHtml()],
  })
}

// The elements prose may become: paragraphs, headings, lists, tables, rules, line breaks, and the
// code spans the cleaner writes round a mention or reference.
const ALLOWED = new Set([
  'p',
  'code',
  'br',
  'hr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
])

/** What the rendering holds that a pull request comment must not carry; empty when it holds none. */
export function renderingProblems(markdown: string): string[] {
  const html = renderGfm(markdown)
  const found: string[] = []
  for (const tag of html.matchAll(/<\/?([A-Za-z][A-Za-z0-9-]*)|<!--|<[?!]/g)) {
    const name = (tag[1] ?? tag[0]).toLowerCase()
    if (name === 'a') found.push('a link or autolink')
    else if (name === 'img') found.push('an image')
    else if (!ALLOWED.has(name)) found.push(`the element ${name}`)
  }
  if (/<[^>]*\b(?:href|src)=/i.test(html)) found.push('an href or src attribute')
  // Outside the cleaner's code spans, the text GitHub would turn into a mention or a cross-reference.
  const text = html
    .replace(/<code>[\s\S]*?<\/code>/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:amp|lt|gt|quot);/g, ' ')
  if (/@[A-Za-z0-9]/.test(text)) found.push('a mention outside a code span')
  if (/(?:^|[^A-Za-z0-9])#\d/.test(text)) found.push('an issue reference outside a code span')
  if (/\bGH-\d/i.test(text)) found.push('a GH- reference outside a code span')
  return [...new Set(found)]
}
