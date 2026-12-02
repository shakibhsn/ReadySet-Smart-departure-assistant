import { prisma, supportsField } from '../config/database.js'
import { AppError } from '../utils/apiResponse.js'

// The weather location the user chose in Weather & Explore, stored per user so it follows them across devices.
// It lives in user_preferences.weather_location (JSONB, NULL = not chosen). Only the caller's own row is ever touched.

export const weatherLocationSupported = () => supportsField('UserPreference', 'weatherLocation')

const clean = (input) => ({
  name: input.name,
  area: input.area || null,
  latitude: input.latitude,
  longitude: input.longitude,
  country: input.country || null,
  source: input.source === 'gps' ? 'gps' : 'search',
})

/** Reads the stored value defensively: anything malformed in the column is treated as "not chosen". */
const read = (value) => {
  if (!value || typeof value !== 'object') return null
  const { name, latitude, longitude } = value
  if (typeof name !== 'string' || !name || !Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null
  return clean(value)
}

export async function getWeatherLocation(userId) {
  if (!weatherLocationSupported()) return { supported: false, location: null }
  const row = await prisma.userPreference.findUnique({ where: { userId }, select: { weatherLocation: true } })
  return { supported: true, location: read(row?.weatherLocation) }
}

export async function setWeatherLocation(userId, input) {
  if (!weatherLocationSupported()) throw new AppError(409, 'Saving the weather location needs a database update that has not been applied.')
  const location = clean(input)
  await prisma.userPreference.upsert({ where: { userId }, create: { userId, weatherLocation: location }, update: { weatherLocation: location } })
  return { supported: true, location }
}

export async function clearWeatherLocation(userId) {
  if (!weatherLocationSupported()) throw new AppError(409, 'Saving the weather location needs a database update that has not been applied.')
  await prisma.userPreference.updateMany({ where: { userId }, data: { weatherLocation: null } })
  return { supported: true, location: null }
}
