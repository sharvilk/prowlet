// The last look at everything PRowlet is about to write to GitHub. The text was cleaned when the finding was
// read; this looks again at the finished strings, whatever built them, so a new sentence or a stored record
// cannot carry a secret or a fact of this computer out. `ports/app.ts` wraps the one writer it builds in it.
//
//   publisher ─► lastLook ─► githubWriter ─► GitHub
//                  body, each comment's body, the dismissal message: token shapes and local facts become markers
//                  PRowlet's own links to files at a commit: left as they are (GitHub already shows the file)
//                  a comment's rooted path: the write is refused (a path cannot be rewritten)

import { addKinds, redactHomePaths, redactShapes } from './redact.js'
import type { RedactionKinds } from './redact.js'
import type { CreatePendingReview, ReviewWriter, WriteFailure } from './review-writer-types.js'

export const LAST_LOOK_REFUSED =
  'a comment in the review was on a full path of a computer, so nothing was sent to GitHub'

/**
 * A rooted path, which no diff holds: a repository's own paths are relative. Only such a comment path refuses a
 * write; any other, `C:\...` included, can be a file of the pull request, which GitHub already shows.
 */
export const refusedPath = (path: string): boolean => path.startsWith('/')

/** The pull request a write was for. */
export type LookedAt = { repo: string; number: number }

/** The links PRowlet writes to a file at a commit of the reviewed repository, label and address. */
const ownLinks = (repo: string): RegExp => {
  const name = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(
    String.raw`(\[(?:[^[\]\n]|\[[^[\]\n]*\]){0,1100}\]\(https://github\.com/${name}/blob/[0-9a-f]{40}/(?:[^\s()]|\([^\s()]*\))*\))`,
  )
}

/**
 * A finished text as it may leave, with what was taken out of it by kind: values that are secrets by their own
 * shape, and this computer's facts. With `repo`, PRowlet's links into that repository are left as they are.
 */
export function lookAt(text: string, repo?: string): { text: string; kinds: RedactionKinds } {
  let kinds: RedactionKinds = {}
  const look = (part: string): string => {
    const secrets = redactShapes(part)
    const local = redactHomePaths(secrets.text)
    kinds = addKinds(kinds, addKinds(secrets.kinds, local.kinds))
    return local.text
  }
  // splitting on a capturing group puts the links at the odd places
  const parts = repo === undefined ? [text] : text.split(ownLinks(repo))
  return { text: parts.map((part, i) => (i % 2 === 1 ? part : look(part))).join(''), kinds }
}

const held = (kinds: RedactionKinds): boolean => Object.keys(kinds).length > 0

/** The same writer, with every string looked at once more. `onFound` is told the kinds and counts, never a value. */
export function lastLook(
  writer: ReviewWriter,
  onFound: (target: LookedAt, kinds: RedactionKinds, refused: boolean) => void,
): ReviewWriter {
  const create =
    <T>(send: (input: CreatePendingReview) => Promise<T>) =>
    (input: CreatePendingReview): Promise<T | WriteFailure> => {
      let kinds: RedactionKinds = {}
      const clean = (text: string): string => {
        const looked = lookAt(text, input.repo)
        kinds = addKinds(kinds, looked.kinds)
        return looked.text
      }
      const rooted = input.comments.filter((c) => refusedPath(c.path))
      if (rooted.length > 0) {
        onFound(input, { 'home-path': rooted.length }, true)
        return Promise.resolve({ ok: false, kind: 'bad_request', message: LAST_LOOK_REFUSED })
      }
      const next = {
        ...input,
        body: clean(input.body),
        comments: input.comments.map((c) => ({ ...c, body: clean(c.body) })),
      }
      if (held(kinds)) onFound(input, kinds, false)
      return send(next)
    }
  return {
    createPendingReview: create((input) => writer.createPendingReview(input)),
    createCommentReview: create((input) => writer.createCommentReview(input)),
    createApprovalReview: create((input) => writer.createApprovalReview(input)),
    createChangesReview: create((input) => writer.createChangesReview(input)),
    dismissReview: (input) => {
      const looked = lookAt(input.message)
      if (held(looked.kinds)) onFound(input, looked.kinds, false)
      return writer.dismissReview({ ...input, message: looked.text })
    },
    // neither sends a text of its own
    submitPendingReview: (input) => writer.submitPendingReview(input),
    deletePendingReview: (input) => writer.deletePendingReview(input),
  }
}
