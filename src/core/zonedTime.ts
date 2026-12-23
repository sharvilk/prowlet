// Wall-clock time in a named time zone, from the platform's Intl data: which local day an instant
// falls on, and the next instant at which a local clock reads a given time. Daylight-saving
// changes are handled by asking Intl for the zone's offset instead of assuming one.
//
//   instant ──localParts──► 2026-03-08 03:30 Sun   (Los Angeles, after the clocks moved forward)
//   "02:30 on 2026-03-08" does not exist there; it resolves to the instant 02:30 would have had
//   under the offset in force before the change (PST), which reads 03:30 local (PDT).
//   "01:30 on 2026-11-01" happens twice; both instants are returned, earliest first.

const DAY_MS = 86_400_000

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone)
  if (found === undefined) {
    found = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    formatters.set(timeZone, found)
  }
  return found
}

/** True when the platform knows `timeZone` (an IANA name such as `America/Los_Angeles`). */
export function isValidTimeZone(timeZone: string): boolean {
  if (timeZone.trim() === '') return false
  try {
    formatter(timeZone)
    return true
  } catch {
    return false
  }
}

export type LocalParts = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  /** 0 = Sunday. */
  weekday: number
}

export function localParts(ms: number, timeZone: string): LocalParts {
  const values: Record<string, number> = {}
  for (const part of formatter(timeZone).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') values[part.type] = Number(part.value)
  }
  const year = values['year'] as number
  const month = values['month'] as number
  const day = values['day'] as number
  return {
    year,
    month,
    day,
    hour: (values['hour'] as number) % 24,
    minute: values['minute'] as number,
    second: values['second'] as number,
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  }
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0')
}

/** The local calendar day of an instant, `YYYY-MM-DD`. */
export function localDay(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone)
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`
}

/** The local date and time of an instant, `YYYY-MM-DD HH:MM`, for messages. */
export function formatLocal(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone)
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`
}

export function minuteOfDay(ms: number, timeZone: string): number {
  const p = localParts(ms, timeZone)
  return p.hour * 60 + p.minute
}

/** The zone's offset from UTC at an instant, in milliseconds (east is positive). */
function offsetMs(ms: number, timeZone: string): number {
  const p = localParts(ms, timeZone)
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return wall - (ms - (((ms % 1000) + 1000) % 1000))
}

/**
 * Every instant at which the zone's clock reads this date and time, earliest first: one normally,
 * two when the clocks went back across it, and, when the clocks jumped over it, the one instant
 * the missing time would have had under the offset in force before the jump.
 */
export function wallInstants(
  timeZone: string,
  date: { year: number; month: number; day: number },
  hour: number,
  minute: number,
): number[] {
  const naive = Date.UTC(date.year, date.month - 1, date.day, hour, minute)
  const before = offsetMs(naive - DAY_MS, timeZone)
  const after = offsetMs(naive + DAY_MS, timeZone)
  const found = new Set<number>()
  for (const offset of [before, after]) {
    const instant = naive - offset
    if (offsetMs(instant, timeZone) === offset) found.add(instant)
  }
  if (found.size === 0) found.add(naive - before)
  return [...found].sort((a, b) => a - b)
}

/**
 * The first instant strictly after `after` at which the zone's clock reads `hour:minute`, on the
 * given weekday (0 = Sunday) when one is given. Looks at the next eight local days, which always
 * holds one.
 */
export function nextLocalTime(
  after: number,
  timeZone: string,
  at: { hour: number; minute: number; weekday?: number },
): number {
  const today = localParts(after, timeZone)
  for (let ahead = 0; ahead <= 8; ahead++) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + ahead))
    if (at.weekday !== undefined && date.getUTCDay() !== at.weekday) continue
    const instants = wallInstants(
      timeZone,
      { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() },
      at.hour,
      at.minute,
    )
    const hit = instants.find((instant) => instant > after)
    if (hit !== undefined) return hit
  }
  throw new RangeError('no matching local time in the next eight days')
}

/** The first instant of the zone's local calendar day that `ms` falls on (a day that began after a clock jump starts at the jump). */
export function startOfLocalDay(ms: number, timeZone: string): number {
  const { year, month, day } = localParts(ms, timeZone)
  return wallInstants(timeZone, { year, month, day }, 0, 0)[0] as number
}

/** The first instant of the local calendar day after the one `ms` falls on. Past its noon, whatever the clocks do at midnight. */
export function startOfNextLocalDay(ms: number, timeZone: string): number {
  return startOfLocalDay(startOfLocalDay(ms, timeZone) + 36 * 3_600_000, timeZone)
}

/** The start of the clock hour `ms` falls in, in the zone (a zone with a half-hour offset has its hours at :30). */
export function hourStart(ms: number, timeZone: string): number {
  const p = localParts(ms, timeZone)
  return ms - (p.minute * 60_000 + p.second * 1000 + (((ms % 1000) + 1000) % 1000))
}
