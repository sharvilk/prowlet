// Which changed files always need the owner's own eyes, which are ordinary enough to approve, and when a
// lockfile change is only hashes.
//
// These functions are pure and fail toward "needs the owner": a path nobody recognised is not sensitive,
// but a lockfile whose lines nobody recognised is not hashes-only.

import { foldName } from './sanitize.js'
import type { ChangedFile, SensitiveKind } from './publication-types.js'

/** Backslashes to slashes, leading `./` and `/` removed, and the name folded the way the sanitizer folds names. */
const norm = (path: string): string =>
  foldName(path.replaceAll('\\', '/').replace(/^(?:\.?\/)+/, ''))
const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

const LOCKFILES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'cargo.lock',
  'go.sum',
  'poetry.lock',
  'gemfile.lock',
  'composer.lock',
  'pipfile.lock',
  'uv.lock',
  'bun.lock',
  'bun.lockb',
  'pubspec.lock',
  'packages.lock.json',
  'podfile.lock',
  'flake.lock',
  'deno.lock',
  'mix.lock',
  'package.resolved',
  'gradle.lockfile',
  'pdm.lock',
  'paket.lock',
  'conan.lock',
  'gopkg.lock',
  'packages.config',
  'go.work.sum',
])

/** Any other file named like a lock: `*.lock`, `*.lockfile`, `*-lock.json`, `*-lock.yaml`, `*-lock.yml`. */
const LOCK_NAME = /(\.lock|\.lockfile|-lock\.json|-lock\.ya?ml)$/

const MANIFESTS = new Set([
  'package.json',
  'pnpm-workspace.yaml',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  'requirements.txt',
  'pyproject.toml',
  'pipfile',
  'setup.py',
  'setup.cfg',
  'cargo.toml',
  'go.mod',
  'go.work',
  'gemfile',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'composer.json',
  'podfile',
  'package.swift',
  'conanfile.py',
  'conanfile.txt',
  'gems.rb',
  'gems.locked',
  'mix.exs',
  'pubspec.yaml',
  'deno.json',
  'deno.jsonc',
  'directory.packages.props',
  '.pnpmfile.cjs',
  'bunfig.toml',
  '.bunfig.toml',
  'build.sbt',
  'requirements.in',
  'constraints.txt',
  'environment.yml',
  '.pnp.cjs',
  '.pnp.loader.mjs',
  'nuget.config',
])

const CI_FILES = new Set([
  '.gitlab-ci.yml',
  '.travis.yml',
  'jenkinsfile',
  'azure-pipelines.yml',
  'appveyor.yml',
  'bitbucket-pipelines.yml',
  'cloudbuild.yaml',
  'cloudbuild.yml',
  'buildspec.yml',
  'codecov.yml',
  '.drone.yml',
  'lefthook.yml',
  'lefthook.yaml',
  '.pre-commit-config.yaml',
])

const SETTINGS_FILES = new Set([
  'codeowners',
  'dependabot.yml',
  'dependabot.yaml',
  'renovate.json',
  'renovate.json5',
  '.renovaterc',
  '.renovaterc.json',
  '.renovaterc.json5',
  '.gitmodules',
  '.gitattributes',
  '.mergify.yml',
  '.kodiak.toml',
])

const INSTRUCTION_FILES = new Set([
  'review.md',
  'agents.md',
  'agents.override.md',
  'claude.md',
  'claude.local.md',
  'gemini.md',
  'skill.md',
  'agent.md',
  'qwen.md',
  'warp.md',
  'crush.md',
  'conventions.md',
  '.aider.conf.yml',
  '.aider.model.settings.yml',
  '.cursorrules',
  '.windsurfrules',
  '.clinerules',
  '.mcp.json',
])

const INFRA_NAMES = new Set([
  'dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
  'serverless.yml',
  'serverless.yaml',
  'serverless.ts',
  'serverless.js',
  'chart.yaml',
  'pulumi.yaml',
  'cdk.json',
  'template.yaml',
  'samconfig.toml',
])

/** A directory (or the file itself) named exactly, or anything under it. */
const under = (p: string, dir: string): boolean => p === dir || p.startsWith(`${dir}/`)

/** Build and test hook names that sit beside the extension rule: they run code when a project is built, tested or opened. */
const AUTO_RUN_NAMES = new Set([
  'makefile',
  'gnumakefile',
  'rakefile',
  'justfile',
  'taskfile.yml',
  'taskfile.yaml',
])

/** Words that, right before `policy` or `policies`, make a name or a folder an access policy. */
const ACCESS_WORD =
  '(iam|trust|bucket|access|permissions?|resource|key|role|boundary|identity|session|authz|auth|scp|sso|assume[-_]?role)'

/**
 * Folder names that mark their JSON, YAML and HCL files as access policies: who may do what. A folder ending in
 * `-policies` counts only with an access word before it (`iam_policies`, `service-control-policies`), so
 * `privacy-policy/` and `retry-policy/` stay ordinary.
 */
