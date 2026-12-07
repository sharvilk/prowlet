import { commentWriter } from '../src/core/review-writer-types.js'
import type {
  CommentWriter,
  CreatePendingReview,
  ReviewWriter,
  SubmitReview,
  WriteResult,
} from '../src/core/review-writer-types.js'

export type WriterCall = { method: keyof ReviewWriter; input: unknown }

export type FakeWriter = {
  /** What the code under test sees; every property it reads is recorded in `reads`. */
  writer: ReviewWriter & CommentWriter
  calls: WriterCall[]
  /** Names of the properties read from the writer object, in order. */
  reads: string[]
  /** Replace what `createPendingReview` answers. */
  createWith: (answer: (input: CreatePendingReview) => WriteResult<{ reviewId: number }>) => void
  /** Replace what `submitReview` answers. */
  submitWith: (
    answer: (input: SubmitReview) => WriteResult<{ reviewId: number; state: string }>,
  ) => void
  /** The calls to `createPendingReview` only. */
  created: () => CreatePendingReview[]
  /** The calls to `submitReview` only: every submission that reached the writer. */
  submitted: () => SubmitReview[]
}

/**
 * A review writer that records every call and every property read. It answers `createPendingReview`
 * with review 4242 unless told otherwise; the other three methods exist so that a call to one of them
 * is seen (and fails the test that forbids it) rather than being a missing function.
 */
export function fakeWriter(): FakeWriter {
  const calls: WriterCall[] = []
  const reads: string[] = []
  let answer: (input: CreatePendingReview) => WriteResult<{ reviewId: number }> = () => ({
    ok: true,
    reviewId: 4242,
  })
  let submitAnswer: (input: SubmitReview) => WriteResult<{ reviewId: number; state: string }> = (
    input,
  ) => ({ ok: true, reviewId: input.reviewId, state: 'COMMENTED' })
  const record = <T>(method: keyof ReviewWriter, input: unknown, result: T): Promise<T> => {
    calls.push({ method, input })
    return Promise.resolve(result)
  }
  const base: ReviewWriter = {
    createPendingReview: (input) => record('createPendingReview', input, answer(input)),
    submitReview: (input) => record('submitReview', input, submitAnswer(input)),
    dismissReview: (input) => record('dismissReview', input, { ok: true, reviewId: 1, state: 'X' }),
    deletePendingReview: (input) => record('deletePendingReview', input, { ok: true }),
  }
  const target = { ...base, ...commentWriter(base) }
  const writer = new Proxy(target, {
    get(t, prop, receiver) {
      if (typeof prop === 'string') reads.push(prop)
      return Reflect.get(t, prop, receiver) as unknown
    },
  })
  return {
    writer,
    calls,
    reads,
    createWith: (next) => void (answer = next),
    submitWith: (next) => void (submitAnswer = next),
    created: () =>
      calls
        .filter((c) => c.method === 'createPendingReview')
        .map((c) => c.input as CreatePendingReview),
    submitted: () =>
      calls.filter((c) => c.method === 'submitReview').map((c) => c.input as SubmitReview),
  }
}
