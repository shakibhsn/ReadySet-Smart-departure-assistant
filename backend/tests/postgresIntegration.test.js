// Post-migration integration tests against the REAL PostgreSQL test database (no in-memory stand-ins for storage).
// They prove the columns, CHECK constraints, defaults, foreign keys and the code paths that depend on them
// (migrations 20261126000000_weather_location and 20261127000000_phase_3_6).
import crypto from 'node:crypto'
import request from 'supertest'
import * as webpush from 'web-push'
import { describe, expect, it } from 'vitest'
import { createApp } from '../src/app.js'
import { prisma, supportsField, supportsModel } from '../src/config/database.js'
import { pushConfigFrom } from '../src/services/push/push.service.js'
import { databaseStore, MAX_DEVICES_PER_USER } from '../src/services/push/pushSubscriptions.service.js'
import { bearer, registerAndLogin } from './helpers.js'

const vapid = webpush.generateVAPIDKeys()
const config = pushConfigFrom({ VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'mailto:ops@readyset.test' })
const sent = []
const sender = { async sendNotification(sub) { sent.push(sub.endpoint); return { statusCode: 201 } } }
const app = createApp({ authRateLimit: { limit: 1000 }, pushRateLimit: { limit: 1000 }, pushOptions: { config, store: databaseStore, sender } })
const api = () => request(app)

const b64 = (buf) => Buffer.from(buf).toString('base64url')
const browserSub = (endpoint) => {
  const ecdh = crypto.createECDH('prime256v1')
  ecdh.generateKeys()
  return { endpoint, keys: { p256dh: b64(ecdh.getPublicKey()), auth: b64(crypto.randomBytes(16)) } }
}
const fcm = () => browserSub(`https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`)
const eventBody = (extra = {}) => ({ title: 'Meeting', category: 'business', startAt: '2030-05-10T10:00', timezone: 'Asia/Dhaka', destination: 'Gulshan 2', travelDurationMinutes: 30, preparationMinutes: 20, arrivalBufferMinutes: 10, ...extra })
const rejects = async (promise) => { try { await promise } catch (e) { return e } return null }

describe('the migrated schema is what the code detected', () => {
  it('the generated client and the database both know every new column and table', async () => {
    for (const f of ['weatherLocation', 'weatherAlertsEnabled', 'weatherRainThreshold', 'weatherAlertLeadMinutes', 'emailReminderLeadMinutes']) expect(supportsField('UserPreference', f), f).toBe(true)
    for (const f of ['destinationLatitude', 'destinationLongitude']) expect(supportsField('Event', f), f).toBe(true)
    expect(supportsModel('PushSubscription')).toBe(true)
    const cols = await prisma.$queryRaw`select table_name, column_name from information_schema.columns where table_schema = 'public' and column_name in ('weather_location','weather_alerts_enabled','weather_rain_threshold','weather_alert_lead_minutes','email_reminder_lead_minutes','destination_latitude','destination_longitude')`
    expect(cols).toHaveLength(7)
    const tables = await prisma.$queryRaw`select 1 from information_schema.tables where table_schema = 'public' and table_name = 'push_subscriptions'`
    expect(tables).toHaveLength(1)
  })

  it('both migrations are recorded as finished', async () => {
    const rows = await prisma.$queryRaw`select migration_name from _prisma_migrations where finished_at is not null and rolled_back_at is null and migration_name in ('20261126000000_weather_location', '20261127000000_phase_3_6')`
    expect(rows).toHaveLength(2)
  })

  it('a new account gets the documented defaults (existing behaviour unchanged)', async () => {
    const { user } = await registerAndLogin()
    const p = await prisma.userPreference.findUnique({ where: { userId: user.id } })
    expect(p).toMatchObject({ weatherLocation: null, weatherAlertsEnabled: true, weatherRainThreshold: 60, weatherAlertLeadMinutes: 120, emailReminderLeadMinutes: 0 })
  })
})

