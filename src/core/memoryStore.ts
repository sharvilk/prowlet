// The owner's notes, read and written through the profile port: one file per repository and a log of what was
// added and removed.
//
//   add(repo, fact, from) ──► checks ──► repos/<owner>__<name>.md rewritten whole ──► one line in log.md
//   list(repo)            ──► the notes, the entries set aside, or a sentence for a file that cannot be read
//   remove(id)            ──► log line (with the text) first, then the file rewritten without the entry
//
// A file the program cannot read, or one that names another repository, is never overwritten: the owner
// fixes it by hand. The log keeps the text of a removed note, so a removal can be undone by hand.

import type { Clock, ProfilePort, Rng } from './ports.js'
import {
  REPO_NOTES_MAX,
  SENTENCES,
  checkFact,
  checkProvenance,
  isoSeconds,
  mintId,
  parseRepoNotes,
  repoFileName,
  repoOfFileName,
  serializeRepoNotes,
} from './memory.js'
import type { OwnerNote, ParsedNotes, RepoNotes } from './memory.js'

export const REPOS_FOLDER = 'repos'
export const LOG_FILE = 'log.md'
const LOG_TITLE = '# Notes log\n\nWhat was added to and removed from the notes, newest last.\n\n'

export type Opened = { ok: true; file: RepoNotes } | { ok: false; sentence: string }

export type NotesStore = {
  /** The repository's notes, or a sentence when its file cannot be used. A repository with no file has no notes. */
  list(repo: string): Promise<Opened>
  /** Adds one note written by the owner. `from` says which owner action it came from. */
  add(
    repo: string,
    text: string,
    from: string,
  ): Promise<{ ok: true; note: OwnerNote } | { ok: false; sentence: string }>
  /** Removes the note with this id, wherever it is. */
  remove(
    id: string,
  ): Promise<{ ok: true; repo: string; note: OwnerNote } | { ok: false; sentence: string }>
}

const pathOf = (repo: string): string => `${REPOS_FOLDER}/${repoFileName(repo)}`

export function notesStore(deps: { profile: ProfilePort; clock: Clock; rng: Rng }): NotesStore {
  const { profile, clock, rng } = deps

  async function open(repo: string): Promise<Opened> {
    const name = repoFileName(repo)
    const text = await profile.read(`${REPOS_FOLDER}/${name}`)
    if (text === undefined) return { ok: true, file: { repo, notes: [], ignored: [] } }
    const parsed = parseRepoNotes(text, repo)
    if (parsed.kind === 'ok') return { ok: true, file: parsed.file }
    return {
      ok: false,
      sentence:
        parsed.kind === 'other-repo' ? SENTENCES.otherRepo(name) : SENTENCES.unreadable(name),
    }
  }

  async function appendLog(line: string): Promise<void> {
    const before = (await profile.read(LOG_FILE)) ?? LOG_TITLE
    await profile.write(LOG_FILE, `${before}${line}\n`)
  }

  /** The file by its own name, read by its own header; a file under another repository's name is `other-repo`. */
  async function readByName(name: string): Promise<ParsedNotes | undefined> {
    const text = await profile.read(`${REPOS_FOLDER}/${name}`)
    if (text === undefined) return undefined
    const parsed = parseRepoNotes(text, null)
    if (parsed.kind === 'ok' && repoOfFileName(name) !== parsed.file.repo) {
      return { kind: 'other-repo', repo: parsed.file.repo }
    }
    return parsed
  }

  /** Every id in use in any repository's file, so an id is never reused. */
  async function takenIds(): Promise<Set<string>> {
    const taken = new Set<string>()
    for (const name of await profile.list(REPOS_FOLDER)) {
      const text = await profile.read(`${REPOS_FOLDER}/${name}`)
      const parsed = text === undefined ? undefined : parseRepoNotes(text, null)
      if (parsed?.kind === 'ok') for (const n of parsed.file.notes) taken.add(n.id)
    }
    return taken
  }

  return {
    list: open,

    async add(repo, text, from) {
      const origin = checkProvenance(from)
      if (!origin.ok) return origin
      const checked = checkFact(text)
      if (!checked.ok) return checked
      const opened = await open(repo)
      if (!opened.ok) return opened
      const { file } = opened
      if (file.notes.length >= REPO_NOTES_MAX)
        return { ok: false, sentence: SENTENCES.tooMany(repo) }
      const id = mintId(rng, await takenIds())
      if (id === null) return { ok: false, sentence: SENTENCES.noFreeId }
      const note: OwnerNote = {
        id,
        fact: checked.fact,
        from: origin.from,
        added: isoSeconds(clock.now()),
      }
      await profile.write(
        pathOf(repo),
        serializeRepoNotes({ ...file, notes: [...file.notes, note] }),
      )
      await appendLog(`- ${note.added} added ${id} to ${repo} (from ${note.from}): ${note.fact}`)
      return { ok: true, note }
    },

    async remove(id) {
      for (const name of await profile.list(REPOS_FOLDER)) {
        const parsed = await readByName(name)
        if (parsed?.kind !== 'ok') continue
        const note = parsed.file.notes.find((n) => n.id === id)
        if (note === undefined) continue
        const { repo } = parsed.file
        await appendLog(
          `- ${isoSeconds(clock.now())} removed ${id} from ${repo} (written ${note.added}, from ${note.from}): ${note.fact}`,
        )
        await profile.write(
          pathOf(repo),
          serializeRepoNotes({
            ...parsed.file,
            notes: parsed.file.notes.filter((n) => n.id !== id),
          }),
        )
        return { ok: true, repo, note }
      }
      return { ok: false, sentence: `no note ${id}; see prowlet memory <owner/repo>` }
    },
  }
}
