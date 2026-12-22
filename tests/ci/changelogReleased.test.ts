// The released-section check (scripts/check-changelog-released.mjs): a version that has a tag keeps its changelog
// section exactly as it was at the tag; new untagged versions and [Unreleased] are free to change.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const ROOT = join(import.meta.dirname, '..', '..', '..')

type Check = {
  releasedSectionProblems(current: string, atTags: Record<string, string>): string[]
  FIX_HINT: string
}
const load = async (): Promise<Check> =>
  (await import(pathToFileURL(join(ROOT, 'scripts', 'check-changelog-released.mjs')).href)) as Check

const log = (
  parts: { unreleased?: string; beta2?: string; beta1?: string; next?: string } = {},
): string =>
  [
    '# Changelog',
    '',
    ...(parts.next === undefined ? [] : ['## [0.1.0-beta.3] - 2026-12-06', '', parts.next, '']),
    '## [Unreleased]',
    '',
    parts.unreleased ?? '- nothing yet',
    '',
    '## [0.1.0-beta.2] - 2026-12-05',
    '',
    parts.beta2 ?? '- the fix',
    '',
    '## [0.1.0-beta.1] - 2026-12-04',
    '',
    parts.beta1 ?? '- the first',
    '',
  ].join('\n')

// The changelog as each tag saw it: a tag's own section, and whatever came before it.
const TAGGED = {
  '0.1.0-beta.1': ['# Changelog', '', '## [0.1.0-beta.1] - 2026-12-04', '', '- the first', ''].join(
    '\n',
  ),
  '0.1.0-beta.2': log(),
}

describe('the released changelog section check', () => {
  it('passes when every released section is as it was at its tag', async () => {
    const { releasedSectionProblems } = await load()
    assert.deepEqual(releasedSectionProblems(log(), TAGGED), [])
  })

  it('fails naming the version when one character of a released section changes', async () => {
    const { releasedSectionProblems, FIX_HINT } = await load()
    const problems = releasedSectionProblems(log({ beta2: '- the fiz' }), TAGGED)
    assert.equal(problems.length, 1)
    assert.match(
      problems[0] ?? '',
      /^0\.1\.0-beta\.2: its released section changed, first at its line 3 /,
    )
    assert.match(problems[0] ?? '', /was "- the fix", now "- the fiz"/)
    assert.ok((problems[0] ?? '').endsWith(FIX_HINT))
  })

  it('fails when an entry is added inside a released section', async () => {
    const { releasedSectionProblems } = await load()
    const problems = releasedSectionProblems(log({ beta2: '- the fix\n- a new entry' }), TAGGED)
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /^0\.1\.0-beta\.2: .*was "", now "- a new entry"/)
  })

  it('fails when a released section loses lines at its end', async () => {
    const { releasedSectionProblems } = await load()
    const tagged = { '0.1.0-beta.2': log({ beta2: '- the fix\n- a second' }) }
    const problems = releasedSectionProblems(log(), tagged)
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /^0\.1\.0-beta\.2: .* line 4 \(was "- a second", now ""\)/)
  })

  it('fails when a heading line (its date) changes', async () => {
    const { releasedSectionProblems } = await load()
    const problems = releasedSectionProblems(log().replace('- 2026-12-05', '- 2026-12-06'), TAGGED)
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /first at its line 1 /)
  })

  it('fails when a released section is deleted', async () => {
    const { releasedSectionProblems, FIX_HINT } = await load()
    const without = log().replace(/\n## \[0\.1\.0-beta\.1\][\s\S]*$/, '')
    assert.deepEqual(releasedSectionProblems(without, TAGGED), [
      `0.1.0-beta.1: its section is missing from the changelog; ${FIX_HINT}`,
    ])
  })

  it('reports each bad version on its own line', async () => {
    const { releasedSectionProblems } = await load()
    const problems = releasedSectionProblems(log({ beta1: '- other', beta2: '- other' }), TAGGED)
    assert.deepEqual(
      problems.map((p) => p.split(':')[0]),
      ['0.1.0-beta.1', '0.1.0-beta.2'],
    )
  })

  it('passes a new version section that has no tag yet', async () => {
    const { releasedSectionProblems } = await load()
    assert.deepEqual(releasedSectionProblems(log({ next: '- the new release' }), TAGGED), [])
  })

  it('passes any change under [Unreleased]', async () => {
    const { releasedSectionProblems } = await load()
    assert.deepEqual(
      releasedSectionProblems(log({ unreleased: '- one\n- two\n\n### Fixed\n\n- three' }), TAGGED),
      [],
    )
  })

  it('does not take a version that only starts the same for the tagged one', async () => {
    const { releasedSectionProblems } = await load()
    const tagged = { '0.1.0': ['## [0.1.0] - 2026-12-01', '', '- x', ''].join('\n') }
    const current = ['## [0.1.0-beta.1] - 2026-12-04', '', '- y', ''].join('\n')
    assert.deepEqual(releasedSectionProblems(current, tagged), [
      `0.1.0: its section is missing from the changelog; move the entry under [Unreleased]; a released section must stay as it was at its tag`,
    ])
  })

  it('skips a tag whose own changelog has no section for it', async () => {
    const { releasedSectionProblems } = await load()
    assert.deepEqual(releasedSectionProblems(log(), { '0.0.1': '# Changelog\n' }), [])
  })
})
