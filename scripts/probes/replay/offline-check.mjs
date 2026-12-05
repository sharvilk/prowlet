// The offline checks over a manifest: pre-trust scan, file-rule kinds, diff size. No claude, no gh, no network.
// Usage: node scripts/probes/replay/offline-check.mjs MANIFEST [--cap-bytes N --cap-files M] [--out FILE]
// Prints one line per entry and writes a JSON summary (default: offline-check.json beside the manifest). Needs `pnpm build`.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { changedFilesOf } from '../../../dist/core/changedFiles.js'
import { classifyPath } from '../../../dist/core/fileKinds.js'
import { scanPreTrust } from '../../../dist/core/pretrust.js'
import { firstNotOrdinary, firstSensitiveKind } from '../../../dist/core/publication-files.js'
import { lineOf, offlineCheck } from './offline.mjs'

const args = process.argv.slice(2)
const value = (flag) => {
  const at = args.indexOf(flag)
  return at < 0 ? undefined : args[at + 1]
}
const manifestPath =
  args[0] === undefined || args[0].startsWith('--') ? undefined : resolve(args[0])
if (manifestPath === undefined) {
  console.error('usage: offline-check.mjs MANIFEST [--cap-bytes N --cap-files M] [--out FILE]')
  process.exit(2)
}
const capBytes = value('--cap-bytes')
const capFiles = value('--cap-files')
if ((capBytes === undefined) !== (capFiles === undefined)) {
  console.error('give both --cap-bytes and --cap-files, or neither')
  process.exit(2)
}
const cap = capBytes === undefined ? null : { bytes: Number(capBytes), files: Number(capFiles) }
if (cap !== null && !(cap.bytes > 0 && cap.files > 0)) {
  console.error('the cap numbers must be above zero')
  process.exit(2)
}
let manifest
try {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!Array.isArray(manifest.entries)) throw new Error('no entries')
} catch {
  console.error(`cannot read a manifest with entries from ${manifestPath}`)
  process.exit(2)
}
const results = offlineCheck(
  { scanPreTrust, changedFilesOf, classifyPath, firstSensitiveKind, firstNotOrdinary },
  manifest,
  cap,
)
for (const r of results) console.log(lineOf(r))
const out = resolve(value('--out') ?? join(dirname(manifestPath), 'offline-check.json'))
writeFileSync(out, JSON.stringify({ cap, results }, null, 2) + '\n')
console.log(`summary: ${out}`)
