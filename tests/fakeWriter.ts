import type {
  CreatePendingReview,
  ReviewWriter,
  WriteResult,
} from '../src/core/review-writer-types.js'

export type WriterCall = { method: keyof ReviewWriter; input: unknown }

export type FakeWriter = {
  /** What the code under test sees; every property it reads is recorded in `reads`. */
  writer: ReviewWriter
  calls: WriterCall[]
  /** Names of the properties read from the writer object, in order. */
  reads: string[]
  /** Replace what `createPendingReview` answers. */
  createWith: (answer: (input: CreatePendingReview) => WriteResult<{ reviewId: number }>) => void
  /** The calls to `createPendingReview` only. */
  created: () => CreatePendingReview[]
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
  const record = <T>(method: keyof ReviewWriter, input: unknown, result: T): Promise<T> => {
    calls.push({ method, input })
    return Promise.resolve(result)
  }
  const target: ReviewWriter = {
    createPendingReview: (input) => record('createPendingReview', input, answer(input)),
    submitReview: (input) => record('submitReview', input, { ok: true, reviewId: 1, state: 'X' }),
    dismissReview: (input) => record('dismissReview', input, { ok: true, reviewId: 1, state: 'X' }),
    deletePendingReview: (input) => record('deletePendingReview', input, { ok: true }),
  }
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
    created: () =>
      calls
        .filter((c) => c.method === 'createPendingReview')
        .map((c) => c.input as CreatePendingReview),
  }
}