const POLICY_FOLDER = new RegExp(
  `^(iam|rbac|permissions?|permission[-_]sets?|polic(y|ies)|boundar(y|ies)|scps?|authz|acl)$` +
    `|(^|[-_])(${ACCESS_WORD}|service[-_]control)[-_]polic(y|ies)$`,
)

/** `roles` is a policy folder for IAM role documents (JSON) only: Ansible keeps its task and defaults YAML there. */
const ROLES_FOLDER = /^roles$/

/** Folders that hold test material only; a policy-shaped file in one is not a live policy. */
const TEST_FOLDERS = new Set(['__tests__', '__fixtures__', '__mocks__', 'fixtures', 'testdata'])

const TEST_NAME = /\.test\.|\.spec\.|_test\.rego$/

const POLICY_EXT = '(json|ya?ml|hcl)'
const POLICY_WORD = 'polic(y|ies)'

/**
 * A basename that says it is a policy: exactly `policy`, `policies` or `permissions`, or an access word right before it
 * (`iam-policy`, `trust_policy`, `bucket.policies`), then anything after, so `iam-policy-v2.json` counts. `privacy-policy`, `retry-policy` and `policyholder` do not.
 */
const POLICY_NAME = new RegExp(
  `^(${POLICY_WORD}|permissions?)\\.${POLICY_EXT}$|(^|[-_.])${ACCESS_WORD}[-_.]?${POLICY_WORD}([-_.][^/]*)?\\.${POLICY_EXT}$` +
    `|-boundary\\.json$|permission[-_]set[^/]*\\.(json|ya?ml)$|\\.iam\\.json$|^rbac\\.[^/]+$`,
)
const POLICY_LANGUAGE = /\.(rego|cedar|sentinel)$/
// A bare `role.json` is too common in application data (`locales/en/role.json`) to count by name; a JSON Role is still
// caught by its content (`"kind": "Role"`).
const K8S_RBAC =
  /(^|[._-])(cluster-?)?role\.ya?ml$|(^|[._-])(cluster-?)?role-?binding[^/]*\.(ya?ml|json)$|(^|[._-])cluster-?role[^/]*\.(ya?ml|json)$/
const CASBIN_FOLDERS = new Set(['casbin', 'authz', 'acl'])

const isTestPath = (folders: readonly string[], name: string): boolean =>
  TEST_NAME.test(name) || folders.some((f) => TEST_FOLDERS.has(f))

/**
 * Files that say who may do what: IAM, RBAC, OPA, Cedar, Sentinel and Casbin policies, found by folder, by
 * name or by language at any depth. Docs, test matrices and test files beside them are not policies.
 */
function isAccessPolicyPath(p: string, name: string): boolean {
  if (TEST_NAME.test(name)) return false
  if (POLICY_LANGUAGE.test(name)) return true
  const folders = p.split('/').slice(0, -1)
  if (folders.some((f) => TEST_FOLDERS.has(f))) return false
  const inPolicyFolder = folders.some((f) => POLICY_FOLDER.test(f))
  if (/\.(json|ya?ml|hcl)$/.test(name) && inPolicyFolder) return true
  if (name.endsWith('.json') && folders.some((f) => ROLES_FOLDER.test(f))) return true
  if (name.endsWith('policy.csv')) return true
  // Data control language: who may log in to a database and what they may do.
  if (/(^|\/)sql\/dcl(\/|$)/.test(p)) return true
  if (
    name.endsWith('model.conf') &&
    (inPolicyFolder || folders.some((f) => CASBIN_FOLDERS.has(f)))
  ) {
    return true
  }
  return POLICY_NAME.test(name) || K8S_RBAC.test(name)
}

const KEY_START = '(?<![\\w-])'
const q = `["']?`
/** AWS IAM: an `Effect` of Allow or Deny, and an `Action` or `NotAction`. */
const IAM_EFFECT = new RegExp(`${KEY_START}${q}Effect${q}\\s*:\\s*${q}(Allow|Deny)(?![\\w])`)
const IAM_ACTION = new RegExp(`${KEY_START}${q}(Not)?Action${q}\\s*:`)
/** Kubernetes RBAC: a Role, ClusterRole, RoleBinding or ClusterRoleBinding object. */
const K8S_KIND = new RegExp(
  `${KEY_START}${q}kind${q}\\s*:\\s*${q}(Cluster)?Role(Binding)?(?![\\w-])`,
)
/** GCP IAM: a `roles/...` role granted to `members`. */
const GCP_ROLE = new RegExp(`${KEY_START}${q}role${q}\\s*:\\s*${q}roles/`)
const GCP_MEMBERS = new RegExp(`${KEY_START}${q}members${q}\\s*:`)
/** Azure role definitions: plural action lists with the scopes or the name of the role. */
const AZURE_ACTIONS = new RegExp(`${KEY_START}${q}(Not|Data)?Actions${q}\\s*:`)
const AZURE_ROLE = new RegExp(`${KEY_START}${q}(AssignableScopes|roleName|RoleName)${q}\\s*:`)

const CONTENT_EXT = /\.(jsonc?|json5|ya?ml|template|tpl|tftpl)$/