describe('database CHECK constraints (the last line of defence behind the API validation)', () => {
  it('refuse a half destination position and out-of-range coordinates', async () => {
    const { user, token } = await registerAndLogin()
    const { id } = (await api().post('/api/events').set(bearer(token)).send(eventBody())).body.data.event
    for (const [lat, lon] of [[10, null], [null, 10], [91, 10], [-91, 10], [10, 181], [10, -181]]) {
      const e = await rejects(prisma.$executeRaw`update events set destination_latitude = ${lat}, destination_longitude = ${lon} where id = ${id}::uuid and user_id = ${user.id}::uuid`)
      expect(e, `${lat},${lon}`).not.toBeNull()
      expect(String(e.message)).toMatch(/events_destination_position_check|check constraint/i)
    }
    expect(await prisma.$executeRaw`update events set destination_latitude = 23.8, destination_longitude = 90.4 where id = ${id}::uuid`).toBe(1)
  })

  it('refuse alert and email settings outside the allowed choices', async () => {
    const { user } = await registerAndLogin()
    for (const [column, value] of [['weather_rain_threshold', 0], ['weather_rain_threshold', 101], ['weather_alert_lead_minutes', 45], ['email_reminder_lead_minutes', 7]]) {
      const e = await rejects(prisma.$executeRawUnsafe(`update user_preferences set ${column} = ${Number(value)} where user_id = '${user.id}'::uuid`))
      expect(e, `${column}=${value}`).not.toBeNull()
    }
  })

  it('every choice the API offers is accepted by the database', async () => {
    const { user, token } = await registerAndLogin()
    const prefs = (await api().get('/api/users/me/weather-alert-preferences').set(bearer(token))).body.data.preferences
    for (const rainThresholdPercent of prefs.rainThresholdChoices) for (const leadMinutes of prefs.leadMinuteChoices) {
      const res = await api().patch('/api/users/me/weather-alert-preferences').set(bearer(token)).send({ rainThresholdPercent, leadMinutes })
      expect(res.status, `${rainThresholdPercent}/${leadMinutes}`).toBe(200)
    }
    const timing = (await api().get('/api/users/me/email-reminder-timing').set(bearer(token))).body.data.timing
    expect(timing.supported).toBe(true)
    for (const leadMinutes of timing.choices ?? [0, 5, 10, 15, 30, 60]) expect((await api().patch('/api/users/me/email-reminder-timing').set(bearer(token)).send({ leadMinutes })).status, String(leadMinutes)).toBe(200)
    expect(await prisma.userPreference.count({ where: { userId: user.id } })).toBe(1)
  })
})

describe('destination position on events (stored in PostgreSQL)', () => {
  it('is saved, returned, kept when other fields change, and cleared when the destination text changes', async () => {
    const { token } = await registerAndLogin()
    const created = await api().post('/api/events').set(bearer(token)).send(eventBody({ destinationLatitude: 23.7925, destinationLongitude: 90.4078 }))
    expect(created.status).toBe(201)
    const id = created.body.data.event.id
    expect(created.body.data.event).toMatchObject({ destinationLatitude: 23.7925, destinationLongitude: 90.4078 })
    const row = await prisma.event.findUnique({ where: { id } })
    expect([row.destinationLatitude, row.destinationLongitude]).toEqual([23.7925, 90.4078])

    const renamedNotes = await api().patch(`/api/events/${id}`).set(bearer(token)).send({ notes: 'bring laptop' })
    expect(renamedNotes.body.data.event).toMatchObject({ destinationLatitude: 23.7925, destinationLongitude: 90.4078 })

    const moved = await api().patch(`/api/events/${id}`).set(bearer(token)).send({ destination: 'Dhanmondi 27' })
    expect(moved.body.data.event.destinationLatitude ?? null).toBeNull() // the old position no longer describes this place
    const after = await prisma.event.findUnique({ where: { id } })
    expect([after.destinationLatitude, after.destinationLongitude]).toEqual([null, null])
  })

  it('half or impossible positions are 400 and nothing is saved', async () => {
    const { token } = await registerAndLogin()
    for (const extra of [{ destinationLatitude: 23.8 }, { destinationLongitude: 90.4 }, { destinationLatitude: 123, destinationLongitude: 90 }]) {
      expect((await api().post('/api/events').set(bearer(token)).send(eventBody(extra))).status).toBe(400)
    }
    expect((await api().get('/api/events').set(bearer(token))).body.data.events).toHaveLength(0)
  })

  it("a user cannot attach a position to someone else's event", async () => {
    const a = await registerAndLogin()
    const b = await registerAndLogin()
    const id = (await api().post('/api/events').set(bearer(a.token)).send(eventBody())).body.data.event.id
    const res = await api().patch(`/api/events/${id}`).set(bearer(b.token)).send({ destinationLatitude: 1, destinationLongitude: 2 })
    expect(res.status).toBe(404)
    expect((await prisma.event.findUnique({ where: { id } })).destinationLatitude).toBeNull()
  })
})

