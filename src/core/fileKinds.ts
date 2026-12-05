// The code-owned list of changed files that need a closer look: where a pull request can change how
// code is built, what it pulls in, what runs against a database, or who holds a secret. A match
// here is what makes the review run its scrutiny pass; nothing a model or the pull request's text
// says has a way in, because the only input is the list of paths git reports.
//
//   path ─► classifyPath ─► [] (nothing special) | one or more kinds
//
// Matching is on the path alone, case-insensitive, by whole folder or file names, so a name that
// only contains a word (`docs/workflows.md`, `lockfile-notes.md`) does not match.

export type FileKind =
  | 'ci'
  | 'dependency_manifest'
  | 'lockfile'
  | 'migration'
  | 'secrets'
  | 'codeowners'
  | 'repo_settings'
  | 'agent_instructions'
  | 'infrastructure'

export type RiskFile = { path: string; kind: FileKind }

const MANIFESTS = new Set([
  'package.json',
  'requirements.txt',
  'pipfile',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'gemfile',
  'go.mod',
  'cargo.toml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'composer.json',
  'podfile',
  'mix.exs',
  'pnpm-workspace.yaml',
  'build.sbt',
  'deno.json',
  'deno.jsonc',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pnpmfile.cjs',
])

const LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'poetry.lock',
  'pipfile.lock',
  'gemfile.lock',
  'cargo.lock',
  'go.sum',
  'composer.lock',
  'podfile.lock',
  'mix.lock',
  'gradle.lockfile',
  'uv.lock',
  'deno.lock',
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
])

const AGENT_FILES = new Set([
  'review.md',
  'agents.md',
  'claude.md',
  'claude.local.md',
  'gemini.md',
  '.cursorrules',
  '.mcp.json',
  'copilot-instructions.md',
])

const SECRET_FILES = new Set(['.netrc', '.pgpass', '.htpasswd', 'id_rsa', 'id_ed25519', 'id_ecdsa'])
const SECRET_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.tfvars'])
const SECRET_WORD = /(^|[._-])(secrets?|credentials?)([._-]|$)/

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot)
}

/** The kinds of risk a path carries, in a fixed order; empty for an ordinary file. */
export function classifyPath(path: string): FileKind[] {
  const parts = path
    .toLowerCase()
    .split('/')
    .filter((part) => part !== '' && part !== '.')
  const name = parts[parts.length - 1] ?? ''
  if (name === '') return []
  const folders = parts.slice(0, -1)
  const ext = extensionOf(name)
  const kinds: FileKind[] = []
  const add = (kind: FileKind): void => {
    if (!kinds.includes(kind)) kinds.push(kind)
  }

  const underGithub = folders[0] === '.github'
  const workflowFolder =
    underGithub && (folders[1] === 'workflows' || folders[1] === 'actions') && folders.length >= 2
  if (
    workflowFolder ||
    folders.includes('.circleci') ||
    folders.includes('.buildkite') ||
    CI_FILES.has(name) ||
    name === 'dockerfile' ||
    name.startsWith('dockerfile.') ||
    ext === '.dockerfile'
  ) {
    add('ci')
  }
  if (MANIFESTS.has(name) || /^requirements[-_.].*\.txt$/.test(name) || ext === '.csproj') {
    add('dependency_manifest')
  }
  if (LOCKFILES.has(name) || ext === '.lock') add('lockfile')
  if (
    folders.includes('migrations') ||
    folders.includes('migration') ||
    folders.some((folder, i) => folder === 'db' && folders[i + 1] === 'migrate') ||
    ext === '.sql'
  ) {
    add('migration')
  }
  if (
    name === '.env' ||
    name.startsWith('.env.') ||
    SECRET_FILES.has(name) ||
    SECRET_EXTENSIONS.has(ext) ||
    SECRET_WORD.test(name)
  ) {
    add('secrets')
  }
  if (name === 'codeowners') add('codeowners')
  if (
    underGithub &&
    !workflowFolder &&
    name !== 'codeowners' &&
    (ext === '.yml' || ext === '.yaml' || ext === '.json') &&
    !folders.includes('issue_template')
  ) {
    add('repo_settings')
  }
  if (name === '.gitmodules' || name === '.gitattributes') add('repo_settings')
  if (AGENT_FILES.has(name) || folders.includes('.claude') || folders.includes('.cursor')) {
    add('agent_instructions')
  }
  if (
    ext === '.tf' ||
    ext === '.tfvars' ||
    folders.includes('terraform') ||
    folders.includes('cloudformation') ||
    folders.includes('cfn')
  ) {
    add('infrastructure')
  }
  return kinds
}

/** Every changed path with a kind, one entry per path and kind, in the order given. */
export function riskFiles(paths: readonly string[]): RiskFile[] {
  return paths.flatMap((path) => classifyPath(path).map((kind): RiskFile => ({ path, kind })))
}
