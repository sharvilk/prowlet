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
  reviewedNotes,
  repoFileName,
  repoOfFileName,
  serializeRepoNotes,
} from './memory.js'
import type { OwnerNote, ParsedNotes, RepoNotes } from './memory.js'

export const REPOS_FOLDER = 'repos'
export const LOG_FILE = 'log.md'

export type Opened = { ok: true; file: RepoNotes } | { ok: false; sentence: string }

/** One repository that has a notes file: how many notes it holds and their ids, or that the file cannot be read as notes. */
export type RepoListing =
  { repo: string; notes: number; ids: string[] } | { repo: string; notes: null }

export type NotesStore = {
  /** Every repository that has a notes file, by repository name; a file that cannot be read is listed with `notes: null`. A folder that cannot be listed is an error. */
  repos(): Promise<RepoListing[]>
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

/** Why a failed read leaves a file unused, for the owner; null for a failure that is not about the file itself. */
function unreadableWhy(error: unknown): string | null {
  switch ((error as { code?: unknown }).code) {
    case 'EBADUTF8':
      return 'it is not valid UTF-8'
    case 'ENOTFILE':
      return 'it is not a plain file'
    case 'EMLINK':
      return 'it has more than one hard link'
    default:
      return null
  }
}

export function notesStore(deps: { profile: ProfilePort; clock: Clock; rng: Rng }): NotesStore {
  const { profile, clock, rng } = deps

  async function open(repo: string): Promise<Opened> {
    const name = repoFileName(repo)
    let text: string | undefined
    try {
      text = await profile.read(`${REPOS_FOLDER}/${name}`)
    } catch (error) {
      const why = unreadableWhy(error)
      if (why === null) throw error
      return { ok: false, sentence: SENTENCES.unreadable(name, why) }
    }
    if (text === undefined) return { ok: true, file: { repo, notes: [], ignored: [] } }
    const parsed = parseRepoNotes(text, repo)
    if (parsed.kind === 'ok') return { ok: true, file: parsed.file }
    return {
      ok: false,
      sentence:
        parsed.kind === 'other-repo'
          ? SENTENCES.otherRepo(name)
          : SENTENCES.unreadable(name, parsed.why),
    }
  }

  async function appendLog(line: string): Promise<void> {
    await profile.append(LOG_FILE, `${line}\n`)
  }

  /**
   * Every repository file by its own name, read by its own header. A file whose header names another repository than
   * its name does (or whose name is not exactly the form `repoFileName` writes) is `other-repo`; one that cannot be
   * read at all is `unreadable`. One bad file never stops the others from being read. Names that are not a repository's
   * file name are not listed; a folder that cannot be listed is an error.
   */
  async function scan(): Promise<{ name: string; parsed: ParsedNotes }[]> {
    const found: { name: string; parsed: ParsedNotes }[] = []
    for (const name of await profile.list(REPOS_FOLDER)) {
      const own = repoOfFileName(name)
      if (own === null) continue
      let text: string | undefined
      try {
        text = await profile.read(`${REPOS_FOLDER}/${name}`)
      } catch (error) {
        const why = unreadableWhy(error) ?? 'it could not be read'
        found.push({ name, parsed: { kind: 'unreadable', why } })
        continue
      }
      if (text === undefined) continue
      const parsed = parseRepoNotes(text, null)
      const misnamed =
        parsed.kind === 'ok' && (own !== parsed.file.repo || repoFileName(own) !== name)
      found.push({
        name,
        parsed:
          misnamed && parsed.kind === 'ok'
            ? { kind: 'other-repo', repo: parsed.file.repo }
            : parsed,
      })
    }
    return found
  }

  return {
    list: open,

    async repos() {
      const listed = new Map<string, RepoListing>()
      for (const { name, parsed } of await scan()) {
        const repo = parsed.kind === 'ok' ? parsed.file.repo : repoOfFileName(name)
        if (repo === null) continue
        listed.set(
          repo,
          parsed.kind === 'ok'
            ? { repo, notes: parsed.file.notes.length, ids: parsed.file.notes.map((n) => n.id) }
            : { repo, notes: null },
        )
      }
      return [...listed.values()].sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0))
    },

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
 * What the window may use of the notes: the reads and nothing that writes. It is built from the two read methods, so
 * no write is reachable from it.
 */
export type ApiNotes = Pick<NotesStore, 'list' | 'repos'>

export function readOnlyNotes(profile: ProfilePort): ApiNotes {
  const store = notesStore({ profile, clock: { now: () => 0 }, rng: { next: () => 0 } })
  return { list: (repo) => store.list(repo), repos: () => store.repos() }
}

/**
 * The notes a review is given for one repository, at most `REPO_NOTES_MAX` of them (the newest, when a hand-edited
 * file holds more; `capped` says so), with the repository the file itself says it belongs to (`repo`, from its first
 * line, not the one it was looked up for), or `ok: false` when they cannot be read (a file that is not readable, one that
 * names another repository, or a folder the program cannot open). It never throws: a review runs without notes rather
 * than not at all.
 */
export async function notesForReview(
  profile: ProfilePort,
  repo: string,
): Promise<{ ok: true; notes: OwnerNote[]; repo: string; capped: boolean } | { ok: false }> {
  try {
    const opened = await notesStore({
      profile,
      clock: { now: () => 0 },
      rng: { next: () => 0 },
    }).list(repo)
    if (!opened.ok) return { ok: false }
    const { repo: filed } = opened.file
    const { notes, capped } = reviewedNotes(opened.file.notes)
    return { ok: true, notes, repo: filed, capped }
  } catch {
    return { ok: false }
  }
}
