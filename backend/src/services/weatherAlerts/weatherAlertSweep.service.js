import { prisma, supportsField } from '../../config/database.js'
import { logger } from '../../utils/logger.js'
import { calculateDeparturePlan, resolveTimezone } from '../departure/departureCalculator.js'
import { getLocationForecast } from '../explore/forecast.service.js'
import { occurrencesOf } from '../occurrence.js'
import { evaluateWeatherAlert, inAlertWindow, resolveWeatherPrefs, weatherDedupeKey } from './weatherAlertRules.js'

/**
 * WEATHER-AWARE DEPARTURE ALERTS (a second pass of the same one-minute sweep; no new timers, no stored jobs).
 *
 * For each upcoming occurrence whose alert window is open (from `leadMinutes` before the departure time until the
 * departure time) the sweep asks for the forecast at the event's DESTINATION and, if it is notable, inserts ONE in-app
 * notification (type WEATHER_ALERT) per occurrence and kind. The unique dedupeKey makes repeated or overlapping sweeps,
 * restarts and retries incapable of duplicating an alert.
 *
 * Needs destination coordinates. Those are not stored yet (a database change awaiting approval, see
 * docs/proposed/phase_4_6), so by default the sweep finds nothing to do: it checks which columns exist and does
 * nothing at all when they are missing, rather than guessing a location from free text. `deps` lets tests (and the
 * future stored-coordinates code) supply the location and forecast providers.
 */

const PAGE = 200
const MAX_PAGES = 20
const MIN = 60_000

const COORD_FIELDS = ['destinationLatitude', 'destinationLongitude']
export const coordinatesSupported = () => COORD_FIELDS.every((f) => supportsField('Event', f))
const weatherPrefFields = () => ({
  weatherAlertsEnabled: supportsField('UserPreference', 'weatherAlertsEnabled'),
  weatherRainThreshold: supportsField('UserPreference', 'weatherRainThreshold'),
  weatherAlertLeadMinutes: supportsField('UserPreference', 'weatherAlertLeadMinutes'),
})

/** Default location provider: the stored destination coordinates of the series, only if the occurrence still has that destination. */
export const storedDestination = (series, occurrenceEvent) => {
  if (series.destinationLatitude == null || series.destinationLongitude == null) return null
  if ((occurrenceEvent.destination ?? null) !== (series.destination ?? null)) return null // this occurrence goes somewhere else
  return { latitude: series.destinationLatitude, longitude: series.destinationLongitude, name: series.destination ?? null }
}

/** One sweep. Returns { created, checked, skipped: {reason: n} } (for logs and tests). */
export async function runWeatherAlertSweep(now = new Date(), deps = {}) {
  const { resolveLocation = storedDestination, getForecast = (loc) => getLocationForecast({ latitude: loc.latitude, longitude: loc.longitude }, now), prefsFor } = deps
  const result = { created: 0, checked: 0, skipped: {} }
  if (!deps.resolveLocation && !coordinatesSupported()) return result // nothing to look up: destinations have no coordinates yet

  const fields = weatherPrefFields()
  const prefSelect = { notificationsEnabled: true, ...Object.fromEntries(Object.entries(fields).filter(([, on]) => on).map(([name]) => [name, true])) }
  const horizon = new Date(now.getTime() + (3 * 1440 + 180) * MIN) // longest prep + travel + buffer, plus the largest lead
  let cursor

  for (let page = 0; page < MAX_PAGES; page++) {
    const events = await prisma.event.findMany({
      where: {
        startAt: { lte: horizon },
        user: { preference: { notificationsEnabled: true } },
        OR: [
          { recurrenceRuleId: null, startAt: { gt: now } },
          { recurrenceRuleId: { not: null }, recurrenceRule: { OR: [{ endsAt: null }, { endsAt: { gt: now } }] } },
        ],
      },
      include: { recurrenceRule: true, exceptions: true, user: { select: { preference: { select: prefSelect } } } },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(cursor && { cursor: { id: cursor }, skip: 1 }),
    })
    if (events.length === 0) break

    const rows = []
    for (const event of events) {
      const stored = event.user.preference
      if (!stored?.notificationsEnabled) continue
      const prefs = prefsFor ? prefsFor(event) : resolveWeatherPrefs({ enabled: stored.weatherAlertsEnabled, rainThresholdPercent: stored.weatherRainThreshold ?? undefined, leadMinutes: stored.weatherAlertLeadMinutes ?? undefined })
      if (!prefs.enabled) continue

      for (const { event: occ, at: start } of occurrencesOf(event, now, horizon, { max: 10 })) {
        const plan = calculateDeparturePlan({ startAt: start, timezone: resolveTimezone(occ.timezone), travelDurationMinutes: occ.travelDurationMinutes, preparationMinutes: occ.preparationMinutes, arrivalBufferMinutes: occ.arrivalBufferMinutes })
        if (!inAlertWindow({ now, departureTime: plan.departureTime, eventStart: start, leadMinutes: prefs.leadMinutes })) continue
        const location = await resolveLocation(event, occ)
        if (!location) {
          result.skipped.no_location = (result.skipped.no_location ?? 0) + 1
          continue
        }
        result.checked += 1
        let forecast = null
        try {
          forecast = await getForecast(location)
        } catch {
          forecast = null // a provider problem never breaks the sweep; no alert is sent without a forecast
        }
        const outcome = evaluateWeatherAlert({ forecast, departureTime: plan.departureTime, eventStart: start, place: location.name ?? occ.destination, prefs, now, zone: occ.timezone })
        if (!outcome.alert) {
          result.skipped[outcome.skipped] = (result.skipped[outcome.skipped] ?? 0) + 1
          continue
        }
        const a = outcome.alert
        rows.push({ userId: event.userId, eventId: event.id, type: a.type, category: a.category, title: a.title.slice(0, 150), body: a.body.slice(0, 400), occurrenceStart: start, dedupeKey: weatherDedupeKey(event.id, start, a.kind) })
      }
    }
    if (rows.length > 0) result.created += (await prisma.notification.createMany({ data: rows, skipDuplicates: true })).count

    cursor = events[events.length - 1].id
    if (events.length < PAGE) break
  }
  if (result.created > 0) logger.info('weather_alerts.sweep', { created: result.created })
  return result
}
