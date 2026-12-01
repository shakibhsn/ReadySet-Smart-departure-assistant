import { prisma, supportsField } from '../../config/database.js'
import { AppError } from '../../utils/apiResponse.js'
import { LEAD_MINUTE_CHOICES, RAIN_THRESHOLD_CHOICES, resolveWeatherPrefs } from './weatherAlertRules.js'

// Per-user weather alert settings. They live in user_preferences columns that are added by a migration that is
// prepared but NOT applied yet (docs/proposed/phase_4_6). Until then the API says so honestly: it reports the defaults
// that apply, `supported: false`, and refuses changes (409) instead of pretending to save them.

const COLUMNS = { enabled: 'weatherAlertsEnabled', rainThresholdPercent: 'weatherRainThreshold', leadMinutes: 'weatherAlertLeadMinutes' }
export const weatherPrefsSupported = () => Object.values(COLUMNS).every((c) => supportsField('UserPreference', c))
export const weatherLocationSupported = () => supportsField('Event', 'destinationLatitude') && supportsField('Event', 'destinationLongitude')

export async function getWeatherAlertPreferences(userId) {
  const base = { rainThresholdChoices: RAIN_THRESHOLD_CHOICES, leadMinuteChoices: LEAD_MINUTE_CHOICES, destinationCoordinatesSupported: weatherLocationSupported() }
  if (!weatherPrefsSupported()) return { supported: false, ...resolveWeatherPrefs({}), ...base, note: 'Weather alert settings cannot be saved yet: they need a database update that has not been applied. The defaults shown apply.' }
  const row = await prisma.userPreference.findUnique({ where: { userId }, select: Object.fromEntries(Object.values(COLUMNS).map((c) => [c, true])) })
  return { supported: true, ...resolveWeatherPrefs({ enabled: row?.weatherAlertsEnabled, rainThresholdPercent: row?.weatherRainThreshold ?? undefined, leadMinutes: row?.weatherAlertLeadMinutes ?? undefined }), ...base }
}

/** Maps the API body to the stored column names (pure, unit-tested). */
export const toColumns = (body) => Object.fromEntries(Object.entries(COLUMNS).filter(([key]) => body[key] !== undefined).map(([key, column]) => [column, body[key]]))

export async function updateWeatherAlertPreferences(userId, body) {
  if (!weatherPrefsSupported()) throw new AppError(409, 'Weather alert settings cannot be saved yet: they need a database update that has not been applied.')
  await prisma.userPreference.update({ where: { userId }, data: toColumns(body) })
  return getWeatherAlertPreferences(userId)
}
