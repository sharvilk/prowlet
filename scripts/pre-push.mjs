// The body of .githooks/pre-push, run only where `git config prowlet.tryFirst` is true: a branch of origin, other than
// try/**, takes only a commit whose checks GitHub says have passed. When GitHub cannot be asked, the push is refused.
// Arguments as git gives a pre-push hook: the remote's name and URL; on stdin one line per ref:
// <local ref> <local oid> <remote ref> <remote oid>.

import { CannotAsk, checksOf, originRepository, placeOf, run } from './push-lib.mjs'

const NOT_A_COMMIT = /^0+$/
const HEADS = 'refs/heads/'

const refuse = (line) => console.error(`pre-push: ${line}`)

/** Whether the push goes to origin, named or by a URL of the same host and path, however it is spelled. */
async function toOrigin(name, url) {
  if (name === 'origin') return true
  const places = []
  for (const args of [
    ['remote', 'get-url', '--push', '--all', 'origin'],
    ['config', '--get-all', 'remote.origin.url'],
    ['config', '--get-all', 'remote.origin.pushurl'],
  ]) {
    const urls = (await run('git', args)).stdout.split('\n').filter((line) => line !== '')
    places.push(...urls.map(placeOf))
  }
  return places.includes(placeOf(url))
}

async function stdin() {
  let text = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) text += chunk
  return text
}

/** The branches that would get a commit. A deletion, a tag and a trial branch are let through. */
function guarded(lines) {
  return lines
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [, sha, ref] = line.split(' ')
      if (ref === undefined) throw new CannotAsk('git gave a line this hook cannot read')
      return { sha, ref }
    })
    .filter(({ sha, ref }) => ref.startsWith(HEADS) && !NOT_A_COMMIT.test(sha))
    .map(({ sha, ref }) => ({ sha, branch: ref.slice(HEADS.length) }))
    .filter(({ branch }) => !branch.startsWith('try/'))
}

async function main([name, url]) {
  const text = await stdin()
  if (!(await toOrigin(name, url))) return 0
  const asked = new Map()
  let refused = 0
  for (const { sha, branch } of guarded(text)) {
    const short = sha.slice(0, 9)
    try {
      if (!asked.has(sha)) asked.set(sha, await checksOf(await originRepository(), sha))
      const { passed, missing } = asked.get(sha)
      if (passed) continue
      refuse(`refusing to push ${short} to ${branch}: CI has not passed for this commit`)
      for (const check of missing) console.error(`  ${check}`)
    } catch (error) {
      if (!(error instanceof CannotAsk)) throw error
      refuse(
        `refusing to push ${short} to ${branch}: GitHub could not be asked whether CI passed (${error.message})`,
      )
    }
    refused += 1
  }
  if (refused > 0) refuse('use pnpm push: it runs CI on a trial branch and pushes when it passed')
  return refused > 0 ? 1 : 0
}

try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  if (!(error instanceof CannotAsk)) throw error
  refuse(`refusing to push: ${error.message}`)
  process.exitCode = 1
}
