import { DateTime } from 'luxon'

// PURE (no database, no network, no clock): decides whether a forecast deserves a departure alert.
// The forecast comes from the existing weather provider (Open-Meteo through services/explore/forecast.service.js).
//
// Honest by construction:
//  - an alert is only produced from a FRESH forecast: a stale or old forecast (or none) produces NO alert (never a guess);
//  - the text names the place, the forecast hour, when the data was loaded, and says forecasts can change;
//  - a forecast is never described as certain ("may", "chance").

export const MIN = 60_000
export const DEFAULT_WEATHER_ALERT_PREFS = { enabled: true, rainThresholdPercent: 60, leadMinutes: 120 }
export const RAIN_THRESHOLD_CHOICES = [30, 40, 50, 60, 70, 80, 90]
export const LEAD_MINUTE_CHOICES = [30, 60, 120, 180]
export const MAX_FORECAST_AGE_MS = 3 * 60 * MIN // same limit the API uses for its stale fallback
export const WIND_ALERT_KMH = 40
export const HEAT_ALERT_FEELS_LIKE_C = 38
export const ALERT_KINDS = ['severe', 'rain', 'wind', 'heat'] // most important first

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
const clock = (date, zone) => DateTime.fromJSDate(date, { zone }).toFormat('h:mm a')

/** Merges saved preferences over the defaults and drops values that are not allowed choices. */
export function resolveWeatherPrefs(saved = {}) {
  const rain = Number.isInteger(saved.rainThresholdPercent) && saved.rainThresholdPercent >= 1 && saved.rainThresholdPercent <= 100 ? saved.rainThresholdPercent : DEFAULT_WEATHER_ALERT_PREFS.rainThresholdPercent
  const lead = LEAD_MINUTE_CHOICES.includes(saved.leadMinutes) ? saved.leadMinutes : DEFAULT_WEATHER_ALERT_PREFS.leadMinutes
  return { enabled: saved.enabled ?? DEFAULT_WEATHER_ALERT_PREFS.enabled, rainThresholdPercent: rain, leadMinutes: lead }
}

/** Idempotency key: one alert per event occurrence and kind, however many sweeps run. */
export const weatherDedupeKey = (eventId, occurrenceStart, kind) => `w:${eventId}:${occurrenceStart.toISOString()}:${kind}`

/** Forecast hours (slots) that overlap [from, to). Slot times are LOCAL to the forecast's own timezone. */
export function hoursBetween(forecast, from, to) {
  const zone = forecast?.timezone
  if (!zone || !Array.isArray(forecast.hourly)) return []
  return forecast.hourly
    .map((h) => ({ h, start: DateTime.fromISO(h.time, { zone }) }))
    .filter(({ start }) => start.isValid && start.toMillis() < to.getTime() && start.toMillis() + 60 * MIN > from.getTime())
    .map(({ h, start }) => ({ ...h, startsAt: start.toJSDate() }))
}

/**
 * @param forecast       the forecast reply ({ status, stale, fetchedAt, timezone, hourly[] })
 * @param departureTime  Date the user should leave (from the departure engine)
 * @param eventStart     Date the event starts (the trip window is departure .. start)
 * @param place          name shown in the text (the destination or the chosen place)
 * @returns { alert } | { skipped: 'no_forecast' | 'stale' | 'no_hours' | 'nothing_notable' }
 */
export function evaluateWeatherAlert({ forecast, departureTime, eventStart, place, prefs = DEFAULT_WEATHER_ALERT_PREFS, now = new Date(), zone }) {
  if (!prefs.enabled) return { skipped: 'disabled' }
  if (!forecast || forecast.status !== 'ok') return { skipped: 'no_forecast' }
  const loadedAt = new Date(forecast.fetchedAt)
  if (forecast.stale || !Number.isFinite(loadedAt.getTime()) || now.getTime() - loadedAt.getTime() > MAX_FORECAST_AGE_MS) return { skipped: 'stale' }

  const hours = hoursBetween(forecast, departureTime, eventStart)
  if (hours.length === 0) return { skipped: 'no_hours' }

  const worst = (pick) => hours.reduce((a, b) => (pick(b) > pick(a) ? b : a))
  const severeHour = hours.find((h) => h.severeCondition)
  const rainHour = worst((h) => h.rainChancePercent ?? -1)
  const windHour = worst((h) => h.windSpeedKmh ?? -1)
  const heatHour = worst((h) => h.feelsLikeC ?? -100)

  let kind = null
  let hour = null
  if (severeHour) [kind, hour] = ['severe', severeHour]
  else if ((rainHour.rainChancePercent ?? -1) >= prefs.rainThresholdPercent) [kind, hour] = ['rain', rainHour]
  else if ((windHour.windSpeedKmh ?? -1) >= WIND_ALERT_KMH) [kind, hour] = ['wind', windHour]
  else if ((heatHour.feelsLikeC ?? -100) >= HEAT_ALERT_FEELS_LIKE_C) [kind, hour] = ['heat', heatHour]
  if (!kind) return { skipped: 'nothing_notable' }

  const tz = zone ?? forecast.timezone
  const when = clock(hour.startsAt, tz)
  const where = place ? ` for ${place}` : ''
  const facts = {
    severe: { title: 'Severe weather possible on your trip', text: `${hour.condition} is forecast${where} around ${when}${hour.rainChancePercent == null ? '' : `, with a ${hour.rainChancePercent}% chance of rain`}. Check the forecast and consider leaving earlier or changing plans.` },
    rain: { title: 'Rain is likely on your trip', text: `A ${hour.rainChancePercent}% chance of rain is forecast${where} around ${when}. Consider an umbrella or leaving a little earlier.` },
    wind: { title: 'Strong wind is forecast', text: `Wind of about ${hour.windSpeedKmh} km/h is forecast${where} around ${when}. Allow extra time.` },
    heat: { title: 'Very hot weather is forecast', text: `It may feel like ${hour.feelsLikeC}°C${where} around ${when}. Take water and allow for a slower trip.` },
  }[kind]

  const body = `${facts.text} Forecast loaded at ${clock(loadedAt, tz)}; forecasts can change and are not guaranteed.`
  return {
    alert: {
      kind,
      type: 'WEATHER_ALERT',
      category: 'weather',
      title: facts.title,
      body,
      forecastFor: hour.startsAt.toISOString(),
      forecastLoadedAt: loadedAt.toISOString(),
      leadText: plural(Math.round((departureTime.getTime() - now.getTime()) / MIN), 'minute'),
    },
  }
}

/** Is `now` inside the alert window: from `leadMinutes` before departure until departure (never after leaving, never after the start)? */
export const inAlertWindow = ({ now, departureTime, eventStart, leadMinutes }) =>
  now.getTime() < eventStart.getTime() && now.getTime() >= departureTime.getTime() - leadMinutes * MIN && now.getTime() < departureTime.getTime()