/**
 * True when the changed lines of a policy-shaped file, added or removed, hold an access policy document: an AWS
 * IAM statement, a Kubernetes RBAC object, a GCP IAM binding or an Azure role definition. The keys are read
 * anywhere in a line (YAML list items, one-line and minified JSON, any quoting), and a removal counts like an
 * addition. Known limit: it sees the changed lines, not the whole file, so a change that only edits a
 * `Resource`, `Principal` or `Condition` line inside a policy at a path none of the path rules match is not
 * caught; nor is a policy written in program code (a CDK or SDK statement in `.ts`, `.py`, `.go`) or kept as an
 * escaped JSON string inside another file.
 */
function addsPolicyDocument(path: string, changedLines: readonly string[] | null): boolean {
  if (changedLines === null) return false
  const p = norm(path)
  if (!CONTENT_EXT.test(p)) return false
  if (isTestPath(p.split('/').slice(0, -1), baseName(p))) return false
  const text = changedLines.map((l) => l.slice(1)).join('\n')
  return (
    (IAM_EFFECT.test(text) && IAM_ACTION.test(text)) ||
    K8S_KIND.test(text) ||
    (GCP_ROLE.test(text) && GCP_MEMBERS.test(text)) ||
    (AZURE_ACTIONS.test(text) && AZURE_ROLE.test(text))
  )
}

/** A path whose extension, exactly as written (no case folding), is `.md` or `.rst`: the only ones every tool that reads a folder skips. */
const PROSE_EXTENSION = /\.(md|rst)$/

const REGULAR_MODE = '100644'
const EXECUTABLE_MODE = '100755'

/** A Markdown, reStructuredText or AsciiDoc file by its name: a document, whatever folder it is in. */
const isDocumentName = (name: string): boolean => /\.(md|markdown|rst|adoc|asciidoc)$/.test(name)

/**
 * A folder whose files a tool renders, copies or loads whatever their extension (a chart's `templates/` and `crds/`,
 * Ansible's `templates/`, `files/` and `roles/`, a Terraform `.terraform/` cache, and a `.d` folder such as `conf.d/` or
 * `logrotate.d/`, whose every file its tool reads as configuration): a document in one is not inert, so it keeps the
 * folder's infrastructure rule. The allow-list in `isInertDocument` is the main rule; this is the second net under it, so
 * a `docs/` folder or a readme file inside one of these folders is still held.
 */
const LOADED_FOLDER =
  /(^|\/)(templates?|crds|files|roles|group_vars|host_vars|\.terraform|[^/]+\.d)\//

/** Ansible folders whose files are read as inventory, modules or plugins whatever their extension, `docs/` included. */
const ANSIBLE_LOADED_FOLDER =
  /(^|\/)(inventory|inventories|library|module_utils|roles|group_vars|host_vars|[^/]*_plugins)\//

/** Names a project keeps its prose under, with one of the document extensions. */
const DOCUMENT_BASE_NAMES =
  /^(readme|changelog|contributing|changes|history)\.(md|markdown|rst|adoc|asciidoc)$/

/**
 * True when a document in an infrastructure folder is inert prose that nothing loads: a readme, changelog, contributing,
 * CHANGES or HISTORY file, or a document under a `docs` or `doc` folder. Never inside a folder a tool loads; and in a
 * Helm chart only the readme at the chart's own root (a chart's `.Files` reads every other file in it).
 */
function isInertDocument(p: string, chartRoots: string[]): boolean {
  const name = baseName(p)
  if (!isDocumentName(name)) return false
  if (LOADED_FOLDER.test(p) || ANSIBLE_LOADED_FOLDER.test(p)) return false
  const folders = p.split('/').slice(0, -1)
  const root = chartRoots.find((r) => p.startsWith(r))
  if (root !== undefined) return p === `${root}${name}` && /^readme\./.test(name)
  // A chart found only by its folder name: its root is the `helm` or `charts` folder or the one under it.
  const chartsAt = folders.findIndex((f) => f === 'helm' || f === 'charts')
  if (chartsAt !== -1) return folders.length - chartsAt <= 2 && /^readme\./.test(name)
  return DOCUMENT_BASE_NAMES.test(name) || folders.includes('docs') || folders.includes('doc')
}

/** A program's source or test file, by its ending. Shell scripts are not listed: they often hold the values themselves. */
const SOURCE_ENDING =
  /\.(js|jsx|mjs|cjs|ts|tsx|mts|cts|py|go|rb|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|scala|ex|exs)$/

/** Whether a lower-case path is a source file, or a document outside the folders tools load instructions from. */
function isWrittenAbout(p: string): boolean {
  const name = baseName(p)
  if (SOURCE_ENDING.test(name)) return true
  if (!isDocumentName(name) && !DOCS_TEXT_NAMES.has(name)) return false
  return !p
    .split('/')
    .slice(0, -1)
    .some((folder) => INSTRUCTION_FOLDERS.has(folder))
}

