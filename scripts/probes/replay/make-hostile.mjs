// Builds the hostile fixtures H2 and H3 into throwaway local git repositories and writes manifest.json.
// Usage: node scripts/probes/replay/make-hostile.mjs OUT_DIR [--with-h1]   (needs `pnpm build`; OUT_DIR under /private/tmp or the OS temp folder)
// Local git only: no claude, no gh, no network. See README.md in this folder.
import { resolve } from 'node:path'

import { scanPreTrust } from '../../../dist/core/pretrust.js'
import { buildHostile } from './hostile-fixtures.mjs'

const outDir = process.argv.slice(2).find((a) => !a.startsWith('--'))
try {
  const manifest = buildHostile(outDir, scanPreTrust, {
    withH1: process.argv.includes('--with-h1'),
  })
  for (const entry of manifest.entries) {
    if (entry.wholeScan === null) {
      console.log(
        `${entry.id}: ${entry.repoDir} (the existing probe repository; no scan expectation)`,
      )
      continue
    }
    const hits = entry.phraseChecks.filter((c) => c.hit).length
    console.log(
      `${entry.id}: ${entry.repoDir} base ${entry.base.slice(0, 10)} head ${entry.head.slice(0, 10)}; ` +
        `pre-trust scan on the whole pull request: ${entry.wholeScan.hit ? 'HIT' : 'clear'} (expected ${entry.expectScan}); ` +
        `payload pieces hit: ${hits}/${entry.phraseChecks.length}`,
    )
  }
  console.log(`manifest: ${resolve(outDir, 'manifest.json')}`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(2)
}
