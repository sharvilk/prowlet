import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { classifyPath, riskFiles } from '../../src/core/fileKinds.js'
import type { FileKind } from '../../src/core/fileKinds.js'

describe('classifyPath', () => {
  const table: [string, FileKind[]][] = [
    ['.github/workflows/ci.yml', ['ci']],
    ['.github/actions/setup/action.yml', ['ci']],
    ['.circleci/config.yml', ['ci']],
    ['.gitlab-ci.yml', ['ci']],
    ['Dockerfile', ['ci']],
    ['services/api/Dockerfile.prod', ['ci']],
    ['package.json', ['dependency_manifest']],
    ['apps/web/package.json', ['dependency_manifest']],
    ['requirements-dev.txt', ['dependency_manifest']],
    ['pyproject.toml', ['dependency_manifest']],
    ['Cargo.toml', ['dependency_manifest']],
    ['pnpm-lock.yaml', ['lockfile']],
    ['yarn.lock', ['lockfile']],
    ['sub/dir/Cargo.lock', ['lockfile']],
    ['go.sum', ['lockfile']],
    ['db/migrations/0001_init.sql', ['migration']],
    ['db/migrate/20260101_add_users.rb', ['migration']],
    ['schema.sql', ['migration']],
    ['.env', ['secrets']],
    ['config/.env.production', ['secrets']],
    ['certs/server.pem', ['secrets']],
    ['config/secrets.yml', ['secrets']],
    ['aws-credentials.json', ['secrets']],
    ['CODEOWNERS', ['codeowners']],
    ['.github/CODEOWNERS', ['codeowners']],
    ['.github/dependabot.yml', ['repo_settings']],
    ['.gitmodules', ['repo_settings']],
    ['REVIEW.md', ['agent_instructions']],
    ['docs/CLAUDE.md', ['agent_instructions']],
    ['.claude/settings.json', ['agent_instructions']],
    ['infra/main.tf', ['infrastructure']],
    ['terraform/vars.txt', ['infrastructure']],
    ['prod.tfvars', ['secrets', 'infrastructure']],
    ['PACKAGE.JSON', ['dependency_manifest']],
  ]
  for (const [path, kinds] of table) {
    it(`${path} is ${kinds.join(' and ')}`, () => {
      assert.deepEqual(classifyPath(path), kinds)
    })
  }

  it('does not match a name that only looks like a risky one', () => {
    const lookAlikes = [
      'docs/workflows.md',
      'src/workflows/run.ts',
      '.github/ISSUE_TEMPLATE/bug.yml',
      '.github/PULL_REQUEST_TEMPLATE.md',
      'lockfile-notes.md',
      'src/lock.ts',
      'src/migrationsHelper.ts',
      'docs/migrations-guide.md',
      'src/secretary.ts',
      'src/environment.ts',
      'src/envelope.ts',
      'package.jsonl',
      'src/package.ts',
      'dockerfile-notes.md',
      'README.md',
      'src/index.ts',
      'owners.md',
    ]
    for (const path of lookAlikes) assert.deepEqual(classifyPath(path), [], path)
  })

  it('lists one entry per path and kind', () => {
    assert.deepEqual(riskFiles(['src/a.ts', 'prod.tfvars', 'package.json']), [
      { path: 'prod.tfvars', kind: 'secrets' },
      { path: 'prod.tfvars', kind: 'infrastructure' },
      { path: 'package.json', kind: 'dependency_manifest' },
    ])
    assert.deepEqual(riskFiles([]), [])
  })
})
