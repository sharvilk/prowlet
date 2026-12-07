// The pull request half of the state reader's input (prState.ts): the facts about the pull itself, from
// `GET /pulls/{n}`. A value outside the sets it knows becomes `null` or `invalid`, and a wrong shape
// is `bad_response`, so nothing is guessed. No text from GitHub is kept.

import { obj, parsePull } from './github-parse.js'
import type { PullFacts } from './watch-types.js'

/** The fields the pull and the classified state both carry, taken from the shared pull record. */
export type PullHead = Pick<PullFacts, 'headSha' | 'baseRef' | 'state' | 'draft'>

export type Mergeable = true | false | null | 'invalid'

export type PullMergeFacts = PullHead & {
  mergeable: Mergeable
  /** GitHub's `mergeable_state` when it is one of the known words, else null. */
  mergeableState: MergeableState | null
}

const MERGEABLE_STATES = [
  'clean',
  'dirty',
  'blocked',
  'behind',
  'unstable',
  'has_hooks',
  'draft',
  'unknown',
] as const
export type MergeableState = (typeof MERGEABLE_STATES)[number]

/** A base branch name that cleaning would change is not the branch asked about, so it is a bad response. */
export function parsePullMergeFacts(json: unknown): PullMergeFacts {
  const { headSha, baseRef, state, draft } = parsePull(json, { exactBaseRef: true })
  const raw = obj(json, 'pull')
  const mergeable = raw['mergeable']
  const mergeState = raw['mergeable_state']
  return {
    headSha,
    baseRef,
    state,
    draft,
    mergeable:
      mergeable === true || mergeable === false || mergeable === null ? mergeable : 'invalid',
    mergeableState: (MERGEABLE_STATES as readonly unknown[]).includes(mergeState)
      ? (mergeState as MergeableState)
      : null,
  }
}
