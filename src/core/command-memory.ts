// `prowlet remember <owner/repo> "<fact>"`, `prowlet memory <owner/repo>` and `prowlet memory remove <id>`: the notes
// the owner keeps about a repository, as plain files in the state folder's `profile/`. Nothing is asked of GitHub.
// Adding or removing a note also leaves one row in `prowlet log` (the note's id and the repository, never its text),
// written best effort: a state database that cannot be opened never undoes a note. Every review is told the notes of
// its own repository before it starts (the finders only); the state database is opened read-only to show when each
// note was last used.
//
//   remember acme/api "SQL migrations are applied by hand"   a repository on the allow-list; one line of text
//   memory acme/api                                          every note with its id, when it was written, where it
//                                                            came from and when it was last used (or "never")
//   memory remove m-3f9a1c20                                 takes the note out of its file; log.md keeps a line
//
// Exit codes: 0 done, 1 refused (a limit, a file that cannot be used, an unknown id), 2 a command line or a
// repository that is not understood.

import type { CommandContext } from './commands.js'
import { errorCodeOf } from './engineTypes.js'
import {
  SENTENCES,
  NOTE_ID_PATTERN,
  checkFact,
  isKnownOrigin,
  isoSeconds,
  repoKey,
} from './memory.js'
import { notesStore } from './memoryStore.js'
import type { OwnerNote } from './memory.js'
import type { WatchStore } from './watch-ports.js'
import type { EventKind } from './watch-types.js'
import { resolveRepo } from './watch-scope.js'
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, loadConfig, usage } from './command-common.js'

const REMEMBER_SYNOPSIS = 'remember <owner/repo> "<fact>"'
const MEMORY_SYNOPSIS = 'memory <owner/repo> | memory remove <id>'
/** What `from` says for a note typed with `remember`. */
export const REMEMBER_SOURCE = 'remember'

const refuse = (context: CommandContext, sentence: string): number => {
  context.io.err(`prowlet: ${sentence}\n`)
  return EXIT_FAILED
}

/** Runs `work`; a file that cannot be read or written becomes one line with its error code, never the error's text. */
async function guarded(context: CommandContext, work: () => Promise<number>): Promise<number> {
  try {
    return await work()
  } catch (error) {
    return refuse(context, `the notes could not be read or written (${errorCodeOf(error)})`)
  }
}

const storeOf = (context: CommandContext): ReturnType<typeof notesStore> =>
  notesStore({
    profile: context.ports.app.profile,
    clock: context.ports.clock,
    rng: context.ports.rng,
  })

/**
 * Leaves the history row for a note: the id and the repository only, never the note's text. With the caller's open
 * `store` the row goes there. Without one it goes into the state database only when that already exists (a note kept
 * before the first start leaves no database behind), and a database that cannot be opened or written is passed over:
 * the note is already kept or removed, and the row is only a record of it.
 */
export async function logNote(
  context: CommandContext,
  kind: Extract<EventKind, 'note_added' | 'note_removed'>,
  repo: string,
  id: string,
  store?: Pick<WatchStore, 'addEvent'>,
): Promise<void> {
  const event = {
    kind,
    repo,
    number: null,
    headSha: null,
    detail: `you ${kind === 'note_added' ? 'kept' : 'removed'} note ${id}`,
  }
  const now = context.ports.clock.now()
  if (store !== undefined) {
    try {
      store.addEvent(event, now)
    } catch {
      // the note is kept; the row is only its record
    }
    return
  }
  try {
    // opening the store would create the database, so look first
    if (!(await context.ports.setup.files.exists(context.ports.app.paths.state))) return
    const opened = await context.ports.app.openStore()
    try {
      opened.addEvent(event, now)
    } finally {
      opened.close()
    }
  } catch {
    // no state database yet, or it is locked: the note is kept; the row is only its record
  }
}

type Used = Map<string, { lastUsedAt: number; timesShown: number; timesSetAside: number }> | null

/** When each note was last given to a review; empty before the state database exists, null when it cannot be read. */
async function noteUse(context: CommandContext): Promise<Used> {
  try {
    // Before the first review there is no state database, so no note was ever used.
    if (!(await context.ports.setup.files.exists(context.ports.app.paths.state))) return new Map()
    const reader = await context.ports.app.openStateReadOnly()
    try {
      return new Map(reader.listNoteUse().map((u) => [u.noteId, u]))
    } finally {
      reader.close()
    }
  } catch {
    return null
  }
}

function lastUsed(used: Used, id: string): string {
  if (used === null) return 'unknown (the state database could not be read)'
  const row = used.get(id)
  return row === undefined
    ? 'never'
    : `${isoSeconds(row.lastUsedAt)} (${row.timesShown} ${row.timesShown === 1 ? 'review' : 'reviews'})`
}