describe('weather alert settings and email timing (stored in PostgreSQL)', () => {
  it('persist per user and never leak to another account', async () => {
    const a = await registerAndLogin()
    const b = await registerAndLogin()
    const saved = await api().patch('/api/users/me/weather-alert-preferences').set(bearer(a.token)).send({ enabled: false, rainThresholdPercent: 80, leadMinutes: 60 })
    expect(saved.status).toBe(200)
    expect(saved.body.data.preferences).toMatchObject({ supported: true, enabled: false, rainThresholdPercent: 80, leadMinutes: 60 })
    expect(await prisma.userPreference.findUnique({ where: { userId: a.user.id }, select: { weatherAlertsEnabled: true, weatherRainThreshold: true, weatherAlertLeadMinutes: true } })).toEqual({ weatherAlertsEnabled: false, weatherRainThreshold: 80, weatherAlertLeadMinutes: 60 })
    expect((await api().get('/api/users/me/weather-alert-preferences').set(bearer(b.token))).body.data.preferences).toMatchObject({ enabled: true, rainThresholdPercent: 60, leadMinutes: 120 })
    await api().patch('/api/users/me/email-reminder-timing').set(bearer(a.token)).send({ leadMinutes: 30 })
    expect((await api().get('/api/users/me/email-reminder-timing').set(bearer(a.token))).body.data.timing).toMatchObject({ supported: true, leadMinutes: 30 })
    expect((await api().get('/api/users/me/email-reminder-timing').set(bearer(b.token))).body.data.timing.leadMinutes).toBe(0)
  })

  it('values outside the allowed choices are rejected by the API (400) and the stored value is unchanged', async () => {
    const { user, token } = await registerAndLogin()
    for (const body of [{ rainThresholdPercent: 0 }, { rainThresholdPercent: 101 }, { leadMinutes: 45 }, { enabled: 'yes' }, { admin: true }, {}]) {
      expect((await api().patch('/api/users/me/weather-alert-preferences').set(bearer(token)).send(body)).status, JSON.stringify(body)).toBe(400)
    }
    expect((await api().patch('/api/users/me/email-reminder-timing').set(bearer(token)).send({ leadMinutes: 7 })).status).toBe(400)
    expect((await prisma.userPreference.findUnique({ where: { userId: user.id } })).weatherRainThreshold).toBe(60)
  })
})