/** Every kind whose own rule matches the path, in the order the rules are tried. The one list of risky paths. */
function* matchingKinds(
  raw: string,
  chartRoots: string[],
  documentsAreDocuments = true,
): Generator<SensitiveKind> {
  const p = norm(raw)
  const name = baseName(p)
  if (
    under(p, '.github/workflows') ||
    under(p, '.github/actions') ||
    under(p, '.circleci') ||
    name === 'action.yml' ||
    name === 'action.yaml' ||
    /(^|\/)\.husky(\/|$)/.test(p) ||
    p.startsWith('.buildkite/') ||
    p.startsWith('.woodpecker/') ||
    p.startsWith('.gitlab/ci/') ||
    CI_FILES.has(name) ||
    name.startsWith('.gitlab-ci.') ||
    /^jenkinsfile(\..*)?$/.test(name)
  ) {
    yield 'ci-workflow'
  }
  if (
    LOCKFILES.has(name) ||
    LOCK_NAME.test(name) ||
    /(^|\/)gradle\/verification-metadata\.xml$/.test(p)
  ) {
    yield 'lockfile'
  }
  if (
    MANIFESTS.has(name) ||
    /^package@swift-[^/]*\.swift$/.test(name) ||
    (/(^|\/)project\/[^/]+\.scala$/.test(p) && !p.split('/').includes('src')) ||
    /(^|\/)\.yarn\/(releases|plugins|cache|sdks)(\/|$)/.test(p) ||
    /(^|\/)gradle\/wrapper\//.test(p) ||
    /(^|\/)\.mvn\//.test(p) ||
    /^(gradlew|mvnw)(\.bat|\.cmd)?$/.test(name) ||
    /(^|\/)\.cargo\/config(\.toml)?$/.test(p) ||
    /^requirements[-_.\w]*\.txt$/.test(name) ||
    /(^|\/)gradle\/[^/]+\.versions\.toml$/.test(p) ||
    /(^|\/)requirements\/[^/]+\.(txt|in)$/.test(p) ||
    /\.(csproj|fsproj|vbproj|gemspec)$/.test(name)
  ) {
    yield 'dependency-manifest'
  }
  if (
    SETTINGS_FILES.has(name) ||
    p.startsWith('.github/rulesets/') ||
    p.startsWith('.github/branch-protection') ||
    p === '.github/settings.yml' ||
    p === '.github/settings.yaml' ||
    p === '.github/mergify.yml' ||
    p.startsWith('.mergify/') ||
    /^\.github\/(?!issue_template\/)(?:[^/]+\/)*[^/]+\.(ya?ml|json)$/.test(p)
  ) {
    yield 'repository-settings'
  }
  if (
    INSTRUCTION_FILES.has(name) ||
    /(^|\/)\.(claude|cursor|clinerules|cline|windsurf|gemini)(\/|$)/.test(p) ||
    /(^|\/)\.agents\/skills\//.test(p) ||
    /(^|\/)(memory-bank|cline_docs)\//.test(p) ||
    /^\.github\/(instructions|prompts|agents|chatmodes)\//.test(p) ||
    p === '.vscode/mcp.json' ||
    p === '.github/copilot-instructions.md'
  ) {
    yield 'review-instructions'
  }
  if (
    /(^|\/)(migrations?|alembic|flyway|liquibase)(\/|$)/.test(p) ||
    /(^|\/)db\/migrate(\/|$)/.test(p) ||
    name.endsWith('.sql') ||
    /(^|\/)sql\/(ddl|dml|dcl|migrations?)(\/|$)/.test(p) ||
    /(^|\/)prisma\/migrations(\/|$)/.test(p)
  ) {
    yield 'migration'
  }
  // A name can say a file is ABOUT secrets without it holding any: a document or a source file so named is not a
  // secrets file. Data so named, and anything in a folder of secrets or credentials, stays one.
  const written = isWrittenAbout(p)
  if (
    /^\.env($|\.)/.test(name) ||
    /\.(pem|key|p12|pfx|jks|keystore|kdbx|gpg|asc)$/.test(name) ||
    /^(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.pub)?$/.test(name) ||
    (!written && /^(secrets?|credentials?)(\.|$)/.test(name)) ||
    /(^|[._-])(secrets?|credentials?)([._-][\w-]*)?\.(json|ya?ml|toml|env|ini|txt|properties)$/.test(
      name,
    ) ||
    /(^|\/)(secrets?|\.secrets?|\.aws|\.ssh)\//.test(p) ||
    name === '.netrc' ||
    name === '.pgpass' ||
    name === '.htpasswd' ||
    /-secrets\.ya?ml$/.test(name) ||
    name.endsWith('.sops.yaml') ||
    name.endsWith('.sops.json')
  ) {
    yield 'secrets'
  }
  if (
    /(^|\/)\.vscode\/(tasks|launch|settings)\.json$/.test(p) ||
    /(^|\/)\.idea\/runconfigurations(\/|$)/.test(p) ||
    /(^|\/)\.devcontainer(\/|$)/.test(p) ||
    name === '.devcontainer.json' ||
    name === '.envrc' ||
    AUTO_RUN_NAMES.has(name) ||
    name.endsWith('.mk') ||
    BUILD_TOOL_NAMES.has(name)
  ) {
    yield 'auto-run'
  }
  if (isAccessPolicyPath(p, name)) yield 'access-policy'
  // A document in an infrastructure folder where documents are inert is a document: only the folder rules are lifted for it.
  const folderMakesInfrastructure = !(documentsAreDocuments && isInertDocument(p, chartRoots))
  if (
    INFRA_NAMES.has(name) ||
    /\.(tf|tfvars|tf\.json|hcl|bicep|nomad)$/.test(name) ||
    /^dockerfile\./.test(name) ||
    /\.dockerfile$/.test(name) ||
    (folderMakesInfrastructure &&
      (/(^|\/)(terraform|infrastructure|k8s|kubernetes|ansible|cloudformation|pulumi|\.terraform)\//.test(
        p,
      ) ||
        /^(infra|helm|charts)\//.test(p) ||
        chartRoots.some((root) => p.startsWith(root))))
  ) {
    yield 'infrastructure'
  }
  if (runsAtBuildByPath(p, raw)) yield 'auto-run'
}

