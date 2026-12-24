// The repository ids `init` looks at. PRowlet records each repository's GitHub id the first time it reads one of its
// pull requests, and approves only where the recorded id is the repository's id. An id that cannot be read says
// nothing about which repository it was for, so re-recording it is the owner's own decision, made with the evidence
// in front of them.
//
//   recorded ids ─► the ones for repositories still watched (the rest are named in one line, not read)
//     │
//     ▼  each: GitHub's answer for the name, redirects not followed, 8 s each and 30 s in all
//     ├─ no answer in time / refused / unusable ─► counted, said once, nothing changed
//     ├─ recorded id reads fine ─► only a different id is said (the ids differ; nothing changed)
//     └─ recorded id cannot be read
//          ├─ redirect, nothing there, or a full name that is not the pinned name ─► said, nothing changed
//          ├─ any record of PRowlet's own (outcomes, approval holds) carries another id ─► refused, nothing changed
//          └─ otherwise, after every read, shows name, address, creation date, id and whether a record of an
//             approval PRowlet made confirms the id (other outcomes repeat what GitHub said at the time), then
//               interactive terminal, no --yes ─► asks [y/N]; only y records it
//               --yes, or no terminal ──────────► says re-recording needs the owner's own answer at a terminal
//
// Nothing here can fail init or change its exit code.

import { resolveUnpinnedConfig } from './config.js'
import type { CommandContext } from './commands.js'
import { errorCodeOf } from './engineTypes.js'
import { getRepository } from './github-api.js'
import { GithubError } from './github-errors.js'
import { cleanText } from './github-parse.js'
import type { RepositoryFacts } from './github-parse.js'
import type { GithubHttp, RecordedRepositoryIds } from './watch-ports.js'
import { resolveRepo } from './watch-scope.js'

/** The longest one read of GitHub may take, and the longest all of them may take together. */
export const READ_LIMIT_MS = 8_000
export const TOTAL_LIMIT_MS = 30_000
const NAMED_AT_MOST = 6

const yes = (answer: string | null): boolean => /^\s*y(es)?\s*$/i.test(answer ?? '')

const names = (repos: readonly string[]): string =>
  repos.length <= NAMED_AT_MOST
    ? repos.join(', ')
    : `${repos.slice(0, NAMED_AT_MOST).join(', ')} and ${repos.length - NAMED_AT_MOST} more`

type Answer = RepositoryFacts | 'missing' | 'redirected'
type Read = { kind: 'answered'; answer: Answer } | { kind: 'failed'; why: string }
type Say = (line: string) => void
type Options = {
  yes: boolean
  account: string
  /** Hears each repository whose id was recorded. */
  recorded?: (repo: string) => void
}

export async function repinStep(context: CommandContext, options: Options): Promise<void> {
  const say: Say = (line) => context.io.out(`${line}\n`)
  try {
    await look(context, options, say)
  } catch (error) {
    say(
      `Recorded repository ids could not be checked (${errorCodeOf(error)}); nothing was changed.`,
    )
  }
}

async function look(context: CommandContext, options: Options, say: Say): Promise<void> {
  const { ports } = context
  const { app } = ports

  let pins: { repo: string; repositoryId: string | null }[]
  try {
    const store = await app.openStateReadOnly()
    try {
      pins = store.listPins()
    } finally {
      store.close()
    }
  } catch {
    return
  }
  if (pins.length === 0) return

  const file = await app.readConfig()
  const resolved =
    file.kind === 'text' ? resolveUnpinnedConfig(file.text, app.systemTimeZone()) : null
  const watched = (repo: string): boolean =>
    resolved?.ok === true && resolveRepo(resolved.config.watch, repo).allowed
  const unwatched = pins.filter((p) => !watched(p.repo)).map((p) => p.repo)
  if (unwatched.length > 0) {
    say(
      `Recorded ids for repositories PRowlet does not watch were not checked: ${names(unwatched)}.`,
    )
  }
  const checking = pins.filter((p) => watched(p.repo))
  if (checking.length === 0) return

  app.pinAccount(options.account)
  const http = app.github()
  const stop = new AbortController()
  let over = false
  const outOfTime = ports.deadlines.sleep(TOTAL_LIMIT_MS, stop.signal).then(() => {
    over = true
  })
  const unchecked: string[] = []
  const offers: Offer[] = []
  try {
    for (const pin of checking) {
      const read: Read = over
        ? { kind: 'failed', why: 'out of time' }
        : await within(context, http, pin.repo, outOfTime)
      if (read.kind === 'failed') {
        if (pin.repositoryId === null) {
          say(
            `${pin.repo}: PRowlet cannot read the GitHub id it recorded for this repository, and GitHub could not be checked just now (${read.why}). Nothing was changed; run \`prowlet init\` again.`,
          )
        } else unchecked.push(pin.repo)
        continue
      }
      const { answer } = read
      if (pin.repositoryId !== null) {
        if (typeof answer === 'string' || !sameName(answer, pin.repo)) continue
        if (answer.id !== pin.repositoryId) {
          say(
            `${pin.repo}: the repository id PRowlet recorded (${pin.repositoryId}) is not the id GitHub gives this name now (${answer.id}). PRowlet changed nothing and does not approve there.`,
          )
        }
        continue
      }
      const offer = await assess(context, pin.repo, answer, say)
      if (offer !== null) offers.push(offer)
    }
  } finally {
    stop.abort()
  }
  if (unchecked.length > 0) {
    say(
      `Could not check ${unchecked.length} recorded repository id${unchecked.length === 1 ? '' : 's'} against GitHub (${names(unchecked)}); nothing was changed.`,
    )
  }
  // Asked after every read, so the time the owner takes over a question never counts against the reads.
  for (const offer of offers) {
    if ((await ask(context, offer, options, say)) === 'cancelled') break
  }
}

