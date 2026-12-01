import { describe, expect, it, vi } from 'vitest'
import { prisma } from '../src/config/database.js'
import { DEFAULT_WEATHER_ALERT_PREFS, evaluateWeatherAlert, hoursBetween, inAlertWindow, resolveWeatherPrefs, weatherDedupeKey } from '../src/services/weatherAlerts/weatherAlertRules.js'
import { runWeatherAlertSweep, storedDestination } from '../src/services/weatherAlerts/weatherAlertSweep.service.js'
import { api, bearer, registerAndLogin } from './helpers.js'

// Event 2030-05-10 10:00 Asia/Dhaka (04:00Z), travel 35, prep 30, buffer 10:
//   preparation 02:45Z · departure 03:15Z (09:15 local) · target arrival 03:50Z. Default alert lead = 120 minutes (window opens 01:15Z).
const at = (hhmm) => new Date(`2030-05-10T${hhmm}:00Z`)
const departure = at('03:15')
const start = at('04:00')

const hour = (time, over = {}) => ({ time, temperatureC: 30, feelsLikeC: 33, rainChancePercent: 10, windSpeedKmh: 10, condition: 'Partly cloudy', icon: 'partly-cloudy', severeCondition: false, ...over })
const forecast = (over = {}, hourOver = {}) => ({
  status: 'ok', stale: false, fetchedAt: '2030-05-10T07:30:00.000Z', timezone: 'Asia/Dhaka',
  hourly: [hour('2030-05-10T08:00'), hour('2030-05-10T09:00', hourOver), hour('2030-05-10T10:00'), hour('2030-05-10T11:00')], ...over,
})
// forecast loaded at 07:30 local = 01:30Z
const loadedAt = '2030-05-10T01:30:00.000Z'
const run = (over = {}, hourOver = {}, extra = {}) =>
  evaluateWeatherAlert({ forecast: forecast({ fetchedAt: loadedAt, ...over }, hourOver), departureTime: departure, eventStart: start, place: 'Gulshan 2', now: at('02:00'), ...extra })

describe('weather alert rules (pure)', () => {
  it('picks only the forecast hours that overlap the trip window (09:15 to 10:00 local), in the forecast\'s own timezone', () => {
    const hours = hoursBetween(forecast({ fetchedAt: loadedAt }), departure, start)
    expect(hours.map((h) => h.time)).toEqual(['2030-05-10T09:00'])
  })

  it('rain at or above the threshold produces a rain alert that names the place and hour, the data age, and is not a guarantee', () => {
    const { alert } = run({}, { rainChancePercent: 70, condition: 'Rain' })
    expect(alert).toMatchObject({ kind: 'rain', type: 'WEATHER_ALERT', category: 'weather', forecastFor: '2030-05-10T03:00:00.000Z', forecastLoadedAt: loadedAt })
    expect(alert.body).toContain('70% chance of rain')
    expect(alert.body).toContain('Gulshan 2')
    expect(alert.body).toContain('9:00 AM')
    expect(alert.body).toContain('Forecast loaded at 7:30 AM')
    expect(alert.body).toMatch(/not guaranteed/)
    expect(alert.body).not.toMatch(/will rain|definitely|guaranteed to/i)
  })

  it('a forecast below the threshold produces nothing', () => {
    expect(run({}, { rainChancePercent: 59 })).toEqual({ skipped: 'nothing_notable' })
  })

  it('the rain threshold is configurable', () => {
    expect(run({}, { rainChancePercent: 45 }, { prefs: resolveWeatherPrefs({ rainThresholdPercent: 40 }) }).alert?.kind).toBe('rain')
    expect(run({}, { rainChancePercent: 45 }, { prefs: resolveWeatherPrefs({ rainThresholdPercent: 50 }) })).toEqual({ skipped: 'nothing_notable' })
  })

  it('severe conditions win over rain; then wind; then heat', () => {
    expect(run({}, { rainChancePercent: 90, severeCondition: true, condition: 'Thunderstorm' }).alert.kind).toBe('severe')
    expect(run({}, { windSpeedKmh: 45 }).alert.kind).toBe('wind')
    expect(run({}, { feelsLikeC: 40 }).alert.kind).toBe('heat')
    expect(run({}, { rainChancePercent: 80, windSpeedKmh: 60, feelsLikeC: 41 }).alert.kind).toBe('rain')
  })

  it.each([
    ['a stale forecast (the provider was down)', { stale: true }],
    ['a forecast loaded more than 3 hours ago', { fetchedAt: '2030-05-09T21:00:00.000Z' }],
    ['a forecast with no load time', { fetchedAt: undefined }],
  ])('%s never produces an alert', (_n, over) => {
    expect(run({ ...over }, { rainChancePercent: 95 })).toEqual({ skipped: 'stale' })
  })

  it.each([[null], [{ status: 'timeout' }], [{ status: 'provider_unavailable' }]])('no usable forecast (%j) produces nothing', (fc) => {
    expect(evaluateWeatherAlert({ forecast: fc, departureTime: departure, eventStart: start, now: at('02:00') })).toEqual({ skipped: 'no_forecast' })
  })

  it('a forecast that does not cover the trip produces nothing', () => {
    expect(run({ hourly: [hour('2030-05-12T09:00', { rainChancePercent: 99 })] })).toEqual({ skipped: 'no_hours' })
  })

  it('switched off by the user', () => {
    expect(run({}, { rainChancePercent: 99 }, { prefs: { ...DEFAULT_WEATHER_ALERT_PREFS, enabled: false } })).toEqual({ skipped: 'disabled' })
  })

  it('the alert window runs from the lead time until departure, never after leaving or after the start', () => {
    const w = (now, lead = 120) => inAlertWindow({ now, departureTime: departure, eventStart: start, leadMinutes: lead })
    expect(w(at('01:14'))).toBe(false)
    expect(w(at('01:15'))).toBe(true)
    expect(w(at('03:14'))).toBe(true)
    expect(w(at('03:15'))).toBe(false)
    expect(w(at('03:30'))).toBe(false)
    expect(w(at('02:30'), 30)).toBe(false) // 30-minute lead opens at 02:45
    expect(w(at('02:50'), 30)).toBe(true)
  })

  it('preferences fall back to defaults and ignore values that are not allowed', () => {
    expect(resolveWeatherPrefs({})).toEqual(DEFAULT_WEATHER_ALERT_PREFS)
    expect(resolveWeatherPrefs({ rainThresholdPercent: 150, leadMinutes: 7 })).toEqual(DEFAULT_WEATHER_ALERT_PREFS)
    expect(resolveWeatherPrefs({ enabled: false, rainThresholdPercent: 80, leadMinutes: 60 })).toEqual({ enabled: false, rainThresholdPercent: 80, leadMinutes: 60 })
  })

  it('the dedupe key is stable per occurrence and kind', () => {
    expect(weatherDedupeKey('e1', start, 'rain')).toBe('w:e1:2030-05-10T04:00:00.000Z:rain')
    expect(weatherDedupeKey('e1', start, 'rain')).not.toBe(weatherDedupeKey('e1', start, 'wind'))
  })

  it('stored destination coordinates are used only while the occurrence still goes to that destination', () => {
    const series = { destination: 'Gulshan 2', destinationLatitude: 23.79, destinationLongitude: 90.41 }
    expect(storedDestination(series, { destination: 'Gulshan 2' })).toEqual({ latitude: 23.79, longitude: 90.41, name: 'Gulshan 2' })
    expect(storedDestination(series, { destination: 'Airport' })).toBeNull()
    expect(storedDestination({ destination: 'Gulshan 2' }, { destination: 'Gulshan 2' })).toBeNull()
  })
})