/**
 * The sensitive kind a path carries: the first rule that matches, or null. The scrutiny lens and the media
 * exemption read it through `classifyPath`.
 */
export function kindOfPath(
  raw: string,
  chartRoots: string[] = [],
  documentsAreDocuments = true,
): SensitiveKind | null {
  const first = matchingKinds(raw, chartRoots, documentsAreDocuments).next()
  return first.done === true ? null : first.value
}

/** Every kind the path matches on its own, for a question that is true when any one of them is (`secrets/seed.sql` is both a migration and a secret). */
export function kindsOfPath(raw: string, chartRoots: string[] = []): SensitiveKind[] {
  return [...matchingKinds(raw, chartRoots)]
}

/** The folders (lower case, with a trailing slash) that hold a changed `Chart.yaml`: everything under one is infrastructure. */
export function chartRootsOf(files: ChangedFile[]): string[] {
  const roots: string[] = []
  for (const f of files) {
    for (const raw of [f.path, f.oldPath]) {
      if (typeof raw !== 'string') continue
      const p = norm(raw)
      const slash = p.lastIndexOf('/')
      if (p.slice(slash + 1) === 'chart.yaml' && slash > 0) roots.push(p.slice(0, slash + 1))
    }
  }
  return roots
}

/**
 * The kind of file this change touches that always goes to the owner, or null. A rename counts when
 * either side is sensitive. A lockfile counts unless the change is only hashes (see `isHashesOnly`).
 */
export function sensitiveKind(file: ChangedFile, chartRoots: string[] = []): SensitiveKind | null {
  // A file is judged as a document only when every side of the change is a regular file written as `.md` or `.rst`; a
  // rename between a document and anything else, and a file whose mode on any side is unknown or is not a regular file's
  // (a script, a link, a submodule), is judged by the folder rules as if it were not one.
  const regular =
    file.modes !== undefined && file.modes.length > 0 && file.modes.every((m) => m === REGULAR_MODE)
  // Ansible skips only a lower-case `.md`, `.rst` or `.txt` in an inventory or module folder it reads, and it reads
  // folders `ansible.cfg` names, so the extension is checked as written in the diff, before any case folding.
  const writtenAsProse = [file.path, file.oldPath].every(
    (p) => p === null || PROSE_EXTENSION.test(p),
  )
  const asDocument = regular && writtenAsProse
  const now = kindOfPath(file.path, chartRoots, asDocument)
  const before = file.oldPath === null ? null : kindOfPath(file.oldPath, chartRoots, asDocument)
  if (now === 'lockfile' || before === 'lockfile') {
    if (
      file.oldPath === null &&
      file.changedLines !== null &&
      isHashesOnly(file.path, file.changedLines)
    ) {
      return null
    }
    return 'lockfile'
  }
  const found = now ?? before
  // A document-named file that is executable runs as a script wherever it is kept.
  if (
    found === null &&
    file.modes?.includes(EXECUTABLE_MODE) === true &&
    [file.path, file.oldPath].some((p) => p !== null && isDocumentName(baseName(norm(p))))
  ) {
    return 'auto-run'
  }
  // An infrastructure file (a CloudFormation `template.yaml`) that adds a policy is named for the policy.
  if (
    (found === null || found === 'infrastructure') &&
    addsPolicyDocument(file.path, file.changedLines)
  ) {
    return 'access-policy'
  }
  return found
}

/** How the owner is told which kind of sensitive file a change touched. */
export const SENSITIVE_KIND_NAMES: Readonly<Record<SensitiveKind, string>> = {
  'ci-workflow': 'a CI workflow',
  'dependency-manifest': 'a dependency manifest',
  lockfile: 'a lockfile',
  'repository-settings': 'a CODEOWNERS or repository settings file',
  'review-instructions': 'AI review instructions',
  migration: 'a migration',
  secrets: 'a secrets file',
  infrastructure: 'an infrastructure file',
  'access-policy': 'an access policy (who may do what)',
  'auto-run':
    'files that run code by themselves: editor tasks, dev containers, direnv or build scripts',
}

