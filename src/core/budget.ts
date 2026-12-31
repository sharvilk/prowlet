// How one review's total budget is shared between its passes. Each pass gets the budget that is
// left, times its weight, over the summed weights of the passes that have not run yet and can still
// run. What a pass did not spend stays in the pool, so a clean pull request (fewer passes) gives each
// lens more room.
//
//   total 1.50, nothing spent, passes ahead: correctness 3, intent 2, cross 1.5, verifier 2, tiebreak 2 (10.5)
//     correctness  1.50 x 3/10.5  = 0.43
//     (it spent 0.10)  intent  1.40 x 2/7.5 = 0.37      ◄─ rolls forward: the pool is what is left
//
// The tie-break's weight is counted while `lenses_disagree` is "tiebreak" (in the refuter's share only when a split
// unit can already form); with "hold" it is left out and the shares are as they were without it.
//
// `--max-budget-usd` is checked by claude between turns, so a pass can overshoot by one turn: the
// total is a target, not a hard ceiling.

export type PassName =
  | 'trace'
  | 'deep-trace'
  | 'correctness'
  | 'intent'
  | 'security'
  | 'scrutiny'
  | 'top-up'
  | 'followup'
  | 'cross'
  | 'verifier'
  | 'tiebreak'
  | 'second-check'
  | 'reading'
  | 'diagnosis'
  | 'lighter'
  | 'skimmed'
  | 'across'

export const PASS_WEIGHTS: Readonly<Record<PassName, number>> = {
  trace: 4,
  'deep-trace': 4,
  correctness: 3,
  intent: 2,
  security: 2,
  scrutiny: 2,
  'top-up': 1,
  followup: 1.5,
  cross: 1.5,
  verifier: 2,
  tiebreak: 2,
  'second-check': 2,
  reading: 1,
  diagnosis: 1,
  lighter: 2,
  skimmed: 1,
  across: 3,
}

/** The least a pass is given, in US dollars. */
export const MIN_PASS_BUDGET_USD = 0.01

/**
 * The cap for the pass at the head of `ahead` (the pass about to run, then those after it that can
 * still run), in dollars rounded to the cent and never below a cent. `spentUsd` is what the earlier
 * passes cost in all.
 */
export function passBudgetUsd(input: {
  totalUsd: number
  spentUsd: number
  ahead: readonly PassName[]
}): number {
  const first = input.ahead[0]
  if (first === undefined) throw new Error('a budget needs a pass to give it to')
  const left = Math.max(0, input.totalUsd - input.spentUsd)
  const weights = input.ahead.reduce((sum, pass) => sum + PASS_WEIGHTS[pass], 0)
  const share = (left * PASS_WEIGHTS[first]) / weights
  return Math.max(MIN_PASS_BUDGET_USD, Math.round(share * 100) / 100)
}

/**
 * Whether a review has spent half of its budget or more, which is when a moved head no longer stops it. With a budget
 * it is the dollars spent against half the total; with none it is the weight of the passes that have run against the
 * weight of all the passes that ran or can still run (`ahead` starts with the pass about to run).
 */
export function halfSpent(input: {
  totalUsd: number | null
  spentUsd: number
  ran: readonly PassName[]
  ahead: readonly PassName[]
}): boolean {
  if (input.totalUsd !== null) return input.spentUsd * 2 >= input.totalUsd
  const weight = (passes: readonly PassName[]): number =>
    passes.reduce((sum, pass) => sum + PASS_WEIGHTS[pass], 0)
  const done = weight(input.ran)
  return done * 2 >= done + weight(input.ahead)
}
