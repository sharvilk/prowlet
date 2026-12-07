// The small shape checks the JSON parsers share. Each one returns the value or `null`; a caller that
// must fail on a wrong shape throws its own typed error (github-parse.ts throws `bad_response`).

export type JsonObject = Record<string, unknown>

/** A plain object: not null, not an array. */
export function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A whole number of at least `min` (zero by default); null for anything else. */
export function wholeNumber(value: unknown, min = 0): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min ? value : null
}

/** The boolean at `key`; null when `o` is null or the value is missing or not a boolean. */
export function optionalBool(o: JsonObject | null, key: string): boolean | null {
  const value = o?.[key]
  return typeof value === 'boolean' ? value : null
}

/** The plain object at `key`; null when `o` is null or it is missing or not one. */
export function optionalRecord(o: JsonObject | null, key: string): JsonObject | null {
  const value = o?.[key]
  return isRecord(value) ? value : null
}
