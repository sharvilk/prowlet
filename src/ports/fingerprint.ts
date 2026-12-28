// A one-way fingerprint: what the core keeps in place of a text it must recognise again but never store or show.

import { createHash } from 'node:crypto'

/** The SHA-256 of a text, in hexadecimal. */
export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')
