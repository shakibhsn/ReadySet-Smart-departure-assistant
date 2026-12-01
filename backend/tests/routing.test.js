import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app.js'
import { clearRoutingCache, estimateTravel, routingConfigFrom, routingStatus } from '../src/services/routing/routing.service.js'
import { bearer, registerAndLogin } from './helpers.js'

const json = (body, ok = true, status = 200) => ({ ok, status, json: async () => body })
const A = { latitude: 23.8103, longitude: 90.4125 }
const B = { latitude: 23.7461, longitude: 90.3742 }
const KEY = 'ors-test-key-0123456789'
const ors = { features: [{ properties: { summary: { distance: 7421.3, duration: 1311.6 } } }] }
const osrm = { code: 'Ok', routes: [{ distance: 7000, duration: 600 }] }

const orsConfig = routingConfigFrom({ ROUTING_PROVIDER: 'openrouteservice', ROUTING_API_KEY: KEY })
const osrmConfig = routingConfigFrom({ ROUTING_PROVIDER: 'osrm', ROUTING_URL: 'http://osrm.local:5000/' })

beforeEach(() => clearRoutingCache())

describe('routing configuration', () => {
  it('is off by default and reports not configured, without leaking any setting', () => {
    const c = routingConfigFrom({})
    expect(c.configured).toBe(false)
    expect(routingStatus(c)).toEqual({ configured: false, provider: null })
  })
  it('openrouteservice needs a key, osrm needs a URL', () => {
    expect(routingConfigFrom({ ROUTING_PROVIDER: 'openrouteservice' }).configured).toBe(false)
    expect(routingConfigFrom({ ROUTING_PROVIDER: 'osrm' }).configured).toBe(false)
    expect(routingStatus(orsConfig)).toEqual({ configured: true, provider: 'OpenRouteService' })
    expect(JSON.stringify(routingStatus(orsConfig))).not.toContain(KEY)
  })
})

