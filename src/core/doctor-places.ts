// The doctor's one line about `reviews_at_once` above 1: what it costs. It is information, never a warning.

import { resolveConfigFile } from './doctor-config.js'
import { result } from './doctor-types.js'
import type { CheckResult } from './doctor-types.js'
import type { Ports } from './ports.js'
import { reviewPlaces } from './scheduler.js'

export const PLACES_CHECK_ID = 'schedule.reviews_at_once'

export async function placesChecks(ports: Pick<Ports, 'app'>): Promise<CheckResult[]> {
  const { app } = ports
  try {
    const resolved = resolveConfigFile(app, await app.readConfig())
    if (resolved === null || !resolved.ok) return []
    const places = reviewPlaces(resolved.config.schedule)
    if (places < 2) return []
    return [
      result(
        PLACES_CHECK_ID,
        'ok',
        `Up to ${places} reviews run at once (\`reviews_at_once\`): your Claude limit is reached sooner, and each review beyond the first is estimated to take about 0.3 to 0.5 GB more memory (from single reviews; several at once were not measured).`,
      ),
    ]
  } catch {
    // an unreadable file is its own check's to report
    return []
  }
}