// ---------- the sweep against the real database (location and forecast come from injected providers) ----------
const make = async (token, overrides = {}) =>
  (await api().post('/api/events').set(bearer(token)).send({ title: 'Client meeting', category: 'business', startAt: '2030-05-10T10:00', timezone: 'Asia/Dhaka', destination: 'Gulshan 2', travelDurationMinutes: 35, preparationMinutes: 30, arrivalBufferMinutes: 10, ...overrides })).body.data.event
const alerts = (userId) => prisma.notification.findMany({ where: { userId, type: 'WEATHER_ALERT' } })
const rainy = () => forecast({ fetchedAt: loadedAt }, { rainChancePercent: 80, condition: 'Rain' })
const deps = (over = {}) => ({ resolveLocation: async () => ({ latitude: 23.79, longitude: 90.41, name: 'Gulshan 2' }), getForecast: async () => rainy(), ...over })

describe('weather alert sweep', () => {
  it('creates ONE weather notification when the window is open and the forecast is notable', async () => {
    const { user, token } = await registerAndLogin()
    await make(token)
    const res = await runWeatherAlertSweep(at('02:00'), deps())
    expect(res.created).toBe(1)
    const [n] = await alerts(user.id)
    expect(n).toMatchObject({ category: 'weather', type: 'WEATHER_ALERT', occurrenceStart: start })
    expect(n.body).toContain('80% chance of rain')
  })

  it('never duplicates: the same sweep twice, a later sweep, and a restart all insert nothing more', async () => {
    const { user, token } = await registerAndLogin()
    await make(token)
    await runWeatherAlertSweep(at('02:00'), deps())
    const again = await Promise.all([runWeatherAlertSweep(at('02:00'), deps()), runWeatherAlertSweep(at('02:30'), deps())])
    expect(again.map((r) => r.created)).toEqual([0, 0])
    expect(await alerts(user.id)).toHaveLength(1)
  })

  it('does not alert before the window opens, after departure, or after the event started', async () => {
    const { user, token } = await registerAndLogin()
    await make(token)
    for (const t of ['01:00', '03:20', '04:30']) expect((await runWeatherAlertSweep(at(t), deps())).created).toBe(0)
    expect(await alerts(user.id)).toHaveLength(0)
  })

  it('sends nothing for a calm forecast, a stale forecast, a provider failure or a missing location', async () => {
    const { user, token } = await registerAndLogin()
    await make(token)
    expect((await runWeatherAlertSweep(at('02:00'), deps({ getForecast: async () => forecast({ fetchedAt: loadedAt }) }))).created).toBe(0)
    expect((await runWeatherAlertSweep(at('02:00'), deps({ getForecast: async () => ({ ...rainy(), stale: true }) }))).created).toBe(0)
    expect((await runWeatherAlertSweep(at('02:00'), deps({ getForecast: async () => { throw new Error('down') } }))).created).toBe(0)
    const noLoc = await runWeatherAlertSweep(at('02:00'), deps({ resolveLocation: async () => null }))
    expect(noLoc.created).toBe(0)
    expect(noLoc.skipped.no_location).toBeGreaterThanOrEqual(1)
    expect(await alerts(user.id)).toHaveLength(0)
  })

  it('respects the user\'s notification switch and a skipped occurrence of a series', async () => {
    const off = await registerAndLogin()
    await make(off.token)
    await api().patch('/api/users/me/notification-preferences').set(bearer(off.token)).send({ enabled: false })
    await runWeatherAlertSweep(at('02:00'), deps())
    expect(await alerts(off.user.id)).toHaveLength(0)

    const series = await registerAndLogin()
    const ev = await make(series.token, { recurrence: { frequency: 'DAILY', interval: 1, count: 2 } })
    await api().post(`/api/events/${ev.id}/occurrences/skip`).set(bearer(series.token)).send({ originalStart: '2030-05-10T04:00:00.000Z' })
    await runWeatherAlertSweep(at('02:00'), deps())
    expect(await alerts(series.user.id)).toHaveLength(0)
  })

  it('only ever touches the owner\'s notifications', async () => {
    const a = await registerAndLogin()
    const b = await registerAndLogin()
    await make(a.token)
    await runWeatherAlertSweep(at('02:00'), deps())
    expect(await alerts(a.user.id)).toHaveLength(1)
    expect(await alerts(b.user.id)).toHaveLength(0)
  })

  it('without stored destination coordinates (and no injected provider) the sweep does nothing and calls no weather provider', async () => {
    const { user, token } = await registerAndLogin()
    await make(token)
    const res = await runWeatherAlertSweep(at('02:00'))
    expect(res.created).toBe(0)
    expect(await alerts(user.id)).toHaveLength(0)
  })

  it('weather alerts appear in the API as high priority, category "weather", and can be filtered', async () => {
    const { user, token } = await registerAndLogin()
    await make(token)
    await runWeatherAlertSweep(at('02:00'), deps())
    const list = await api().get('/api/notifications').set(bearer(token))
    const item = list.body.data.notifications.find((n) => n.type === 'WEATHER_ALERT')
    expect(item).toMatchObject({ category: 'weather', priority: 'high' })
    const filtered = await api().get('/api/notifications?category=weather').set(bearer(token))
    expect(filtered.status).toBe(200)
    expect(filtered.body.data.notifications.every((n) => n.category === 'weather')).toBe(true)
    expect((await api().get('/api/notifications?priority=high').set(bearer(token))).body.data.notifications.some((n) => n.type === 'WEATHER_ALERT')).toBe(true)
    expect(user.id).toBeTruthy()
  })
})

