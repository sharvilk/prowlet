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

/**
 * The review without the markup PRowlet writes itself (its headings, its bold labels and its links to a file at the
 * commit that was read), so that a rendering check sees only what came from outside.
 */
export function withoutOwnMarkup(body: string, repo: string, head: string): string {
  const own = `https://github.com/${repo}/blob/${head}/`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return body
    .replace(
      new RegExp(String.raw`\[((?:\x60[^\x60\n]*\x60|[^\]\n])*)\]\(${own}[^)\s]*\)`, 'g'),
      '$1',
    )
    .replace(/^\*\*((?:👀|🔴|❓|🟡|💬) [A-Za-z ]+)\*\*$/gm, '$1')
    .replace(/\*\*(What would fix it:|Checked for)\*\*/g, '$1')
}

/** A file and line as the review links them at the commit that was read. */
export function fileLink(repo: string, head: string, path: string, line?: number): string {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const address = `https://github.com/${repo}/blob/${head}/${path}`
  return line === undefined ? `[${name}](${address})` : `[\`${name}:${line}\`](${address}#L${line})`
}
