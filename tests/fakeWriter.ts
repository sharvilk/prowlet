import type {
  CommentWriter,
  CreatePendingReview,
  DismissReview,
  SubmitPendingReview,
  ReviewWriter,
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
  /** Replace what `createChangesReview` answers. */
  changeWith: (answer: CreateAnswer) => void
  /** Replace what `submitPendingReview` answers. */
  submitWith: (answer: (input: SubmitPendingReview) => WriteResult<{ reviewId: number }>) => void
  /** The calls to `submitPendingReview` only: every draft that was posted. */
  submitted: () => SubmitPendingReview[]
  /** The calls to `createPendingReview` only. */
  created: () => CreatePendingReview[]
  /** The calls to `createCommentReview` only: every Comment that was posted. */
  commented: () => CreatePendingReview[]
  /** The calls to `createApprovalReview` only: every approval that was posted. */
  approved: () => CreatePendingReview[]
  /** The calls to `createChangesReview` only: every request for changes that was posted. */
  changed: () => CreatePendingReview[]
  /** The calls to `dismissReview` only. */
  dismissed: () => DismissReview[]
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
  let changesAnswer = done
  let submitAnswer = (input: SubmitPendingReview): WriteResult<{ reviewId: number }> => ({
    ok: true,
    reviewId: input.reviewId,
  })
  const record = <T>(method: keyof ReviewWriter, input: unknown, result: T): Promise<T> => {
    calls.push({ method, input })
    return Promise.resolve(result)
  }
  const target: ReviewWriter = {
    createPendingReview: (input) => record('createPendingReview', input, pendingAnswer(input)),
    createCommentReview: (input) => record('createCommentReview', input, commentAnswer(input)),
    createApprovalReview: (input) => record('createApprovalReview', input, approvalAnswer(input)),
    createChangesReview: (input) => record('createChangesReview', input, changesAnswer(input)),
    dismissReview: (input) =>
      record('dismissReview', input, { ok: true, reviewId: input.reviewId, state: 'DISMISSED' }),
    deletePendingReview: (input) => record('deletePendingReview', input, { ok: true }),
    submitPendingReview: (input) => record('submitPendingReview', input, submitAnswer(input)),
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
    changeWith: (next) => void (changesAnswer = next),
    submitWith: (next) => void (submitAnswer = next),
    submitted: () => inputsOf<SubmitPendingReview>('submitPendingReview'),
    created: () => inputsOf<CreatePendingReview>('createPendingReview'),
    commented: () => inputsOf<CreatePendingReview>('createCommentReview'),
    approved: () => inputsOf<CreatePendingReview>('createApprovalReview'),
    changed: () => inputsOf<CreatePendingReview>('createChangesReview'),
    dismissed: () => inputsOf<DismissReview>('dismissReview'),
  }
}