/** How many findings a note has set aside, as the line that follows a note says it; empty when none. */
function setAsideCount(used: Used, id: string): string {
  const count = used?.get(id)?.timesSetAside ?? 0
  return count === 0 ? '' : ` · set aside ${count} ${count === 1 ? 'finding' : 'findings'}`
}

/**
 * Keeps one note for a repository on behalf of another command (`dismiss-finding --remember`). A note with the same
 * text already kept for the repository is not written again. A file that cannot be read or written comes back as a
 * sentence with the error code, never the error's text.
 */
export async function keepNote(
  context: CommandContext,
  repo: string,
  fact: string,
  from: string,
  store?: Pick<WatchStore, 'addEvent'>,
): Promise<{ ok: true; note: OwnerNote; already: boolean } | { ok: false; sentence: string }> {
  try {
    const notes = storeOf(context)
    const checked = checkFact(fact)
    if (!checked.ok) return checked
    const opened = await notes.list(repo)
    if (!opened.ok) return opened
    const same = opened.file.notes.find((note) => note.fact === checked.fact)
    if (same !== undefined) return { ok: true, note: same, already: true }
    const added = await notes.add(repo, fact, from)
    if (!added.ok) return added
    await logNote(context, 'note_added', repo, added.note.id, store)
    return { ok: true, note: added.note, already: false }
  } catch (error) {
    return { ok: false, sentence: `the notes could not be read or written (${errorCodeOf(error)})` }
  }
}

export async function rememberCommand(context: CommandContext): Promise<number> {
  const [text, fact, ...rest] = context.args
  if (text === undefined || fact === undefined || rest.length > 0) {
    return usage(context, REMEMBER_SYNOPSIS)
  }
  const repo = repoKey(text)
  if (repo === null) return usage(context, REMEMBER_SYNOPSIS)

  const loaded = await loadConfig(context)
  if (!loaded.ok) return loaded.code
  if (!resolveRepo(loaded.config.watch, repo).allowed) {
    context.io.err(`prowlet: ${SENTENCES.notWatched(repo)}\n`)
    return EXIT_USAGE
  }

  return guarded(context, async () => {
    const added = await storeOf(context).add(repo, fact, REMEMBER_SOURCE)
    if (!added.ok) return refuse(context, added.sentence)
    await logNote(context, 'note_added', repo, added.note.id)
    context.io.out(
      `noted ${added.note.id} for ${repo}; the next review of a pull request in it is told about it\n`,
    )
    return EXIT_OK
  })
}

export async function memoryCommand(context: CommandContext): Promise<number> {
  const [first, second, ...rest] = context.args
  if (first === undefined) return usage(context, MEMORY_SYNOPSIS)
  if (first === 'remove') {
    if (second === undefined || rest.length > 0 || !NOTE_ID_PATTERN.test(second)) {
      return usage(context, MEMORY_SYNOPSIS)
    }
    return guarded(context, async () => {
      const removed = await storeOf(context).remove(second)
      if (!removed.ok) return refuse(context, removed.sentence)
      await logNote(context, 'note_removed', removed.repo, removed.note.id)
      context.io.out(
        `removed ${removed.note.id} from ${removed.repo}; profile/log.md keeps a line with its text\n`,
      )
      return EXIT_OK
    })
  }

  const repo = repoKey(first)
  if (repo === null || second !== undefined) return usage(context, MEMORY_SYNOPSIS)
  return guarded(context, async () => {
    const opened = await storeOf(context).list(repo)
    if (!opened.ok) return refuse(context, opened.sentence)
    const { notes, ignored } = opened.file
    const used = await noteUse(context)
    if (notes.length === 0) {
      context.io.out(`${repo}: no notes; add one with prowlet remember ${repo} "<fact>"\n`)
    } else {
      context.io.out(`${repo}: ${notes.length} ${notes.length === 1 ? 'note' : 'notes'}\n`)
      for (const note of notes) {
        const scope = [
          ...(note.categories === undefined ? [] : [`categories ${note.categories.join(', ')}`]),
          ...(note.paths === undefined ? [] : [`paths ${note.paths.join(', ')}`]),
        ]
        context.io.out(
          `${note.id}  ${note.fact}\n    written ${note.added} · from ${note.from}${isKnownOrigin(note.from) ? '' : ' (not an origin this version writes)'} · last used ${lastUsed(used, note.id)}${setAsideCount(used, note.id)}\n${scope.length === 0 ? '' : `    may set aside only: ${scope.join(' · ')}\n`}`,
        )
      }
    }
    for (const entry of ignored) {
      context.io.out(`ignored: line ${entry.line} (${entry.why}); it stays in the file as it is\n`)
    }
    return EXIT_OK
  })
}
