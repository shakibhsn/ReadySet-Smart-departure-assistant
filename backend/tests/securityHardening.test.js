// Security regression tests: transport/headers, CORS, token attacks, authentication on every route, rate-limit spoofing,
// mass assignment, injection strings and request size limits. Per-resource ownership (IDOR) is covered next to each feature
// (phase1/phase2/events/checklist/notifications/push/postgresIntegration tests).
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { createApp } from '../src/app.js'
import { prisma } from '../src/config/database.js'
import { env } from '../src/config/env.js'
import { api, bearer, registerAndLogin, uniqueEmail, validRegistration } from './helpers.js'

const eventBody = (extra = {}) => ({ title: 'Meeting', category: 'business', startAt: '2030-05-10T10:00', timezone: 'Asia/Dhaka', travelDurationMinutes: 30, preparationMinutes: 20, arrivalBufferMinutes: 10, ...extra })

describe('security headers', () => {
  it('sets the standard protective headers and does not advertise the framework', async () => {
    const res = await api().get('/api/health')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.headers['x-frame-options']).toBeDefined()
    expect(res.headers['strict-transport-security']).toMatch(/max-age=/)
    expect(res.headers['content-security-policy']).toBeDefined()
    expect(res.headers['x-powered-by']).toBeUndefined()
  })

  it('error answers never include a stack trace or internal detail', async () => {
    const res = await api().get('/api/does-not-exist')
    expect(res.status).toBe(404)
    expect(JSON.stringify(res.body)).not.toMatch(/node_modules|\.js:\d+|at \w+ \(/)
  })
})

describe('CORS', () => {
  it('allows the configured frontend origin for every method the API uses (including PUT)', async () => {
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await api().options('/api/users/me/weather-location').set('Origin', env.FRONTEND_URL).set('Access-Control-Request-Method', method)
      expect(res.headers['access-control-allow-origin'], method).toBe(env.FRONTEND_URL)
      expect(res.headers['access-control-allow-methods'], method).toContain(method)
    }
  })

  it('does not allow another origin and never allows credentials', async () => {
    const res = await api().options('/api/events').set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'GET')
    // A fixed allowed origin is always answered with that origin (never reflected, never "*"), so a page on any other origin is blocked by the browser.
    expect(res.headers['access-control-allow-origin']).toBe(env.FRONTEND_URL)
    expect(res.headers['access-control-allow-origin']).not.toBe('https://evil.example')
    expect(res.headers['access-control-allow-origin']).not.toBe('*')
    const ok = await api().get('/api/health').set('Origin', env.FRONTEND_URL)
    expect(ok.headers['access-control-allow-credentials']).toBeUndefined()
  })
})

