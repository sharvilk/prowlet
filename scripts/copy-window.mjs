// Copies the window's page (src/window: HTML, CSS and plain JavaScript, no build step of its own) into the built
// package folder, where the service reads it from. `tsc` copies only what it compiles, so without this the published
// package would hold a service with no page.
//
//   node scripts/copy-window.mjs [--out <dist folder>]     default: dist
import { cpSync, existsSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Replaces `<dist>/window` with a copy of the page's files in `src/window` (its README stays in the source); returns the folder written. */
export function copyWindow(dist = join(root, 'dist')) {
  const target = join(dist, 'window')
  rmSync(target, { recursive: true, force: true })
  cpSync(join(root, 'src', 'window'), target, {
    recursive: true,
    filter: (from) => !from.endsWith('.md'),
  })
  return target
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf('--out')
  const dist = at > 0 ? resolve(process.argv[at + 1] ?? '') : join(root, 'dist')
  if (!existsSync(dist)) {
    console.error(`copy-window: ${dist} does not exist; compile first`)
    process.exit(1)
  }
  console.log(`copy-window: ${copyWindow(dist)}`)
}