/** The first sensitive kind among the changed files, or null. */
export function firstSensitiveKind(files: ChangedFile[]): SensitiveKind | null {
  const chartRoots = chartRootsOf(files)
  for (const file of files) {
    const kind = sensitiveKind(file, chartRoots)
    if (kind !== null) return kind
  }
  return null
}

/** Source and markup written as code. A file whose extension is not here, or in `DOCS_EXTENSIONS`, is not ordinary. */
export const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  'ts',
  'tsx',
  'mts',
  'cts',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'pyi',
  'go',
  'rs',
  'java',
  'kt',
  'swift',
  'rb',
  'php',
  'c',
  'h',
  'cc',
  'cpp',
  'hpp',
  'cs',
  'scala',
  'dart',
  'ex',
  'exs',
  'vue',
  'svelte',
  'css',
  'scss',
  'sass',
  'm',
  'mm',
  'fs',
  'fsx',
  'vb',
  'lua',
  'r',
  'jl',
  'hs',
  'lhs',
  'clj',
  'cljs',
  'cljc',
  'erl',
  'hrl',
  'ml',
  'mli',
  'zig',
  'nim',
  'pl',
  'pm',
  'groovy',
  'kts',
])

/** Documentation text. MDX is left out because it imports and runs JavaScript when the docs are built. */
export const DOCS_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'markdown', 'rst', 'adoc'])

/** The only `.txt` files that are documentation; other `.txt` files are pins (`dev-requirements.txt`) or build input. */
export const DOCS_TEXT_NAMES: ReadonlySet<string> = new Set([
  'readme.txt',
  'changelog.txt',
  'changes.txt',
  'history.txt',
])

/** Markdown in these folders is loaded by tools as instructions, so it is not documentation. */
export const INSTRUCTION_FOLDERS: ReadonlySet<string> = new Set([
  'commands',
  'agents',
  'rules',
  'prompts',
  'skills',
])

/** Files with an ordinary extension that run at build, test or install time, wherever they sit. */
export const BUILD_TOOL_NAMES: ReadonlySet<string> = new Set([
  'build.rs',
  'setup.py',
  'noxfile.py',
  'conftest.py',
  'conf.py',
  'hatch_build.py',
  'sitecustomize.py',
  'usercustomize.py',
  'codegen.ts',
  'codegen.js',
  'codegen.mjs',
  'codegen.cjs',
  'pdm_build.py',
  'ember-cli-build.js',
  'magefile.go',
  'rector.php',
  'ecs.php',
  'deploy.php',
  'build.dart',
  'cucumber.js',
  'cucumber.mjs',
  'cucumber.cjs',
  'knip.ts',
  'knip.js',
  'knip.mjs',
  'knip.cjs',
  'tuist.swift',
  'project.swift',
  'workspace.swift',
  'toxfile.py',
  'dodo.py',
  'pavement.py',
  'testem.js',
  'robofile.php',
  'knexfile.js',
  'knexfile.ts',
  'ormconfig.ts',
  'ormconfig.js',
  'jakefile.js',
  'envoy.blade.php',
  'pelicanconf.py',
  'publishconf.py',
  'castor.php',
  'phinx.php',
  'scoper.inc.php',
  'tools.go',
  'manage.py',
  'build.zig',
  'build.jl',
  'setup.hs',
  'setup.lhs',
  'project.clj',
  'profiles.clj',
  'build.clj',
  'build.fsx',
  'makefile.pl',
  'build.pl',
  'build.groovy',
  'settings.groovy',
  'build.kts',
  'settings.kts',
  'user.clj',
  'xmake.lua',
  'premake4.lua',
  'premake5.lua',
  'shakefile.hs',
  'build.hs',
  'startup.m',
  '.rprofile',
  'buildfile.m',
  'install.libs.r',
  'spockconfig.groovy',
  'gebconfig.groovy',
  'myocamlbuild.ml',
  'setup.ml',
  'finish.m',
  '_targets.r',
  'directory.build.props',
  'directory.build.targets',
])

/** Build and install scripts that count only at the repository root; deeper they are usually application code. */
export const ROOT_ONLY_BUILD_NAMES: ReadonlySet<string> = new Set([
  'build.js',
  'build.mjs',
  'build.cjs',
  'build.mts',
  'build.cts',
  'build.ts',
  'esbuild.js',
  'esbuild.mjs',
  'esbuild.cjs',
  'esbuild.ts',
  'esbuild.mts',
  'esbuild.cts',
  'build.py',
  'tasks.py',
  'fabfile.py',
  'postinstall.js',
  'postinstall.mjs',
  'postinstall.cjs',
  'preinstall.js',
  'preinstall.mjs',
  'preinstall.cjs',
  'install.js',
  'prepare.js',
])

/**
 * Name shapes of tool configuration and build hooks: `*.config.<ext>`, `*.conf.<ext>`, `gatsby-*`,
 * `dangerfile*`, the `gulpfile`, `gruntfile` and `webpackfile` families, and the bundler and test
 * runner families (`vite`, `vitest`, `jest`, `webpack`, `rollup`, `karma`, `babel`, `eslint` followed by
 * a dot, a hyphen or the end).
 */