const sameName = (facts: RepositoryFacts, repo: string): boolean =>
  facts.fullName.toLowerCase() === repo

/** One read of the repository by name, ended by the per-read limit or the overall one. */
async function within(
  context: CommandContext,
  http: GithubHttp,
  repo: string,
  outOfTime: Promise<void>,
): Promise<Read> {
  const reading = new AbortController()
  const limit = new AbortController()
  const failed = (why: string) => (): Read => ({ kind: 'failed', why })
  try {
    const read = getRepository(http, repo, reading.signal).then(
      (found): Read => ({
        kind: 'answered',
        answer: found.kind === 'found' ? found.facts : found.kind,
      }),
      (error): Read => ({ kind: 'failed', why: whyNot(error) }),
    )
    const slow = context.ports.deadlines
      .sleep(READ_LIMIT_MS, limit.signal)
      .then(failed('GitHub did not answer in time'))
    return await Promise.race([read, slow, outOfTime.then(failed('out of time'))])
  } finally {
    reading.abort()
    limit.abort()
  }
}

/** Why a read gave no answer: the sentence of the failure (a status, a refusal, an answer that was not what was asked for), cleaned. */
function whyNot(error: unknown): string {
  return error instanceof GithubError ? cleanText(error.message, 200) : errorCodeOf(error)
}

/** An unreadable id for which GitHub's answer and PRowlet's own records agree, ready to be put to the owner. */
type Offer = { repo: string; answer: RepositoryFacts; confirmed: boolean }

const headOf = (repo: string): string =>
  `${repo}: PRowlet cannot read the GitHub id it recorded for this repository, so it posts and approves nothing there.`

async function assess(
  context: CommandContext,
  repo: string,
  answer: Answer,
  say: Say,
): Promise<Offer | null> {
  const head = headOf(repo)
  if (answer === 'missing') {
    say(`${head} GitHub does not show a repository by that name now. Nothing was changed.`)
    return null
  }
  if (answer === 'redirected') {
    say(
      `${head} GitHub sends that name somewhere else (the repository was renamed or moved), so PRowlet cannot tell which repository it was. Nothing was changed.`,
    )
    return null
  }
  if (!sameName(answer, repo)) {
    say(
      `${head} GitHub answers for that name with a repository called ${cleanText(answer.fullName, 100)}. Nothing was changed.`,
    )
    return null
  }

  let records: RecordedRepositoryIds
  try {
    const store = await context.ports.app.openStateReadOnly()
    try {
      records = store.listRecordedRepositoryIds(repo)
    } finally {
      store.close()
    }
  } catch {
    say(`${head} PRowlet's own records could not be read. Nothing was changed.`)
    return null
  }
  const other = records.all.find((id) => id !== answer.id)
  if (other !== undefined) {
    say(
      `${head} PRowlet's own records for this name carry the id ${other}, and GitHub gives ${answer.id}: this is not the repository PRowlet worked on. Nothing was changed.`,
    )
    return null
  }
  return { repo, answer, confirmed: records.approvalBacked.length > 0 }
}

async function ask(
  context: CommandContext,
  { repo, answer, confirmed }: Offer,
  options: Options,
  say: Say,
): Promise<'answered' | 'cancelled'> {
  const { ports } = context
  const { app, setup } = ports
  const head = headOf(repo)
  const created = /^\d{4}-\d{2}-\d{2}/.exec(answer.createdAt)?.[0]
  const url = answer.htmlUrl.startsWith('https://github.com/') ? answer.htmlUrl : null
  say(head)
  say(
    `  GitHub names it ${answer.fullName}${url === null ? '' : ` (${url})`}, id ${answer.id}${created === undefined ? '' : `, created ${created}`}.`,
  )
  say(
    confirmed
      ? "  PRowlet's records of its own approvals for this name carry the same id."
      : '  No record of an approval PRowlet made for this name confirms it. Check the creation date: a repository deleted and made again under this name has a new id and a recent creation date, and recording this id lets PRowlet approve there.',
  )
  if (options.yes || !setup.terminal.interactive) {
    say(
      '  Left it as it was. Recording an id needs your own answer at a terminal: run `prowlet init` there, without --yes.',
    )
    return 'answered'
  }
  const answered = await setup.terminal.ask(
    `Is this the repository you approved for? Record id ${answer.id} for ${repo}? [y/N] `,
  )
  // no answer at all: the question was cancelled, and whoever asked says what was left
  if (answered === null) return 'cancelled'
  if (!yes(answered)) {
    say(`Left ${repo} as it was.`)
    return 'answered'
  }
  try {
    const store = await app.openStore()
    try {
      const done = store.rerecordUnreadablePin(repo, answer.id, ports.clock.now())
      if (done === 'recorded') options.recorded?.(repo)
      say(
        done === 'recorded'
          ? `Recorded id ${answer.id} for ${repo}.`
          : done === 'readable'
            ? `${repo}: the recorded id reads fine now; nothing was changed.`
            : `${repo}: the recorded id was removed in the meantime; nothing was changed.`,
      )
    } finally {
      store.close()
    }
  } catch (error) {
    say(`${repo}: the id could not be recorded (${errorCodeOf(error)}); nothing was changed.`)
  }
  return 'answered'
}