describe('token attacks', () => {
  const claims = (userId) => ({ sub: userId, tv: 0 })

  it('rejects an unsigned (alg none) token, a token signed with another secret, a tampered payload, and an expired token', async () => {
    const { user } = await registerAndLogin()
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims(user.id))).toString('base64url')}.`
    const wrongSecret = jwt.sign(claims(user.id), 'x'.repeat(40), { algorithm: 'HS256', expiresIn: '1h' })
    const expired = jwt.sign(claims(user.id), env.JWT_SECRET, { algorithm: 'HS256', expiresIn: -10 })
    const valid = jwt.sign(claims(user.id), env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })
    const [h, , s] = valid.split('.')
    const tampered = `${h}.${Buffer.from(JSON.stringify({ sub: user.id, tv: 0, admin: true })).toString('base64url')}.${s}`
    for (const [name, token] of [['alg none', none], ['wrong secret', wrongSecret], ['expired', expired], ['tampered', tampered], ['garbage', 'abc.def.ghi']]) {
      expect((await api().get('/api/users/me').set(bearer(token))).status, name).toBe(401)
    }
    expect((await api().get('/api/users/me').set(bearer(valid))).status).toBe(200)
  })

  it('rejects an HS384 token signed with the right secret (algorithm is pinned)', async () => {
    const { user } = await registerAndLogin()
    const token = jwt.sign(claims(user.id), env.JWT_SECRET, { algorithm: 'HS384', expiresIn: '1h' })
    expect((await api().get('/api/users/me').set(bearer(token))).status).toBe(401)
  })

  it('a token stops working after logout, and for a user that no longer exists', async () => {
    const { token } = await registerAndLogin()
    expect((await api().post('/api/auth/logout').set(bearer(token))).status).toBe(200)
    expect((await api().get('/api/users/me').set(bearer(token))).status).toBe(401)
    const ghost = jwt.sign(claims('11111111-1111-4111-8111-111111111111'), env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })
    expect((await api().get('/api/users/me').set(bearer(ghost))).status).toBe(401)
  })

  it('only the Bearer scheme with exactly one token is accepted', async () => {
    const { token } = await registerAndLogin()
    for (const header of [token, `Basic ${token}`, `Bearer ${token} extra`, 'Bearer', '']) {
      expect((await request(createApp({ authRateLimit: { limit: 1000 } })).get('/api/users/me').set('Authorization', header)).status, header.slice(0, 12)).toBe(401)
    }
  })

  it('a user id inside the request body or URL can never replace the one in the token', async () => {
    const a = await registerAndLogin()
    const b = await registerAndLogin()
    const ev = await api().post('/api/events').set(bearer(a.token)).send(eventBody({ userId: b.user.id }))
    expect(ev.status).toBe(400) // strict schema: unknown field refused
    const ok = await api().post('/api/events').set(bearer(a.token)).send(eventBody())
    expect((await prisma.event.findUnique({ where: { id: ok.body.data.event.id } })).userId).toBe(a.user.id)
  })
})

describe('every private route requires a login', () => {
  const routes = [
    ['get', '/api/users/me'], ['patch', '/api/users/me'], ['get', '/api/users/me/preferences'], ['patch', '/api/users/me/preferences'],
    ['get', '/api/users/me/email-preferences'], ['get', '/api/users/me/notification-preferences'], ['get', '/api/users/me/weather-alert-preferences'],
    ['get', '/api/users/me/weather-location'], ['put', '/api/users/me/weather-location'], ['delete', '/api/users/me/weather-location'],
    ['get', '/api/users/me/email-reminder-timing'], ['patch', '/api/users/me/email-reminder-timing'],
    ['get', '/api/events'], ['post', '/api/events'], ['get', '/api/events/11111111-1111-4111-8111-111111111111'],
    ['get', '/api/places'], ['post', '/api/places'], ['get', '/api/packing-templates'], ['get', '/api/event-templates'],
    ['get', '/api/notifications'], ['get', '/api/departure/next'], ['get', '/api/analytics/summary'], ['get', '/api/week'],
    ['post', '/api/assistant/ask'], ['post', '/api/routing/estimate'], ['get', '/api/routing/status'],
    ['get', '/api/push/status'], ['post', '/api/push/subscribe'], ['post', '/api/push/test'],
    ['get', '/api/weather/forecast'], ['get', '/api/locations/search'], ['get', '/api/places/nearby'],
    ['get', '/api/prep-profile'], ['get', '/api/schedule/conflicts'],
  ]
  it.each(routes)('%s %s answers 401 without a token', async (method, path) => {
    const res = await api()[method](path).send({})
    expect([401, 404], `${method} ${path} -> ${res.status}`).toContain(res.status)
    if (res.status === 404) expect(res.body.message).toBe('Route not found') // a route that does not exist is fine; one that exists must not answer 200/400
  })
})

describe('rate limiting cannot be bypassed by spoofing headers', () => {
  it('rotating X-Forwarded-For / X-Real-IP does not give a client a fresh allowance', async () => {
    const app = createApp({ authRateLimit: { limit: 3 } })
    const statuses = []
    for (let i = 0; i < 6; i++) {
      statuses.push((await request(app).post('/api/auth/login').set('X-Forwarded-For', `203.0.113.${i}`).set('X-Real-IP', `198.51.100.${i}`).send({ email: uniqueEmail('rl'), password: 'Wrong-pass1!' })).status)
    }
    expect(statuses.slice(0, 3)).not.toContain(429)
    expect(statuses.slice(3)).toEqual([429, 429, 429])
  })
})

describe('mass assignment and injection strings', () => {
  it('registration ignores or rejects fields that are not part of the form (no way to set ids, verification or token version)', async () => {
    const body = { ...validRegistration(), id: '22222222-2222-4222-8222-222222222222', emailVerifiedAt: '2020-01-01T00:00:00Z', tokenVersion: 99, role: 'admin' }
    const res = await api().post('/api/auth/register').send(body)
    if (res.status === 201) {
      const row = await prisma.user.findUnique({ where: { email: body.email.toLowerCase() } })
      expect(row.id).not.toBe(body.id)
      expect(row.tokenVersion).toBe(0)
      expect(row.emailVerifiedAt).toBeNull()
    } else {
      expect(res.status).toBe(400)
    }
  })

  it('SQL and script payloads are stored and returned as plain text, never executed', async () => {
    const { token } = await registerAndLogin()
    const evil = `x'); DROP TABLE events;-- <script>alert(1)</script>`
    const res = await api().post('/api/events').set(bearer(token)).send(eventBody({ title: evil, destination: evil, notes: evil }))
    expect(res.status).toBe(201)
    expect(res.body.data.event.title).toBe(evil)
    expect(await prisma.event.count()).toBeGreaterThan(0) // the table still exists
    const list = await api().get(`/api/events?search=${encodeURIComponent(evil)}`).set(bearer(token))
    expect([200, 400]).toContain(list.status)
  })

  it('a SQL-injection login attempt is just a wrong password', async () => {
    const res = await api().post('/api/auth/login').send({ email: "admin@readyset.test' OR '1'='1", password: "' OR '1'='1" })
    expect([400, 401]).toContain(res.status)
  })

  it('login does not reveal whether an email exists (same answer for unknown email and wrong password)', async () => {
    const { body } = await registerAndLogin()
    const wrong = await api().post('/api/auth/login').send({ email: body.email, password: 'Wrong-pass1!' })
    const unknown = await api().post('/api/auth/login').send({ email: uniqueEmail('nobody'), password: 'Wrong-pass1!' })
    expect(wrong.status).toBe(unknown.status)
    expect(wrong.body.message).toBe(unknown.body.message)
  })

  it('responses never contain a password hash or another user’s data', async () => {
    const a = await registerAndLogin()
    const b = await registerAndLogin()
    const me = await api().get('/api/users/me').set(bearer(a.token))
    const text = JSON.stringify(me.body)
    expect(text).not.toMatch(/passwordHash|password_hash|\$2[aby]\$/)
    expect(text).not.toContain(b.user.id)
    expect(text).not.toContain(b.body.email)
  })
})

