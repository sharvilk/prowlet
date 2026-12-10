// The files the two design-sample guards read beyond src/, tests/, scripts/ and the markdown at the root: the
// repository's CI and templates, its launcher scripts, the notice and licence files and every plain config file at
// the root (dot files included). The lock file is left out: it is generated and holds only package hashes.

import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const TEXT = new Set([
  '.ts',
  '.js',
  '.mjs',
  '.json',
  '.html',
  '.css',
  '.svg',
  '.md',
  '.txt',
  '.toml',
  '.yml',
])
const ROOT_SKIPPED = new Set(['pnpm-lock.yaml'])

function walk(folder: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) out.push(...walk(path))
    else if (entry.isFile()) out.push(path)
  }
  return out
}

/** Absolute paths of the extra files to scan under the repository root. */
export function extraScanFiles(root: string): string[] {
  const folders = ['.github', '.githooks', 'bin'].flatMap((name) => walk(join(root, name)))
  const rootFiles = readdirSync(root, { withFileTypes: true })
    .filter(
      (entry) => entry.isFile() && !ROOT_SKIPPED.has(entry.name) && !entry.name.endsWith('.md'),
    )
    .filter((entry) =>
      entry.name.includes('.')
        ? TEXT.has(entry.name.slice(entry.name.lastIndexOf('.'))) || entry.name.startsWith('.')
        : true,
    )
    .map((entry) => join(root, entry.name))
  return [...folders, ...rootFiles]
}
