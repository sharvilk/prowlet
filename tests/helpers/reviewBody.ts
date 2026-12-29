// The body of a posted review written straight from the facts of one, for tests of a single part of its text.
import { reviewTextInput } from '../../src/core/reviewTextInput.js'
import type { TextSource } from '../../src/core/reviewTextInput.js'
import { joinReview, reviewBlocks } from '../../src/core/reviewText.js'

export function writtenReview(facts: Partial<TextSource>): string {
  const source: TextSource = {
    job: { repo: 'octo/hello-world' },
    reviewedHead: 'a'.repeat(40),
    own: false,
    ownerLogin: 'riley-owner',
    merged: null,
    headline: 'findings',
    notApproved: 'unspecified',
    findings: { blocking: [], questions: [], dropped: [], nits: [] },
    fixFirst: true,
    foldNits: true,
    nitDetail: 'title',
    diagrams: true,
    lensesRan: [],
    changedFiles: 3,
    notOpened: [],
    deleted: [],
    binary: [],
    stateNotes: [],
    hidden: null,
    scanHold: null,
    run: null,
    prowletAddress: null,
    ...facts,
  }
  const fit = {
    full: new Set<never>(),
    titlesOnly: 0,
    files: Infinity,
    nits: Infinity,
    redacted: false,
  }
  return joinReview(reviewBlocks(reviewTextInput(source, new Set(), true, fit)))
}