describe('weather location (stored in PostgreSQL, per user)', () => {
  const place = { name: 'Gulshan', area: 'Dhaka, Bangladesh', latitude: 23.79, longitude: 90.41, country: 'Bangladesh', source: 'search' }

  it('requires a login', async () => {
    expect((await api().get('/api/users/me/weather-location')).status).toBe(401)
    expect((await api().put('/api/users/me/weather-location').send(place)).status).toBe(401)
    expect((await api().delete('/api/users/me/weather-location')).status).toBe(401)
  })

  it('starts empty, saves, reads back, replaces and clears', async () => {
    const { user, token } = await registerAndLogin()
    expect((await api().get('/api/users/me/weather-location').set(bearer(token))).body.data).toEqual({ supported: true, location: null })
    const saved = await api().put('/api/users/me/weather-location').set(bearer(token)).send(place)
    expect(saved.status).toBe(200)
    expect(saved.body.data.location).toEqual(place)
    expect((await prisma.userPreference.findUnique({ where: { userId: user.id } })).weatherLocation).toEqual(place)
    expect((await api().get('/api/users/me/weather-location').set(bearer(token))).body.data.location).toEqual(place)
    const other = { ...place, name: 'Motijheel', latitude: 23.73, longitude: 90.42, source: 'gps' }
    expect((await api().put('/api/users/me/weather-location').set(bearer(token)).send(other)).body.data.location.name).toBe('Motijheel')
    expect((await api().delete('/api/users/me/weather-location').set(bearer(token))).body.data.location).toBeNull()
    expect((await prisma.userPreference.findUnique({ where: { userId: user.id } })).weatherLocation).toBeNull()
  })

  it("one user's location is never visible to or changed by another", async () => {
    const a = await registerAndLogin()
    const b = await registerAndLogin()
    await api().put('/api/users/me/weather-location').set(bearer(a.token)).send(place)
    expect((await api().get('/api/users/me/weather-location').set(bearer(b.token))).body.data.location).toBeNull()
    await api().delete('/api/users/me/weather-location').set(bearer(b.token))
    expect((await api().get('/api/users/me/weather-location').set(bearer(a.token))).body.data.location).toEqual(place)
  })

  it.each([
    ['no name', { ...place, name: '' }],
    ['latitude out of range', { ...place, latitude: 91 }],
    ['longitude out of range', { ...place, longitude: -181 }],
    ['a text latitude', { ...place, latitude: '23.7' }],
    ['an unknown field (mass assignment)', { ...place, userId: 'someone-else' }],
    ['a bad source', { ...place, source: 'telepathy' }],
    ['an oversized name', { ...place, name: 'x'.repeat(500) }],
  ])('rejects %s with 400 and stores nothing', async (_n, body) => {
    const { user, token } = await registerAndLogin()
    expect((await api().put('/api/users/me/weather-location').set(bearer(token)).send(body)).status).toBe(400)
    expect((await prisma.userPreference.findUnique({ where: { userId: user.id } })).weatherLocation).toBeNull()
  })

  it('a malformed value somehow present in the column is read as "not chosen", never returned', async () => {
    const { user, token } = await registerAndLogin()
    await prisma.userPreference.update({ where: { userId: user.id }, data: { weatherLocation: { name: 'x', latitude: 'north' } } })
    expect((await api().get('/api/users/me/weather-location').set(bearer(token))).body.data.location).toBeNull()
  })
})

