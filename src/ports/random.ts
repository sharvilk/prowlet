import { randomInt } from 'node:crypto'

import type { Rng } from '../core/ports.js'

const RANGE = 2 ** 32

export const systemRng: Rng = { next: () => randomInt(RANGE) / RANGE }