describe('request size and shape', () => {
  it('refuses an oversized body (413) and malformed JSON (400) without leaking details', async () => {
    const { token } = await registerAndLogin()
    const big = await api().post('/api/events').set(bearer(token)).send({ title: 'x'.repeat(20000) })
    expect(big.status).toBe(413)
    const bad = await api().post('/api/events').set(bearer(token)).set('Content-Type', 'application/json').send('{"title": ')
    expect(bad.status).toBe(400)
    expect(JSON.stringify(bad.body)).not.toMatch(/SyntaxError|at JSON/)
  })

  it('a non-UUID id in the URL is a clean 4xx, not a server error', async () => {
    const { token } = await registerAndLogin()
    for (const path of ['/api/events/not-a-uuid', '/api/places/%27%3B--', '/api/notifications/123/read']) {
      const res = await api().get(path).set(bearer(token))
      expect(res.status, path).toBeLessThan(500)
    }
  })
})

describe('global API backstop limiter', () => {
  it('limits any API route per IP when enabled, and never limits the health check', async () => {
    const app = createApp({ authRateLimit: { limit: 1000 }, apiRateLimit: { limit: 3 } })
    const statuses = []
    for (let i = 0; i < 5; i++) statuses.push((await request(app).get('/api/events')).status)
    expect(statuses.slice(0, 3)).toEqual([401, 401, 401])
    expect(statuses.slice(3)).toEqual([429, 429])
    for (let i = 0; i < 6; i++) expect((await request(app).get('/api/health')).status).toBe(200)
  })
})

describe('health and readiness', () => {
  it('liveness is always 200; readiness is 200 while the database answers and reveals nothing else', async () => {
    expect((await api().get('/api/health')).status).toBe(200)
    const ready = await api().get('/api/health/ready')
    expect(ready.status).toBe(200)
    expect(ready.body).toEqual({ success: true, message: 'ready', data: {} })
  })
})
