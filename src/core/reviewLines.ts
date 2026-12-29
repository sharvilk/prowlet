// What versions up to 0.1.0-beta.25 wrote at the start of a posted review. Nothing writes these now; reviews already on
// pull requests are still known by them.

export const WRITTEN_UP_TO_BETA_25 = {
  /** The first line of an approval's body. */
  approved: 'Approved by PRowlet: no blocking findings.',
  /** The first line of an approval that listed minor findings. */
  approvedWithComments: 'Approved. A few things worth a look:',
  /** The line of a review the owner asked for again, which could stand above the headline. */
  askedAgain: 'Reviewed again at your request.',
  /** The line of a review that took back an earlier request for changes, which could stand above the headline. */
  tookBack:
    'PRowlet took back its earlier request for changes: the problems it listed are not in this commit.',
  /** What a request for changes opened with; the owner's login followed. */
  requestPrefix: 'PRowlet, an automated reviewer working for @',
  /** The sentence of a review whose pull request's text matched the safety scan. */
  scan: 'PRowlet does not approve this commit: text in this pull request reads like an order to an AI reviewer or holds hidden characters.',
} as const
