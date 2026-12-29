// The last look at everything PRowlet is about to write to GitHub. The text was cleaned when the finding was
// read; this looks again at the finished strings, whatever built them, so a new sentence or a stored record
// cannot carry a secret or a fact of this computer out. `ports/app.ts` wraps the one writer it builds in it.
//
//   publisher ─► lastLook ─► githubWriter ─► GitHub
//                  body, each comment's body, the dismissal message: secrets and local facts become markers
//                  a comment's path holding one: the write is refused (a path cannot be rewritten)

import { addKinds, redactHomePaths, redactSecrets } from './redact.js'
import type { RedactionKinds } from './redact.js'
import type { CreatePendingReview, ReviewWriter, WriteFailure } from './review-writer-types.js'

export const LAST_LOOK_REFUSED =
  'a file name in the review held something of this computer or a secret, so nothing was sent to GitHub'

/** The pull request a write was for. */
export type LookedAt = { repo: string; number: number }

/** A text as it may leave, with what was taken out of it by kind. */
export function lookAt(text: string): { text: string; kinds: RedactionKinds } {
  const secrets = redactSecrets(text)
  const local = redactHomePaths(secrets.text)
  return { text: local.text, kinds: addKinds(secrets.kinds, local.kinds) }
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
        const looked = lookAt(text)
        kinds = addKinds(kinds, looked.kinds)
        return looked.text
      }
      const paths = input.comments.map((c) => lookAt(c.path))
      if (paths.some((p) => held(p.kinds))) {
        const all = paths.reduce<RedactionKinds>((sum, p) => addKinds(sum, p.kinds), {})
        onFound(input, all, true)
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