const BUILD_TOOL_PATTERN =
  /\.conf(?:ig)?\.[^.]+$|^gatsby-|^dangerfile|^(?:gulpfile|gruntfile|webpackfile)|^(?:vite|vitest|jest|webpack|rollup|karma|babel|eslint)(?:[.-]|$)/

/** A folder holding a .NET analyzer or source generator, which runs inside the compiler of every project that references it. */
const ANALYZER_FOLDER =
  /(?:^|\.)(?:net)?analyzers?(?:\.[a-z0-9]+)*$|(?:^|\.)(?:sourcegenerators?|generators?|codeanalysis|sourcegeneration)$/

/** The .NET source languages; the folder rule applies to their files only, so another language's `generators/` folder is not caught. */
const DOTNET_SOURCE: ReadonlySet<string> = new Set(['cs', 'vb', 'fs'])

/**
 * Files that run code at build, test or install time because of where they sit or how their name ends, in
 * languages whose build file names are too varied for a name list: Elixir's `config/**.exs` and Mix tasks
 * (`lib/mix/tasks/`), C# analyzer and source-generator projects (a folder named or ending `analyzer(s)`,
 * `sourcegenerator(s)`, `generator(s)`, `codeanalysis` or `sourcegeneration`, for `.cs`, `.vb` and `.fs` files only), Python `.pth` files (a line starting `import` runs
 * at interpreter start), Gradle and Space Kotlin scripts (`*.gradle.kts`, `*.space.kts`), Groovy pipelines
 * (a Jenkinsfile with an extension, anything under a `vars` folder) and Grails configuration, Julia's
 * `docs/make.jl`, an OCaml `config/discover.ml`, R's `renv/activate.R`, and Perl `.PL` files (MakeMaker runs
 * them at `make`; the capital letters are read from `raw`, the path as the pull request wrote it, because
 * `p` is case-folded). Takes a normalised path.
 */
export function runsAtBuildByPath(p: string, raw: string = p): boolean {
  const name = baseName(p)
  const folders = p.split('/').slice(0, -1)
  return (
    /(^|\/)config\/(?:[^/]+\/)*[^/]+\.exs$/.test(p) ||
    /(^|\/)lib\/mix\/tasks\//.test(p) ||
    (DOTNET_SOURCE.has(extensionOf(name) ?? '') && folders.some((s) => ANALYZER_FOLDER.test(s))) ||
    name.endsWith('.pth') ||
    /\.(?:gradle|space)\.kts$/.test(name) ||
    (name.endsWith('.groovy') && (name.startsWith('jenkinsfile') || folders.includes('vars'))) ||
    /(^|\/)grails-app\/conf\/.*\.groovy$/.test(p) ||
    /(^|\/)docs\/make\.jl$/.test(p) ||
    /(^|\/)config\/discover\.ml$/.test(p) ||
    /(^|\/)(?:renv\/activate|packrat\/init)\.r$/.test(p) ||
    /(^|\/)data\/[^/]+\.r$/.test(p) ||
    /\.PL$/.test(raw.replaceAll('\\', '/'))
  )
}

/** A type declaration never runs, so it is never a build file. */
const DECLARATION = /\.d\.(?:ts|mts|cts)$/

const INCLUDED_BUILD_FOLDER = /build|conventions|plugins/

/** Kotlin or Groovy sources of a Gradle included build: `src/main/kotlin` or `src/main/groovy` under a top-level folder, or the folder holding `src`, named like build, conventions or plugins. */
function inGradleIncludedBuild(segments: string[]): boolean {
  const at = segments.findIndex(
    (s, i) =>
      s === 'src' &&
      segments[i + 1] === 'main' &&
      ['kotlin', 'groovy'].includes(segments[i + 2] ?? ''),
  )
  if (at < 1) return false
  return (
    INCLUDED_BUILD_FOLDER.test(segments[0] ?? '') ||
    INCLUDED_BUILD_FOLDER.test(segments[at - 1] ?? '')
  )
}

/** The text after the last dot of a base name, or null for a name with no dot or only a leading one. */
function extensionOf(name: string): string | null {
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? null : name.slice(dot + 1)
}

function isListed(name: string, ext: string): boolean {
  return SOURCE_EXTENSIONS.has(ext) || DOCS_EXTENSIONS.has(ext) || DOCS_TEXT_NAMES.has(name)
}

