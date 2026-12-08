// The pure parts of approval-probe.mjs: reading the command line and refusing a repository that is not a
// throwaway one. No network, no clock, nothing started.

/** The only repositories the probe will touch: a name that ends in this. */
export const THROWAWAY_SUFFIX = '-approval-test'

/** The login rule of `src/core/github-parse.ts` (`USER_LOGIN`); a test pins the two to the same source. */
export const ACCOUNT_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})$/

const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/

export const USAGE =
  'usage: node scripts/approval-probe.mjs --repo owner/name-approval-test --pr N --account <login> [--owner <login>] [--wait-minutes M] [--poll-seconds S]'

/**
 * `{ repo, number, account, owner, waitMinutes, pollSeconds }` from the arguments, or `{ error }` with the one sentence to print.
 * The repository has to be `owner/name` with a name ending in `-approval-test`; anything else is refused.
 */
export function parseArgs(argv) {
  const values = new Map()
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]
    const value = argv[i + 1]
    if (
      !['--repo', '--pr', '--account', '--owner', '--wait-minutes', '--poll-seconds'].includes(
        flag ?? '',
      )
    ) {
      return { error: `unknown argument ${JSON.stringify(flag)}; ${USAGE}` }
    }
    if (value === undefined || value.startsWith('--') || values.has(flag)) {
      return { error: `${flag} needs one value, given once; ${USAGE}` }
    }
    values.set(flag, value)
  }
  const repo = values.get('--repo')
  const pr = values.get('--pr')
  const account = values.get('--account')
  if (repo === undefined || pr === undefined || account === undefined) return { error: USAGE }
  if (!ACCOUNT_LOGIN.test(account)) return { error: `--account must be a GitHub login; ${USAGE}` }
  if (!REPO.test(repo)) return { error: `--repo must be written owner/name; ${USAGE}` }
  const name = repo.split('/')[1] ?? ''
  if (!name.endsWith(THROWAWAY_SUFFIX) || name === THROWAWAY_SUFFIX) {
    return {
      error: `refusing ${repo}: the probe only touches a repository whose name ends in ${THROWAWAY_SUFFIX}`,
    }
  }
  if (!/^[1-9][0-9]{0,8}$/.test(pr))
    return { error: `--pr must be a pull request number; ${USAGE}` }
  const whole = (flag, fallback, max) => {
    const raw = values.get(flag)
    if (raw === undefined) return fallback
    return /^[1-9][0-9]{0,5}$/.test(raw) && Number(raw) <= max ? Number(raw) : null
  }
  const waitMinutes = whole('--wait-minutes', 10, 120)
  const pollSeconds = whole('--poll-seconds', 15, 600)
  if (waitMinutes === null) return { error: `--wait-minutes must be a whole number from 1 to 120` }
  if (pollSeconds === null) return { error: `--poll-seconds must be a whole number from 1 to 600` }
  const owner = values.get('--owner')
  if (owner !== undefined && owner.toLowerCase() !== repo.split('/')[0]?.toLowerCase()) {
    return {
      error: `--owner ${owner} is not the owner of ${repo}; it must name that owner exactly`,
    }
  }
  return {
    repo: repo.toLowerCase(),
    number: Number(pr),
    account,
    owner: owner?.toLowerCase() ?? null,
    waitMinutes,
    pollSeconds,
  }
}

/**
 * Whether the probe may touch a repository: its owner is the signed-in `gh` account, or the person said so with
 * `--owner <login>` naming that owner. Returns null when it may, else the sentence to print.
 */
export function ownerProblem(repo, login, explicitOwner) {
  const owner = (repo.split('/')[0] ?? '').toLowerCase()
  if (typeof login === 'string' && login.toLowerCase() === owner) return null
  if (explicitOwner !== null && explicitOwner === owner) return null
  return `refusing ${repo}: its owner is not the signed-in account; pass --owner ${owner} if a throwaway repository of someone else's is meant`
}