describe('push subscriptions in PostgreSQL (the real store)', () => {
  it('subscribe stores a row, status reports it, unsubscribe removes only the owner’s row', async () => {
    const a = await registerAndLogin()
    const b = await registerAndLogin()
    const sub = fcm()
    expect((await api().post('/api/push/subscribe').set(bearer(a.token)).set('User-Agent', 'TestBrowser/1').send(sub)).status).toBe(200)
    const row = await prisma.pushSubscription.findUnique({ where: { endpoint: sub.endpoint } })
    expect(row).toMatchObject({ userId: a.user.id, p256dh: sub.keys.p256dh, auth: sub.keys.auth, failureCount: 0 })
    expect((await api().get('/api/push/status').set(bearer(a.token))).body.data).toMatchObject({ supported: true, subscribed: true })
    expect((await api().get('/api/push/status').set(bearer(b.token))).body.data.subscribed).toBe(false)
    await api().delete('/api/push/subscribe').set(bearer(b.token)).send({ endpoint: sub.endpoint }) // not mine: nothing happens
    expect(await prisma.pushSubscription.count({ where: { endpoint: sub.endpoint } })).toBe(1)
    await api().delete('/api/push/subscribe').set(bearer(a.token)).send({ endpoint: sub.endpoint })
    expect(await prisma.pushSubscription.count({ where: { endpoint: sub.endpoint } })).toBe(0)
  })

  it('subscribing the same device twice keeps one row (unique endpoint)', async () => {
    const { user, token } = await registerAndLogin()
    const sub = fcm()
    await api().post('/api/push/subscribe').set(bearer(token)).send(sub)
    await api().post('/api/push/subscribe').set(bearer(token)).send(sub)
    expect(await prisma.pushSubscription.count({ where: { userId: user.id } })).toBe(1)
  })

  it('keeps at most the newest devices per user', async () => {
    const { user, token } = await registerAndLogin()
    const subs = Array.from({ length: MAX_DEVICES_PER_USER + 2 }, fcm)
    for (const s of subs) await api().post('/api/push/subscribe').set(bearer(token)).send(s)
    const kept = await prisma.pushSubscription.findMany({ where: { userId: user.id }, select: { endpoint: true } })
    expect(kept).toHaveLength(MAX_DEVICES_PER_USER)
    expect(kept.map((k) => k.endpoint)).toContain(subs.at(-1).endpoint)
    expect(kept.map((k) => k.endpoint)).not.toContain(subs[0].endpoint)
  })

  it('"send a test" reaches only the caller’s own devices', async () => {
    const a = await registerAndLogin()
    const b = await registerAndLogin()
    const mine = fcm()
    const theirs = fcm()
    await api().post('/api/push/subscribe').set(bearer(a.token)).send(mine)
    await api().post('/api/push/subscribe').set(bearer(b.token)).send(theirs)
    sent.length = 0
    const res = await api().post('/api/push/test').set(bearer(a.token)).send({})
    expect(res.status).toBe(200)
    expect(sent).toEqual([mine.endpoint])
  })

  it('a push service answering 410 removes that subscription from the database', async () => {
    const { token } = await registerAndLogin()
    const gone = createApp({ authRateLimit: { limit: 1000 }, pushRateLimit: { limit: 1000 }, pushOptions: { config, store: databaseStore, sender: { async sendNotification() { throw Object.assign(new Error('gone'), { statusCode: 410 }) } } } })
    const sub = fcm()
    await request(gone).post('/api/push/subscribe').set(bearer(token)).send(sub)
    await request(gone).post('/api/push/test').set(bearer(token)).send({})
    expect(await prisma.pushSubscription.count({ where: { endpoint: sub.endpoint } })).toBe(0)
  })

  it('deleting an account removes its subscriptions (foreign key cascade), and only theirs', async () => {
    const a = await registerAndLogin()
    const b = await registerAndLogin()
    await api().post('/api/push/subscribe').set(bearer(a.token)).send(fcm())
    await api().post('/api/push/subscribe').set(bearer(b.token)).send(fcm())
    await prisma.user.delete({ where: { id: a.user.id } }) // a throwaway user created by this test
    expect(await prisma.pushSubscription.count({ where: { userId: a.user.id } })).toBe(0)
    expect(await prisma.pushSubscription.count({ where: { userId: b.user.id } })).toBe(1)
  })

  it('refuses an endpoint that is not a real push service and stores nothing', async () => {
    const { user, token } = await registerAndLogin()
    const res = await api().post('/api/push/subscribe').set(bearer(token)).send(browserSub('http://169.254.169.254/latest/meta-data'))
    expect(res.status).toBe(400)
    expect(await prisma.pushSubscription.count({ where: { userId: user.id } })).toBe(0)
  })
})
