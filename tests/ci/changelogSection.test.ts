// The release-notes extractor (scripts/changelog-section.mjs): the notes of a release are exactly its section of
// the changelog, and a missing or empty section fails before anything is published.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const ROOT = join(import.meta.dirname, '..', '..', '..')

type Extractor = { extractSection(markdown: string, version: string): string }
const load = async (): Promise<Extractor> =>
  (await import(pathToFileURL(join(ROOT, 'scripts', 'changelog-section.mjs')).href)) as Extractor

const LOG = [
  '# Changelog',
  '',
  '## [0.1.0-beta.2] - 2026-12-05',
  '',
  '- the fix',
  '',
  '## [0.1.0-beta.1] - 2026-12-04',
  '',
  '- the first',
  '',
  '## [0.0.9]',
  '',
  '<!-- a note for the maintainer -->',
  '',
].join('\n')

describe('the changelog section extractor', () => {
  it('returns one version section, with or without the tag prefix', async () => {
    const { extractSection } = await load()
    assert.equal(extractSection(LOG, '0.1.0-beta.2'), '- the fix')
    assert.equal(extractSection(LOG, 'v0.1.0-beta.1'), '- the first')
  })

  it('does not match a version that only starts the same', async () => {
    const { extractSection } = await load()
    assert.throws(() => extractSection(LOG, '0.1.0'), /no "## \[0\.1\.0\]" section/)
  })

  it('fails on an empty section, an HTML comment alone counting as empty', async () => {
    const { extractSection } = await load()
    assert.throws(() => extractSection(LOG, '0.0.9'), /empty/)
  })
})
