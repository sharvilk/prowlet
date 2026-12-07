import type {
  CommentWriter,
  CreatePendingReview,
  DismissReview,
  ReviewWriter,
  SubmitReview,
  WriteResult,
} from '../src/core/review-writer-types.js'

export type WriterCall = { method: keyof ReviewWriter; input: unknown }

type CreateAnswer = (input: CreatePendingReview) => WriteResult<{ reviewId: number }>

export type FakeWriter = {
  /** What the code under test sees; every property it reads is recorded in `reads`. */
  writer: ReviewWriter & CommentWriter
  calls: WriterCall[]
  /** Names of the properties read from the writer object, in order. */
  reads: string[]
  /** Replace what `createPendingReview` answers. */
  createWith: (answer: CreateAnswer) => void
  /** Replace what `createCommentReview` answers. */
  commentWith: (answer: CreateAnswer) => void
  /** Replace what `createApprovalReview` answers. */
  approveWith: (answer: CreateAnswer) => void
  /** The calls to `createPendingReview` only. */
  created: () => CreatePendingReview[]
  /** The calls to `createCommentReview` only: every Comment that was posted. */
  commented: () => CreatePendingReview[]
  /** The calls to `createApprovalReview` only: every approval that was posted. */
  approved: () => CreatePendingReview[]
  /** The calls to `dismissReview` only. */
  dismissed: () => DismissReview[]
  /** The calls to `submitReview` only; the publish step never makes one, so this is always empty. */
  submitted: () => SubmitReview[]
}

/**
 * A review writer that records every call and every property read. It answers the two create calls
 * with review 4242 unless told otherwise; the other methods exist so that a call to one of them is
 * seen (and fails the test that forbids it) rather than being a missing function.
 */
export function fakeWriter(): FakeWriter {
  const calls: WriterCall[] = []
  const reads: string[] = []
  const done: CreateAnswer = () => ({ ok: true, reviewId: 4242 })
  let pendingAnswer = done
  let commentAnswer = done
  let approvalAnswer = done
  const record = <T>(method: keyof ReviewWriter, input: unknown, result: T): Promise<T> => {
    calls.push({ method, input })
    return Promise.resolve(result)
  }
  const target: ReviewWriter = {
    createPendingReview: (input) => record('createPendingReview', input, pendingAnswer(input)),
    createCommentReview: (input) => record('createCommentReview', input, commentAnswer(input)),
    createApprovalReview: (input) => record('createApprovalReview', input, approvalAnswer(input)),
    submitReview: (input) => record('submitReview', input, { ok: true, reviewId: 1, state: 'X' }),
    dismissReview: (input) =>
      record('dismissReview', input, { ok: true, reviewId: input.reviewId, state: 'DISMISSED' }),
    deletePendingReview: (input) => record('deletePendingReview', input, { ok: true }),
  }
  const writer = new Proxy(target, {
    get(t, prop, receiver) {
      if (typeof prop === 'string') reads.push(prop)
      return Reflect.get(t, prop, receiver) as unknown
    },
  })
  const inputsOf = <T>(method: keyof ReviewWriter): T[] =>
    calls.filter((c) => c.method === method).map((c) => c.input as T)
  return {
    writer,
    calls,
    reads,
    createWith: (next) => void (pendingAnswer = next),
    commentWith: (next) => void (commentAnswer = next),
    approveWith: (next) => void (approvalAnswer = next),
    created: () => inputsOf<CreatePendingReview>('createPendingReview'),
    commented: () => inputsOf<CreatePendingReview>('createCommentReview'),
    approved: () => inputsOf<CreatePendingReview>('createApprovalReview'),
    dismissed: () => inputsOf<DismissReview>('dismissReview'),
    submitted: () => inputsOf<SubmitReview>('submitReview'),
  }
}
