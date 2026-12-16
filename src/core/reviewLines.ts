// The fixed lines a posted review's body may open with, in one place so the code that writes them and the code that
// recognises PRowlet's own review by them cannot drift apart.

/**
 * The first line of a review the owner asked for again: at a head that already has one, and at a new head the ask was
 * carried to because the head moved before the review ran.
 */
export const AGAIN_LINE = 'Reviewed again at your request.'

/** What a request for changes of PRowlet's own opens with (the owner's login follows); `isOwnRequestBody` tests it. */
export const REQUEST_HEADLINE_PREFIX = 'PRowlet, an automated reviewer working for @'

/** The first line of a review that took back an earlier request for changes in the same breath. */
export const TOOK_BACK_LINE =
  'PRowlet took back its earlier request for changes: the problems it listed are not in this commit.'
