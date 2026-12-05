import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { ESLint } from 'eslint'
import * as prettier from 'prettier'

// A check run from the main checkout must judge only this project. Worktrees under .worktrees/ are other checkouts,
// and .scratch/ holds throwaway copies and probes; .gitignore binds only the tools that read it, and ESLint does not.
const NOT_THE_PROJECT = [
  '.worktrees/some-branch/src/core/a.ts',
  '.scratch/copy/src/core/a.ts',
  '.scratch/probe.mjs',
]

describe('every tool that walks the tree skips the folders that are not the project', () => {
  it('ESLint ignores them', async () => {
    const eslint = new ESLint({ cwd: process.cwd() })
    for (const file of NOT_THE_PROJECT) {
      assert.equal(await eslint.isPathIgnored(file), true, file)
    }
    assert.equal(
      await eslint.isPathIgnored('src/core/gate.ts'),
      false,
      'a project file is still linted',
    )
  })

  it('Prettier ignores them', async () => {
    for (const file of NOT_THE_PROJECT) {
      const info = await prettier.getFileInfo(file, {
        ignorePath: ['.gitignore', '.prettierignore'],
      })
      assert.equal(info.ignored, true, file)
    }
    const project = await prettier.getFileInfo('src/core/gate.ts', {
      ignorePath: ['.gitignore', '.prettierignore'],
    })
    assert.equal(project.ignored, false, 'a project file is still checked')
  })

  // The doc checkers live in one repository and not in the other: skipped only when both are absent. One without the
  // other is a broken tree, and fails.
  const checkers = ['scripts/checks/links.py', 'scripts/checks/decisions.py']
  const found = checkers.filter((script) => existsSync(script))
  it(
    'the two doc checks skip them',
    { skip: found.length === 0 && 'the doc checkers are not in this tree' },
    () => {
      assert.deepEqual(found, checkers, 'both doc checkers are present, or neither is')
      for (const script of checkers) {
        const text = readFileSync(script, 'utf8')
        assert.match(text, /"\.worktrees"/, `${script} skips .worktrees`)
        assert.match(text, /"\.scratch"/, `${script} skips .scratch`)
      }
    },
  )
})
