// The owner's notes, read and written through the profile port: one file per repository and a log of what was
// added and removed.
//
//   add(repo, fact, from) ──► checks ──► one line in log.md ──► repos/<owner>__<name>.md rewritten whole
//   list(repo)            ──► the notes, the entries set aside, or a sentence for a file that cannot be read
//   remove(id)            ──► log line (with the text) first, then the file rewritten without the entry
//
// A change appends its log line first and rewrites the file second, so a log that cannot be written stops it with
// nothing stored.
//
// A file the program cannot read, or one that names another repository, is never overwritten: the owner
// fixes it by hand. The log keeps the text of a removed note, so a removal can be undone by hand.

import type { Clock, ProfilePort, Rng } from './ports.js'
import {
  REPO_NOTES_MAX,
  SENTENCES,
  checkFact,
  checkNewProvenance,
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
    await profile.append(LOG_FILE, `${line}\n`)
  }

  /**
   * Every repository file by its own name, read by its own header. A file under another repository's name is
   * `other-repo`; one that cannot be read at all is `unreadable`. Names that are not a repository's file name are not
   * listed.
   */
  async function scan(): Promise<{ name: string; parsed: ParsedNotes }[]> {
    const found: { name: string; parsed: ParsedNotes }[] = []
    for (const name of await profile.list(REPOS_FOLDER)) {
      if (repoOfFileName(name) === null) continue
      let text: string | undefined
      try {
        text = await profile.read(`${REPOS_FOLDER}/${name}`)
      } catch (error) {
        if ((error as { code?: unknown }).code !== 'ENOTFILE') throw error
        found.push({ name, parsed: { kind: 'unreadable' } })
        continue
      }
      if (text === undefined) continue
      const parsed = parseRepoNotes(text, null)
      found.push({
        name,
        parsed:
          parsed.kind === 'ok' && repoOfFileName(name) !== parsed.file.repo
            ? { kind: 'other-repo', repo: parsed.file.repo }
            : parsed,
      })
    }
    return found
  }

  return {
    list: open,

    async add(repo, text, from) {
      const origin = checkNewProvenance(from)
      if (!origin.ok) return origin
      const checked = checkFact(text)
      if (!checked.ok) return checked
      const opened = await open(repo)
      if (!opened.ok) return opened
      const { file } = opened
      if (file.notes.length >= REPO_NOTES_MAX)
        return { ok: false, sentence: SENTENCES.tooMany(repo) }
      const taken = new Set<string>()
      for (const { parsed } of await scan()) {
        if (parsed.kind === 'ok') for (const n of parsed.file.notes) taken.add(n.id)
      }
      const id = mintId(rng, taken)
      if (id === null) return { ok: false, sentence: SENTENCES.noFreeId }
      const note: OwnerNote = {
        id,
        fact: checked.fact,
        from: origin.from,
        added: isoSeconds(clock.now()),
      }
      // The log line goes first: a log that cannot be written stops the command with nothing stored, so a retry
      // never leaves two copies of the note.
      await appendLog(`- ${note.added} added ${id} to ${repo} (from ${note.from}): ${note.fact}`)
      await profile.write(
        pathOf(repo),
        serializeRepoNotes({ ...file, notes: [...file.notes, note] }),
      )
      return { ok: true, note }
    },

    async remove(id) {
      const scanned = await scan()
      const holders = scanned.filter(
        ({ parsed }) => parsed.kind === 'ok' && parsed.file.notes.some((n) => n.id === id),
      )
      if (holders.length > 1) {
        return {
          ok: false,
          sentence: SENTENCES.ambiguousId(
            id,
            holders.map((h) => h.name),
          ),
        }
      }
      const holder = holders[0]
      if (holder === undefined || holder.parsed.kind !== 'ok') {
        const unusable = scanned.filter(({ parsed }) => parsed.kind !== 'ok').map((f) => f.name)
        return { ok: false, sentence: SENTENCES.noSuchNote(id, unusable) }
      }
      const { file } = holder.parsed
      const note = file.notes.find((n) => n.id === id) as OwnerNote
      await appendLog(
        `- ${isoSeconds(clock.now())} removed ${id} from ${file.repo} (written ${note.added}, from ${note.from}): ${note.fact}`,
      )
      await profile.write(
        pathOf(file.repo),
        serializeRepoNotes({ ...file, notes: file.notes.filter((n) => n.id !== id) }),
      )
      return { ok: true, repo: file.repo, note }
    },
  }
}

/**
 * The notes a review is given for one repository, or `ok: false` when they cannot be read (a file that is not
 * readable, one that names another repository, or a folder the program cannot open). It never throws: a review
 * runs without notes rather than not at all.
 */
export async function notesForReview(
  profile: ProfilePort,
  repo: string,
): Promise<{ ok: true; notes: OwnerNote[] } | { ok: false }> {
  try {
    const opened = await notesStore({
      profile,
      clock: { now: () => 0 },
      rng: { next: () => 0 },
    }).list(repo)
    return opened.ok ? { ok: true, notes: opened.file.notes } : { ok: false }
  } catch {
    return { ok: false }
  }
}