describe('estimateTravel (pure service, fake provider over HTTP shape)', () => {
  it('never calls a provider when none is configured, and says so', async () => {
    const fetchFn = vi.fn()
    const r = await estimateTravel({ origin: A, destination: B }, routingConfigFrom({}), new Date(), fetchFn)
    expect(r.status).toBe('not_configured')
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('openrouteservice: rounds the duration UP to whole minutes, labels it an estimate without traffic, keeps the key out of the URL', async () => {
    const fetchFn = vi.fn(async () => json(ors))
    const r = await estimateTravel({ origin: A, destination: B }, orsConfig, new Date(), fetchFn)
    expect(r).toMatchObject({ status: 'ok', provider: 'OpenRouteService', estimate: true, trafficIncluded: false, durationSeconds: 1312, durationMinutes: 22, distanceMeters: 7421 })
    const [url, init] = fetchFn.mock.calls[0]
    expect(decodeURIComponent(String(url))).toContain('start=90.4125,23.8103')
    expect(decodeURIComponent(String(url))).toContain('end=90.3742,23.7461')
    expect(String(url)).not.toContain(KEY)
    expect(init.headers.Authorization).toBe(KEY)
  })

  it('osrm: uses the configured server and lon,lat order', async () => {
    const fetchFn = vi.fn(async () => json(osrm))
    const r = await estimateTravel({ origin: A, destination: B }, osrmConfig, new Date(), fetchFn)
    expect(r.durationMinutes).toBe(10)
    expect(String(fetchFn.mock.calls[0][0])).toBe('http://osrm.local:5000/route/v1/driving/90.4125,23.8103;90.3742,23.7461?overview=false')
  })

  it('a route that does not exist is reported, not invented', async () => {
    const r = await estimateTravel({ origin: A, destination: B }, osrmConfig, new Date(), async () => json({ code: 'NoRoute' }))
    expect(r.status).toBe('no_route')
    expect(r.durationMinutes).toBeUndefined()
  })

  it.each([
    ['a timeout', () => Promise.reject(Object.assign(new Error('t'), { name: 'TimeoutError' })), 'timeout'],
    ['a network failure', () => Promise.reject(new TypeError('down')), 'provider_unavailable'],
    ['an HTTP error', async () => json({}, false, 500), 'provider_unavailable'],
    ['a reply that is not a route', async () => json({ hello: 'world' }), 'provider_unavailable'],
    ['a nonsense duration', async () => json({ features: [{ properties: { summary: { distance: 1, duration: -5 } } }] }), 'provider_unavailable'],
  ])('%s gives a status and no duration', async (_n, impl, status) => {
    const r = await estimateTravel({ origin: A, destination: B }, orsConfig, new Date(), vi.fn(impl))
    expect(r.status).toBe(status)
    expect(r.durationMinutes).toBeUndefined()
  })

  it('caches the same pair for 30 minutes (one provider call), and failures are not cached', async () => {
    const fetchFn = vi.fn(async () => json(ors))
    const now = new Date('2030-05-10T10:00:00Z')
    await estimateTravel({ origin: A, destination: B }, orsConfig, now, fetchFn)
    await estimateTravel({ origin: A, destination: B }, orsConfig, new Date(now.getTime() + 10 * 60000), fetchFn)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    await estimateTravel({ origin: A, destination: B }, orsConfig, new Date(now.getTime() + 31 * 60000), fetchFn)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    clearRoutingCache()
    const bad = vi.fn().mockRejectedValueOnce(new TypeError('x')).mockResolvedValueOnce(json(ors))
    expect((await estimateTravel({ origin: A, destination: B }, orsConfig, now, bad)).status).toBe('provider_unavailable')
    expect((await estimateTravel({ origin: A, destination: B }, orsConfig, now, bad)).status).toBe('ok')
  })
})

describe('routing API', () => {
  const make = (routingConfig, fetchFn = vi.fn(async () => json(ors))) => {
    const app = createApp({ authRateLimit: { limit: 1000 }, routingRateLimit: { limit: 1000 }, routingConfig, routingOptions: { fetchFn } })
    return { api: () => request(app), fetchFn }
  }

  it('requires a login', async () => {
    const { api } = make(orsConfig)
    expect((await api().get('/api/routing/status')).status).toBe(401)
    expect((await api().post('/api/routing/estimate').send({ origin: A, destination: B })).status).toBe(401)
  })

  it('status says whether estimates exist, never the key', async () => {
    const { api } = make(orsConfig)
    const { token } = await registerAndLogin()
    const res = await api().get('/api/routing/status').set(bearer(token))
    expect(res.body.data).toEqual({ configured: true, provider: 'OpenRouteService', destinationPositionStorable: expect.any(Boolean) })
    expect(JSON.stringify(res.body)).not.toContain(KEY)
  })

  it('returns an estimate for valid coordinates and sends only coordinates to the provider', async () => {
    const { api, fetchFn } = make(orsConfig)
    const { token } = await registerAndLogin({ name: 'Private Person', email: 'private.person@readyset.test' })
    const res = await api().post('/api/routing/estimate').set(bearer(token)).send({ origin: A, destination: B })
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ status: 'ok', durationMinutes: 22, estimate: true, trafficIncluded: false })
    const sent = JSON.stringify(fetchFn.mock.calls)
    expect(sent).not.toMatch(/Private|private\.person|Bearer/)
  })

  it('without a provider it answers not_configured (200) instead of failing', async () => {
    const { api, fetchFn } = make(routingConfigFrom({}))
    const { token } = await registerAndLogin()
    const res = await api().post('/api/routing/estimate').set(bearer(token)).send({ origin: A, destination: B })
    expect(res.status).toBe(200)
    expect(res.body.data.status).toBe('not_configured')
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it.each([
    ['missing destination', { origin: A }],
    ['latitude out of range', { origin: { latitude: 99, longitude: 0 }, destination: B }],
    ['text instead of numbers', { origin: { latitude: '23.8', longitude: '90.4' }, destination: B }],
    ['the same place twice', { origin: A, destination: A }],
    ['an unknown field', { origin: A, destination: B, userId: 'x' }],
  ])('rejects %s with 400', async (_n, body) => {
    const { api } = make(orsConfig)
    const { token } = await registerAndLogin()
    expect((await api().post('/api/routing/estimate').set(bearer(token)).send(body)).status).toBe(400)
  })

  it('is rate limited', async () => {
    const app = createApp({ authRateLimit: { limit: 1000 }, routingRateLimit: { limit: 2 }, routingConfig: orsConfig, routingOptions: { fetchFn: async () => json(ors) } })
    const { token } = await registerAndLogin()
    const send = () => request(app).post('/api/routing/estimate').set(bearer(token)).send({ origin: A, destination: B })
    await send()
    await send()
    expect((await send()).status).toBe(429)
  })
})

describe('destination position on events (needs a database update that is not applied yet)', () => {
  const body = (extra = {}) => ({ title: 'Meeting', category: 'business', startAt: '2030-05-10T10:00', timezone: 'Asia/Dhaka', travelDurationMinutes: 30, preparationMinutes: 20, arrivalBufferMinutes: 10, ...extra })

  it('an event without a position is created exactly as before, and the public event has no position fields yet', async () => {
    const { token } = await registerAndLogin()
    const res = await request(createApp({ authRateLimit: { limit: 1000 } })).post('/api/events').set(bearer(token)).send(body())
    expect(res.status).toBe(201)
    const supported = (await request(createApp({ authRateLimit: { limit: 1000 } })).get('/api/routing/status').set(bearer(token))).body.data.destinationPositionStorable
    expect('destinationLatitude' in res.body.data.event).toBe(supported)
  })

  it('rejects a half position (400) and an impossible one (400)', async () => {
    const { token } = await registerAndLogin()
    const app = createApp({ authRateLimit: { limit: 1000 } })
    for (const extra of [{ destinationLatitude: 23.8 }, { destinationLongitude: 90.4 }, { destinationLatitude: 123, destinationLongitude: 90 }, { destinationLatitude: 23.8, destinationLongitude: 'x' }]) {
      expect((await request(app).post('/api/events').set(bearer(token)).send(body(extra))).status, JSON.stringify(extra)).toBe(400)
    }
  })

  it('while the column does not exist, a position is refused (409) instead of being silently dropped, and nothing is saved', async () => {
    const { token } = await registerAndLogin()
    const app = createApp({ authRateLimit: { limit: 1000 } })
    const storable = (await request(app).get('/api/routing/status').set(bearer(token))).body.data.destinationPositionStorable
    const res = await request(app).post('/api/events').set(bearer(token)).send(body({ destinationLatitude: 23.8, destinationLongitude: 90.4 }))
    if (!storable) {
      expect(res.status).toBe(409)
      expect(res.body.message).toMatch(/database update/)
      expect((await request(app).get('/api/events').set(bearer(token))).body.data.events).toHaveLength(0)
    } else {
      expect(res.status).toBe(201)
    }
  })
})