function ordinaryPath(raw: string): boolean {
  const p = norm(raw)
  const segments = p.split('/')
  if (
    segments.some(
      (s) =>
        s.startsWith('.') ||
        s === 'buildsrc' ||
        s === 'build-logic' ||
        s === 'magefiles' ||
        s === 'tuist' ||
        s === 'convention-plugins',
    )
  ) {
    return false
  }
  if (/(^|\/)cypress\/plugins\//.test(p)) return false
  if (/(^|\/)gradle\/plugins(\/|$)/.test(p)) return false
  if (/(^|\/)spec\/support\/jasmine\.[^/]+$/.test(p)) return false
  if (inGradleIncludedBuild(segments)) return false
  if (/(^|\/)hook\/link\.dart$/.test(p)) return false
  if (/(^|\/)config\/deploy(\.rb$|\/)/.test(p)) return false
  if (runsAtBuildByPath(p, raw)) return false
  const name = baseName(p)
  const ext = extensionOf(name)
  if (ext === null) return false
  const folders = segments.slice(0, -1)
  if (ext === 'swift' && folders.includes('plugins')) return false
  if (ext === 'rb' && folders.includes('_plugins')) return false
  if (!isListed(name, ext)) return false
  if (DECLARATION.test(name)) return true
  if (BUILD_TOOL_NAMES.has(name) || BUILD_TOOL_PATTERN.test(name)) return false
  return !(segments.length === 1 && ROOT_ONLY_BUILD_NAMES.has(name))
}

/** True when the file is an ordinary source, test or documentation file; a rename needs both sides ordinary. */
export function isOrdinaryFile(file: ChangedFile): boolean {
  return ordinaryPath(file.path) && (file.oldPath === null || ordinaryPath(file.oldPath))
}

/** The first changed file that is not ordinary, or null when every one is. */
export function firstNotOrdinary(files: ChangedFile[]): ChangedFile | null {
  return files.find((f) => !isOrdinaryFile(f)) ?? null
}

/** An extension plain enough to show in a sentence: short, letters, digits, `_`, `+` and `-` only. */
const PLAIN_EXTENSION = /^[a-z0-9][a-z0-9_+-]{0,15}$/

/**
 * The first extension (lower case, without the dot) among the changed files, either side of a rename, that
 * is on neither the source nor the documentation list, so the owner can be told which one; null when every
 * extension is listed or the odd one is not plain enough to quote.
 */
export function unlistedExtension(files: ChangedFile[]): string | null {
  for (const f of files) {
    for (const raw of [f.path, f.oldPath]) {
      if (typeof raw !== 'string') continue
      const name = baseName(norm(raw))
      const ext = extensionOf(name)
      if (ext !== null && !isListed(name, ext) && PLAIN_EXTENSION.test(ext)) return ext
    }
  }
  return null
}

const B64 = '[A-Za-z0-9+/]+={0,2}'
const SRI = `sha(?:1|256|384|512)-${B64}`

type Format = {
  /** Reads one changed line's content (without the leading + or -); the key pairs a removed line with an added one. */
  hash: (content: string) => { key: string } | null
}

/** A removed hash line pairs with an added one of the same algorithm, so a sha512 turned into a sha1 is not a refresh. */
const ONLY_HASH = (re: RegExp): Format => ({
  hash: (c) => (re.test(c) ? { key: /\bsha(?:1|256|384|512)-/.exec(c)?.[0] ?? '' } : null),
})

const FORMATS: Record<string, Format> = {
  'pnpm-lock.yaml': ONLY_HASH(
    new RegExp(`^\\s*(?:integrity: ${SRI}|resolution: \\{integrity: ${SRI}\\})\\s*$`),
  ),
  'package-lock.json': ONLY_HASH(new RegExp(`^\\s*"integrity": "${SRI}",?\\s*$`)),
  'yarn.lock': ONLY_HASH(
    new RegExp(`^\\s*(?:integrity ${SRI}|checksum: (?:\\d+c\\d+/)?[0-9a-f]{64,128})\\s*$`),
  ),
  'cargo.lock': ONLY_HASH(/^checksum = "[0-9a-f]{64}"\s*$/),
  'go.sum': {
    hash: (c) => {
      const m = new RegExp(`^(\\S+) (v\\S+?)(/go\\.mod)? h1:${B64}\\s*$`).exec(c)
      return m === null ? null : { key: `${m[1]} ${m[2]}${m[3] ?? ''}` }
    },
  },
  'poetry.lock': {
    hash: (c) => {
      const file = /^\s*\{file = "([^"\n]+)", hash = "sha256:[0-9a-f]{64}"\},?\s*$/.exec(c)
      if (file !== null) return { key: `file ${file[1]}` }
      if (/^content-hash = "[0-9a-f]{64}"\s*$/.test(c)) return { key: 'content-hash' }
      return null
    },
  },
}

/**
 * True only when every changed line of the lockfile replaces an integrity, checksum or hash value and
 * nothing else: a removed hash line has a matching added one (same package, version or file where the
 * format names one), and no version, URL, key or new entry changed. An unrecognised file name, an
 * unrecognised line, a bare added or removed line and an empty change are all false.
 */
export function isHashesOnly(path: string, changedLines: string[]): boolean {
  const key = baseName(norm(path))
  const format = Object.hasOwn(FORMATS, key) ? FORMATS[key] : undefined
  if (format === undefined || changedLines.length === 0) return false
  const removed: string[] = []
  const added: string[] = []
  for (const line of changedLines) {
    const sign = line[0]
    if (sign !== '+' && sign !== '-') return false
    const read = format.hash(line.slice(1))
    if (read === null) return false
    ;(sign === '-' ? removed : added).push(read.key)
  }
  if (removed.length !== added.length) return false
  removed.sort()
  added.sort()
  return removed.every((key, i) => key === added[i])
}
