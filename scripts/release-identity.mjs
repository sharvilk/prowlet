/**
 * The one committed statement of whose package this is: `release-identity.json` at the repository root, holding
 * exactly the GitHub repository (`owner/name`), the owner's handle, the author's full name and the owner name the
 * package gate hunts for in shipped files (the first word of the author's name). The package gate judges package.json,
 * the LICENSE line and the shipped files against it, the settings check defaults to its repository, and the release
 * workflow requires GITHUB_REPOSITORY and the tarball's repository to equal it. package.json is never the source, so
 * editing package.json cannot move the expectation. A fork changes this file, and also package.json's repository,
 * homepage, bugs and author and the LICENSE copyright line, which the gate checks against it.
 *
 *   node scripts/release-identity.mjs       prints `repository=<owner/name>` for the release workflow, or exits 1
 */
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const IDENTITY_FILE = 'release-identity.json'
/** The shape of an `owner/name` repository. The release workflow carries the same expression in its own text. */
export const REPOSITORY_SHAPE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/

const KEYS = ['repository', 'handle', 'author', 'ownerName']
const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * The identity the anchor states, with the package.json values it implies. Throws a sentence when the anchor is not
 * exactly the four fields, or they do not agree with each other, so a gate never expects nothing.
 *
 * @param {unknown} anchor the parsed release-identity.json
 */
export function identityOf(anchor) {
  const fail = (why) => {
    throw new Error(`${IDENTITY_FILE} ${why}`)
  }
  if (anchor === null || typeof anchor !== 'object' || Array.isArray(anchor))
    fail('is not a JSON object')
  const keys = Object.keys(anchor).sort()
  if (keys.join() !== [...KEYS].sort().join()) fail(`must hold exactly ${KEYS.join(', ')}`)
  for (const key of KEYS) {
    const value = anchor[key]
    if (typeof value !== 'string' || value === '' || value !== value.trim())
      fail(`has no plain ${key}`)
  }
  const { repository, handle, author, ownerName } = anchor
  if (!REPOSITORY_SHAPE.test(repository)) fail('repository is not owner/name')
  if (repository.split('/')[0] !== handle) fail('handle is not the owner part of repository')
  if (author.split(/\s+/)[0] !== ownerName) fail('ownerName is not the first word of author')
  const base = `https://github.com/${repository}`
  return {
    handle,
    repo: repository,
    author,
    ownerName,
    fields: {
      repository: { type: 'git', url: `git+${base}.git` },
      homepage: `${base}#readme`,
      bugs: { url: `${base}/issues` },
    },
  }
}

/** Reads and validates the anchor under `root` (the repository this script lives in by default). */
export function loadIdentity(root = defaultRoot) {
  let text
  try {
    text = readFileSync(join(root, IDENTITY_FILE), 'utf8')
  } catch {
    throw new Error(`${IDENTITY_FILE} cannot be read`)
  }
  let anchor
  try {
    anchor = JSON.parse(text)
  } catch {
    throw new Error(`${IDENTITY_FILE} is not valid JSON`)
  }
  return identityOf(anchor)
}

if (
  process.argv[1] !== undefined &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
) {
  try {
    console.log(`repository=${loadIdentity().repo}`)
  } catch (error) {
    console.error(`release-identity: ${error.message}`)
    process.exit(1)
  }
}
