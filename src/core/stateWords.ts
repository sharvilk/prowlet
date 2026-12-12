// The words for where a pull request's review stands, shared by `prowlet queue` and the window so the two never
// say different things about the same state. The terminal adds the command to type; the window adds a button.
//
//   QUEUE_SECTIONS ──► `prowlet queue` headings and notes
//   stateWords()   ──► the pull request page's header: what the state means and what happens next

import type { QueueState } from './watch-types.js'

/** What a backlog entry is, in the terminal's and the window's shared words. */
export const BACKLOG_MEANING = 'open at the first start, not reviewed unless asked'

export const QUEUE_SECTIONS: readonly {
  state: QueueState
  title: string
  /** The terminal's sentence after the heading; `{ask}` stands for the command that asks for a review. */
  note?: string
  today?: true
}[] = [
  { state: 'reviewing', title: 'reviewing' },
  { state: 'queued', title: 'queued' },
  { state: 'backlog', title: 'backlog', note: `${BACKLOG_MEANING}: {ask}` },
  { state: 'failed', title: 'failed', note: '{ask} tries again' },
  { state: 'done', title: 'reviews run today', today: true },
  { state: 'dropped', title: 'dropped today', today: true },
  { state: 'superseded', title: 'superseded today (a newer commit replaced them)', today: true },
]

export type StateWords = {
  /** The state as a short phrase. */
  label: string
  /** What happens next, and what the owner can do. */
  next: string
  /** The window offers the Review button here. */
  review: boolean
}

export type StateWordsInput = {
  state: QueueState
  /** Its place in line when queued. */
  place?: number
  held?: 'paused' | 'usage_limit' | null
  /** The failure sentence when failed or dropped; the page gives it once, on the review card, not in the header. */
  failure?: string | null
  /** The commit, shortened. */
  commit: string
  /** The pull request was reviewed or answered at an earlier commit. */
  hasEarlier: boolean
}

export function stateWords(i: StateWordsInput): StateWords | null {
  switch (i.state) {
    case 'reviewing':
      return {
        label: 'Reviewing now',
        next: 'The result appears here when the review finishes.',
        review: false,
      }
    case 'queued': {
      const place = i.place !== undefined && i.place > 0 ? ` · place ${i.place}` : ''
      if (i.held === 'paused')
        return {
          label: `Queued for review${place} (reviews are paused)`,
          next: 'Resume reviews and PRowlet starts it on its turn.',
          review: false,
        }
      if (i.held === 'usage_limit')
        return {
          label: `Queued for review${place} (waiting for the usage limit to reset)`,
          next: 'PRowlet starts it on its turn once the limit resets.',
          review: false,
        }
      return {
        label: `Queued for review${place}`,
        next: 'PRowlet starts it on its turn.',
        review: false,
      }
    }
    case 'backlog':
      return {
        label: i.hasEarlier
          ? `The new commit ${i.commit} is waiting for you`
          : `In the backlog: ${BACKLOG_MEANING}`,
        next: 'PRowlet reviews it when you ask.',
        review: true,
      }
    case 'failed':
      return {
        label: `The review of ${i.commit} failed`,
        next: 'Review again tries it again.',
        review: true,
      }
    default:
      return null
  }
}
