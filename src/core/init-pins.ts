// The repository ids `init` looks at. PRowlet records each repository's GitHub id the first time it
// reads one of its pull requests, and approves only where the recorded id is the repository's id.
//
//   each recorded id ─► ask GitHub for the repository's id now
//     │
//     ├─ recorded id reads fine and matches ─────────► nothing said
//     ├─ recorded id reads fine and differs ─────────► said, never changed: it is a different repository
//     │                                                (deleted and made again under the same name)
//     └─ recorded id cannot be read (not 1 to 20 digits) ─► shown with GitHub's current id
//           │  --yes ─────────────► recorded
//           │  at a terminal ─────► asks [y/N]; y records it, anything else leaves it
//           └─ no terminal, no --yes ─► says what it found and the command that fixes it
//
// Nothing here fails init: a repository that cannot be read from GitHub now, or a state database that
// cannot be opened, is said and left for the next init.

import { errorCodeOf } from './engineTypes.js'
import { getRepositoryId } from './github-api.js'
import type { CommandContext } from './commands.js'

const yes = (answer: string | null): boolean => /^\s*y(es)?\s*$/i.test(answer ?? '')

export async function repinStep(
  context: CommandContext,
  options: { yes: boolean; asking: boolean; account: string },
): Promise<void> {
  const { io, ports } = context
  const { app } = ports
  const say = (line: string): void => io.out(`${line}\n`)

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

  app.pinAccount(options.account)
  const http = app.github()
  for (const pin of pins) {
    let current: string | null
    try {
      current = await getRepositoryId(http, pin.repo)
    } catch {
      if (pin.repositoryId === null) {
        say(
          `${pin.repo}: PRowlet cannot read the GitHub id it recorded for this repository, and GitHub could not be read just now. Nothing was changed; run \`prowlet init\` again.`,
        )
      }
      continue
    }
    if (pin.repositoryId !== null) {
      if (current !== null && current !== pin.repositoryId) {
        say(
          `${pin.repo}: GitHub now gives this name a different repository id (${current}) from the one PRowlet recorded (${pin.repositoryId}). It may have been deleted and made again, so it is not the repository you approved for. PRowlet changed nothing and will not approve there.`,
        )
      }
      continue
    }
    if (current === null) {
      say(
        `${pin.repo}: PRowlet cannot read the GitHub id it recorded for this repository, and GitHub does not show the repository now. Nothing was changed.`,
      )
      continue
    }
    say(
      `${pin.repo}: PRowlet cannot read the GitHub id it recorded for this repository, so it posts and approves nothing there. GitHub gives it id ${current}.`,
    )
    let apply = options.yes
    if (!apply && options.asking) {
      apply = yes(await ports.setup.terminal.ask(`Record id ${current} for ${pin.repo}? [y/N] `))
      if (!apply) say(`Left ${pin.repo} as it was.`)
    } else if (!apply) {
      say(
        `Left it as it was. To record id ${current}, run \`prowlet init --yes\` or answer at a terminal.`,
      )
    }
    if (!apply) continue
    try {
      const store = await app.openStore()
      try {
        const done = store.rerecordUnreadablePin(pin.repo, current, ports.clock.now())
        say(
          done === 'recorded'
            ? `Recorded id ${current} for ${pin.repo}.`
            : `${pin.repo}: the recorded id is readable now; nothing was changed.`,
        )
      } finally {
        store.close()
      }
    } catch (error) {
      say(`${pin.repo}: the id could not be recorded (${errorCodeOf(error)}); nothing was changed.`)
    }
  }
}
