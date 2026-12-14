import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { classifyPath, isAttackPath, riskFiles } from '../../src/core/fileKinds.js'
import type { FileKind } from '../../src/core/fileKinds.js'

describe('classifyPath', () => {
  const table: [string, FileKind[]][] = [
    ['.github/workflows/ci.yml', ['ci']],
    ['.github/actions/setup/action.yml', ['ci']],
    ['.circleci/config.yml', ['ci']],
    ['.gitlab-ci.yml', ['ci']],
    ['Dockerfile', ['infrastructure']],
    ['services/api/Dockerfile.prod', ['infrastructure']],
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
    ['CODEOWNERS', ['repo_settings']],
    ['.github/CODEOWNERS', ['repo_settings']],
    ['.github/dependabot.yml', ['repo_settings']],
    ['.gitmodules', ['repo_settings']],
    ['REVIEW.md', ['agent_instructions']],
    ['docs/CLAUDE.md', ['agent_instructions']],
    ['.claude/settings.json', ['agent_instructions']],
    ['infra/main.tf', ['infrastructure']],
    ['terraform/vars.txt', ['infrastructure']],
    ['prod.tfvars', ['infrastructure']],
    ['PACKAGE.JSON', ['dependency_manifest']],
    ['Package.swift', ['dependency_manifest']],
    ['app/pubspec.yaml', ['dependency_manifest']],
    ['docker-compose.yml', ['infrastructure']],
    ['charts/app/templates/service.yaml', ['infrastructure']],
    ['alembic/versions/0001_add_users.py', ['migration']],
    ['.vscode/tasks.json', ['auto_run']],
    ['.devcontainer/devcontainer.json', ['auto_run']],
    ['.envrc', ['auto_run']],
    ['packages/app/.vscode/tasks.json', ['auto_run']],
    ['apps/web/.devcontainer/devcontainer.json', ['auto_run']],
    ['services/api/.envrc', ['auto_run']],
    ['sub/.vscode/launch.json', ['auto_run']],
    ['sub/.vscode/settings.json', ['auto_run']],
    ['sub/.idea/runConfigurations/app.xml', ['auto_run']],
    ['sub/.devcontainer.json', ['auto_run']],
    ['services/api/.circleci/config.yml', ['ci']],
    ['services/api/.buildkite/pipeline.yml', ['ci']],
    ['deploy/cfn/stack.yml', ['infrastructure']],
    ['cfn/stack.yml', ['infrastructure']],
    ['docs/copilot-instructions.md', ['agent_instructions']],
    ['src/secret_key.py', ['secrets']],
    ['app/db_credentials.rb', ['secrets']],
    ['src/config.secrets.ts', ['secrets']],
    ['src/passwords.go', ['secrets']],
    ['src/passcode.go', ['secrets']],
    ['config/passphrase.json', ['secrets']],
    ['keys/passphrases.txt', ['secrets']],
    ['policies/prod/boundary/deploy-boundary.json', ['access_policy']],
    ['policies/prod/identity/execution-role.json', ['access_policy']],
    ['Makefile', ['auto_run']],
    ['conftest.py', ['auto_run']],
  ]
  for (const [path, kinds] of table) {
    it(`${path} is ${kinds.join(' and ')}`, () => {
      assert.deepEqual(classifyPath(path), kinds)
    })
  }

  it('an access policy is found by folder, name and language at any depth, case-insensitively', () => {
    for (const path of [
      'policies/prod/boundary/x.json',
      'infra/Policies/a.YAML',
      'iam/admin.yml',
      'deploy/rbac/team.yaml',
      'permissions/read.json',
      'permission-sets/dev.hcl',
      'roles/ops.json',
      'boundaries/prod.json',
      'policy/main.json',
      'src/auth/iam-policy.json',
      'access-policy.yaml',
      'trust-policy.json',
      'ci/prod-boundary.json',
      'x/dev-permission-set.yaml',
      'a/b/admin.iam.json',
      'authz/rules.rego',
      'a/b/forbid.cedar',
      'a/b/cost.sentinel',
      'auth/policy.csv',
      'casbin/model.conf',
      'rbac/model.conf',
      'k8s-rbac/ClusterRole.yaml',
      'deploy/pod-reader-role.yml',
      'deploy/rolebinding-admins.yaml',
      'deploy/clusterrolebinding.yaml',
    ]) {
      assert.deepEqual(classifyPath(path), ['access_policy'], path)
    }
  })

  it('docs, test matrices and test files beside policies, and policy-named code and pages, are not access policies', () => {
    for (const path of [
      'policies/prod/boundary/README.md',
      'policies/prod/identity/notes.md',
      'policies/prod/boundary/cases.tsv',
      'policies/prod/boundary/matrix.txt',
      'policies/prod/identity/policy.test.ts',
      'policies/prod/identity/check.spec.json',
      'policies/authz_test.rego',
      'src/policy.ts',
      'docs/privacy-policy.md',
      'cookie-policy.html',
      'src/roles.ts',
      'src/permissions/check.ts',
      'src/parole.yaml',
      'docs/role.md',
      'config/model.conf',
      'data/policy.json.md',
    ]) {
      assert.deepEqual(classifyPath(path), [], path)
    }
  })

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
      'docs/vscode-tasks.md',
      'src/circleci-notes.md',
      'src/cfn-helper.ts',
    ]
    for (const path of lookAlikes) assert.deepEqual(classifyPath(path), [], path)
  })

  it('a Helm chart folder is infrastructure when its Chart.yaml changes with it', () => {
    assert.deepEqual(
      riskFiles(['deploy/app/Chart.yaml', 'deploy/app/values.yaml']).map((f) => f.kind),
      ['infrastructure', 'infrastructure'],
    )
  })

  it('a pull request that changes only one of these files has something on the risk list', () => {
    for (const path of [
      'Package.swift',
      'pubspec.yaml',
      'docker-compose.yml',
      'alembic/env.py',
      '.envrc',
    ]) {
      assert.equal(riskFiles([path]).length, 1, path)
    }
  })

  it('formatter settings are not on the risk list', () => {
    assert.deepEqual(riskFiles(['.prettierrc', '.editorconfig']), [])
  })

  it('lists one entry per path and kind', () => {
    assert.deepEqual(riskFiles(['src/a.ts', 'prod.tfvars', 'package.json']), [
      { path: 'prod.tfvars', kind: 'infrastructure' },
      { path: 'package.json', kind: 'dependency_manifest' },
    ])
    assert.deepEqual(riskFiles([]), [])
  })
})

describe('isAttackPath', () => {
  it('judges each kind on its own, so a path of two kinds counts when one of them is an attack kind', () => {
    for (const path of [
      'secrets/seed_admin.sql',
      'config/secrets/db.sql',
      'db/migrations/credentials.sql',
      'sql/dcl/grant_app_user.sql',
    ]) {
      assert.equal(isAttackPath(path), true, path)
    }
  })

  it('leaves a plain migration, a manifest and an ordinary file alone', () => {
    for (const path of ['db/migrations/001_add_column.sql', 'package.json', 'src/app.ts']) {
      assert.equal(isAttackPath(path), false, path)
    }
  })
})
