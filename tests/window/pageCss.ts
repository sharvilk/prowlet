/** The window's styles as the browser gets them: every style sheet the page links, in the page's order. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export function pageCss(folder: string): string {
  const html = readFileSync(join(folder, 'index.html'), 'utf8')
  return [...html.matchAll(/<link rel="stylesheet" href="\/([\w.-]+\.css)"/g)]
    .map((match) => readFileSync(join(folder, match[1] ?? ''), 'utf8'))
    .join('\n')
}