describe('weather alert sweep: provider is only asked for imminent trips', () => {
  it('does not call the forecast provider outside the window', async () => {
    const { token } = await registerAndLogin()
    await make(token)
    const getForecast = vi.fn(async () => rainy())
    await runWeatherAlertSweep(at('00:30'), deps({ getForecast }))
    expect(getForecast).not.toHaveBeenCalled()
  })
})

describe('weather alert preferences API', () => {
  it('requires a login', async () => {
    expect((await api().get('/api/users/me/weather-alert-preferences')).status).toBe(401)
    expect((await api().patch('/api/users/me/weather-alert-preferences').send({ enabled: false })).status).toBe(401)
  })

  it('reports the defaults and, while the database update is not applied, says changes cannot be saved yet', async () => {
    const { token } = await registerAndLogin()
    const res = await api().get('/api/users/me/weather-alert-preferences').set(bearer(token))
    expect(res.status).toBe(200)
    const p = res.body.data.preferences
    expect(p).toMatchObject({ enabled: true, rainThresholdPercent: 60, leadMinutes: 120, rainThresholdChoices: expect.any(Array), leadMinuteChoices: expect.any(Array) })
    if (!p.supported) {
      expect(p.note).toMatch(/database update/)
      const patch = await api().patch('/api/users/me/weather-alert-preferences').set(bearer(token)).send({ rainThresholdPercent: 70 })
      expect(patch.status).toBe(409)
      expect(patch.body.message).toMatch(/database update/)
    }
  })

  it.each([
    [{ rainThresholdPercent: 55 }],
    [{ leadMinutes: 7 }],
    [{ enabled: 'yes' }],
    [{}],
    [{ enabled: true, userId: 'x' }],
  ])('rejects invalid input %j with 400 before anything is saved', async (body) => {
    const { token } = await registerAndLogin()
    expect((await api().patch('/api/users/me/weather-alert-preferences').set(bearer(token)).send(body)).status).toBe(400)
  })
})
