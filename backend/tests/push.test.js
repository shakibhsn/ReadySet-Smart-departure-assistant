import crypto from 'node:crypto'
import request from 'supertest'
import * as webpush from 'web-push'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app.js'
import { prisma } from '../src/config/database.js'
import { deliverPush, idlePush, insertNotifications } from '../src/services/notification/insert.js'
import { buildPushPayload, isAllowedEndpoint, pushConfigFrom, pushStatus, sendPush } from '../src/services/push/push.service.js'
import { MAX_DEVICES_PER_USER, pushStoreSupported } from '../src/services/push/pushSubscriptions.service.js'
import { bearer, registerAndLogin } from './helpers.js'

// ---------- a real VAPID key pair and a real browser-style subscription (P-256 key + 16-byte auth secret) ----------
const vapid = webpush.generateVAPIDKeys()
const config = pushConfigFrom({ VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'mailto:ops@readyset.test' })
const b64 = (buf) => Buffer.from(buf).toString('base64url')
function browserSubscription(endpoint = 'https://fcm.googleapis.com/fcm/send/abc123') {
  const ecdh = crypto.createECDH('prime256v1')
  ecdh.generateKeys()
  return { endpoint, keys: { p256dh: b64(ecdh.getPublicKey()), auth: b64(crypto.randomBytes(16)) } }
}
const stored = (sub, id = 's1') => ({ id, endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth })

/** A sender that runs the REAL web-push library (encryption, VAPID signing) but, instead of the network, records the request and answers with a chosen status. */
function recordingSender(answer = () => ({ ok: true })) {
  const requests = []
  return {
    requests,
    async sendNotification(subscription, payload, options) {
      const details = webpush.generateRequestDetails(subscription, payload, options)
      requests.push(details)
      const a = answer(details, requests.length)
      if (!a.ok) throw Object.assign(new Error('push service said no'), { statusCode: a.statusCode })
      return { statusCode: 201 }
    },
  }
}

describe('push configuration (pure)', () => {
  it('is off unless all three settings exist, and never exposes the private key', () => {
    expect(pushConfigFrom({}).configured).toBe(false)
    expect(pushConfigFrom({ VAPID_PUBLIC_KEY: 'a' }).configured).toBe(false)
    expect(pushStatus(config)).toEqual({ configured: true, publicKey: vapid.publicKey })
    expect(JSON.stringify(pushStatus(config))).not.toContain(vapid.privateKey)
    expect(pushStatus(pushConfigFrom({}))).toEqual({ configured: false, publicKey: null })
  })
})

describe('subscription endpoints are restricted to real push services (no server-side request forgery)', () => {
  it.each([
    ['https://fcm.googleapis.com/fcm/send/abc', true],
    ['https://updates.push.services.mozilla.com/wpush/v2/abc', true],
    ['https://web.push.apple.com/abc', true],
    ['https://wns2-par02p.notify.windows.com/w/?token=abc', true],
    ['http://fcm.googleapis.com/fcm/send/abc', false],
    ['https://evil.example.com/fcm.googleapis.com', false],
    ['https://fcm.googleapis.com.evil.example.com/x', false],
    ['https://user:pw@fcm.googleapis.com/x', false],
    ['http://127.0.0.1:5432/', false],
    ['http://169.254.169.254/latest/meta-data/', false],
    ['https://localhost/x', false],
    ['file:///etc/passwd', false],
    ['not a url', false],
    [`https://fcm.googleapis.com/${'a'.repeat(1100)}`, false],
    [undefined, false],
  ])('%s -> %s', (endpoint, allowed) => {
    expect(isAllowedEndpoint(endpoint)).toBe(allowed)
  })
  it('extra hosts can be allowed explicitly (tests only)', () => {
    expect(isAllowedEndpoint('http://127.0.0.1:9999/push', { extraHosts: ['127.0.0.1:9999'] })).toBe(true)
  })
})

describe('payload', () => {
  it('carries only the notification text and where to go, never ids of other things', () => {
    const p = buildPushPayload({ title: 'Time to leave', body: 'Leave now.', eventId: 'e-1', dedupeKey: 'n:e-1:x:departure_now', category: 'departure', userId: 'u-1', notes: 'secret' })
    expect(p).toEqual({ title: 'Time to leave', body: 'Leave now.', url: '/events/e-1', tag: 'n:e-1:x:departure_now', category: 'departure' })
    expect(buildPushPayload({ title: 't', body: 'b', eventId: null }).url).toBe('/notifications')
  })
  it('limits long text', () => {
    const p = buildPushPayload({ title: 'x'.repeat(500), body: 'y'.repeat(900) })
    expect(p.title.length).toBe(100)
    expect(p.body.length).toBe(300)
  })
})

describe('sendPush (the real web-push library: encryption and VAPID signing)', () => {
  it('sends an encrypted, VAPID-signed request to the subscription endpoint', async () => {
    const sub = browserSubscription()
    const sender = recordingSender()
    const out = await sendPush(stored(sub), { title: 'Time to leave', body: 'Leave now.' }, config, { sender })
    expect(out).toEqual({ status: 'sent' })
    const req = sender.requests[0]
    expect(req.endpoint).toBe(sub.endpoint)
    expect(req.headers['Content-Encoding']).toBe('aes128gcm')
    expect(req.headers.TTL).toBe(3600)
    expect(req.headers.Urgency).toBe('high')
    // the plaintext is not in the body: it is encrypted for this device only
    expect(Buffer.from(req.body).toString('latin1')).not.toContain('Time to leave')
    // the Authorization header is a JWT signed by OUR key, addressed to the push service's origin, with our subject
    const [, jwt] = /vapid t=([^,]+),/.exec(req.headers.Authorization)
    const [header, claims, signature] = jwt.split('.')
    const decoded = JSON.parse(Buffer.from(claims, 'base64url').toString())
    expect(decoded).toMatchObject({ aud: 'https://fcm.googleapis.com', sub: 'mailto:ops@readyset.test' })
    expect(decoded.exp * 1000).toBeGreaterThan(Date.now())
    const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64(Buffer.from(vapid.publicKey, 'base64url').subarray(1, 33)), y: b64(Buffer.from(vapid.publicKey, 'base64url').subarray(33, 65)) }, format: 'jwk' })
    expect(crypto.verify('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))).toBe(true)
    // the private key never appears in anything sent
    expect(JSON.stringify(req.headers)).not.toContain(vapid.privateKey)
    expect(Buffer.from(req.body).toString('latin1')).not.toContain(vapid.privateKey)
  })

  it.each([
    [{ ok: false, statusCode: 410 }, { status: 'gone', httpStatus: 410 }],
    [{ ok: false, statusCode: 404 }, { status: 'gone', httpStatus: 404 }],
    [{ ok: false, statusCode: 500 }, { status: 'failed', httpStatus: 500, reason: 'rejected' }],
    [{ ok: false, statusCode: 429 }, { status: 'failed', httpStatus: 429, reason: 'rejected' }],
    [{ ok: false }, { status: 'failed', httpStatus: undefined, reason: 'network' }],
  ])('classifies the push service answer %j', async (answer, expected) => {
    const out = await sendPush(stored(browserSubscription()), { title: 't', body: 'b' }, config, { sender: recordingSender(() => answer) })
    expect(out).toEqual(expected)
    expect(JSON.stringify(out)).not.toMatch(/fcm\.googleapis|p256dh|auth/)
  })

  it('does nothing without a configuration', async () => {
    const sender = recordingSender()
    expect(await sendPush(stored(browserSubscription()), {}, pushConfigFrom({}), { sender })).toEqual({ status: 'failed', reason: 'not_configured' })
    expect(sender.requests).toHaveLength(0)
  })
})

// ---------- delivery with an in-memory store ----------
function memoryStore(initial = []) {
  const rows = new Map(initial.map((r) => [r.id, { ...r }]))
  const recorded = []
  return {
    rows, recorded,
    supported: () => true,
    count: async (userId) => [...rows.values()].filter((r) => r.userId === userId).length,
    list: async (userId) => [...rows.values()].filter((r) => r.userId === userId),
    save: async (userId, { endpoint, keys }) => {
      const mine = [...rows.values()].filter((r) => r.userId === userId)
      if (!mine.some((m) => m.endpoint === endpoint) && mine.length >= MAX_DEVICES_PER_USER) rows.delete(mine[0].id)
      for (const r of rows.values()) if (r.endpoint === endpoint) rows.delete(r.id)
      rows.set(`s-${endpoint}`, { id: `s-${endpoint}`, userId, endpoint, p256dh: keys.p256dh, auth: keys.auth })
      return { subscribed: true }
    },
    remove: async (userId, endpoint) => {
      for (const r of [...rows.values()]) if (r.userId === userId && r.endpoint === endpoint) rows.delete(r.id)
      return { subscribed: [...rows.values()].some((r) => r.userId === userId) }
    },
    record: async (sub, outcome) => {
      recorded.push([sub.id, outcome.status])
      if (outcome.status === 'gone') rows.delete(sub.id)
    },
  }
}
const notif = (userId, over = {}) => ({ userId, eventId: null, type: 'DEPARTURE_NOW', category: 'departure', title: 'Time to leave', body: 'Leave now.', occurrenceStart: null, dedupeKey: `t:${userId}:${Math.random()}`, ...over })

describe('push delivery', () => {
  it('sends each new notification to every device of its owner and to nobody else', async () => {
    const sender = recordingSender()
    const a = browserSubscription('https://fcm.googleapis.com/fcm/send/a1')
    const a2 = browserSubscription('https://updates.push.services.mozilla.com/wpush/v2/a2')
    const b = browserSubscription('https://fcm.googleapis.com/fcm/send/b1')
    const store = memoryStore([{ ...stored(a, 'sa'), userId: 'ua' }, { ...stored(a2, 'sa2'), userId: 'ua' }, { ...stored(b, 'sb'), userId: 'ub' }])
    const out = await deliverPush([notif('ua')], { config, sender, store })
    expect(out).toEqual({ sent: 2, gone: 0, failed: 0 })
    expect(sender.requests.map((r) => r.endpoint).sort()).toEqual([a.endpoint, a2.endpoint].sort())
  })

  it('removes a device the push service reports as gone, keeps the others, and counts failures without removing', async () => {
    const good = browserSubscription('https://fcm.googleapis.com/fcm/send/good')
    const dead = browserSubscription('https://fcm.googleapis.com/fcm/send/dead')
    const flaky = browserSubscription('https://fcm.googleapis.com/fcm/send/flaky')
    const store = memoryStore([{ ...stored(good, 'g'), userId: 'u' }, { ...stored(dead, 'd'), userId: 'u' }, { ...stored(flaky, 'f'), userId: 'u' }])
    const sender = recordingSender((req) => (req.endpoint.endsWith('dead') ? { ok: false, statusCode: 410 } : req.endpoint.endsWith('flaky') ? { ok: false, statusCode: 503 } : { ok: true }))
    expect(await deliverPush([notif('u')], { config, sender, store })).toEqual({ sent: 1, gone: 1, failed: 1 })
    expect([...store.rows.keys()].sort()).toEqual(['f', 'g'])
  })

  it('does nothing when push is not configured or the user has no devices', async () => {
    const sender = recordingSender()
    expect(await deliverPush([notif('u')], { config: pushConfigFrom({}), sender, store: memoryStore() })).toEqual({ sent: 0, gone: 0, failed: 0 })
    expect(await deliverPush([notif('u')], { config, sender, store: memoryStore() })).toEqual({ sent: 0, gone: 0, failed: 0 })
    expect(sender.requests).toHaveLength(0)
  })
})

describe('notification insert + push (real database)', () => {
  it('pushes a new notification once; the same reminder inserted again is neither duplicated nor pushed again', async () => {
    const { user } = await registerAndLogin()
    const store = memoryStore([{ ...stored(browserSubscription(), 's'), userId: user.id }])
    const sender = recordingSender()
    const row = notif(user.id, { dedupeKey: `ins:${Date.now()}` })
    expect(await insertNotifications([row], { config, sender, store })).toBe(1)
    await idlePush()
    expect(sender.requests).toHaveLength(1)
    expect(await insertNotifications([row], { config, sender, store })).toBe(0)
    await idlePush()
    expect(sender.requests).toHaveLength(1)
    expect(await prisma.notification.count({ where: { userId: user.id } })).toBe(1)
  })

  it('a failing push service never prevents the in-app notification', async () => {
    const { user } = await registerAndLogin()
    const store = memoryStore([{ ...stored(browserSubscription(), 's'), userId: user.id }])
    const sender = recordingSender(() => ({ ok: false, statusCode: 500 }))
    expect(await insertNotifications([notif(user.id, { dedupeKey: `ins2:${Date.now()}` })], { config, sender, store })).toBe(1)
    await idlePush()
    expect(await prisma.notification.count({ where: { userId: user.id } })).toBe(1)
  })
})

// ---------- the API ----------
const make = (pushOptions) => {
  const app = createApp({ authRateLimit: { limit: 1000 }, pushRateLimit: { limit: 1000 }, pushOptions })
  return { api: () => request(app) }
}
const good = () => browserSubscription('https://fcm.googleapis.com/fcm/send/xyz')

describe('push API', () => {
  it('requires a login on every route', async () => {
    const { api } = make({ config, store: memoryStore() })
    for (const [method, path] of [['get', '/status'], ['post', '/subscribe'], ['delete', '/subscribe'], ['post', '/test']]) expect((await api()[method](`/api/push${path}`).send({})).status, path).toBe(401)
  })

  it('status reports the public key only, and whether this user has a device', async () => {
    const store = memoryStore()
    const { api } = make({ config, store })
    const { token } = await registerAndLogin()
    const res = await api().get('/api/push/status').set(bearer(token))
    expect(res.body.data).toEqual({ configured: true, publicKey: vapid.publicKey, supported: true, subscribed: false })
    expect(JSON.stringify(res.body)).not.toContain(vapid.privateKey)
  })

  it('subscribes and unsubscribes (turning push off), per user', async () => {
    const store = memoryStore()
    const { api } = make({ config, store })
    const a = await registerAndLogin()
    const b = await registerAndLogin()
    const sub = good()
    expect((await api().post('/api/push/subscribe').set(bearer(a.token)).send(sub)).status).toBe(200)
    expect((await api().get('/api/push/status').set(bearer(a.token))).body.data.subscribed).toBe(true)
    expect((await api().get('/api/push/status').set(bearer(b.token))).body.data.subscribed).toBe(false)
    // another user cannot remove my device
    await api().delete('/api/push/subscribe').set(bearer(b.token)).send({ endpoint: sub.endpoint })
    expect((await api().get('/api/push/status').set(bearer(a.token))).body.data.subscribed).toBe(true)
    const off = await api().delete('/api/push/subscribe').set(bearer(a.token)).send({ endpoint: sub.endpoint })
    expect(off.body.data.subscribed).toBe(false)
  })

  it.each([
    ['an endpoint that is not a push service', { endpoint: 'http://169.254.169.254/latest', keys: good().keys }],
    ['a missing key', { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: good().keys.p256dh } }],
    ['keys that are not base64url', { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: '!!!!!!!!!!', auth: 'abcdefghij' } }],
    ['an unknown field', { ...good(), userId: 'someone-else' }],
    ['no body', {}],
  ])('rejects %s with 400', async (_n, body) => {
    const { api } = make({ config, store: memoryStore() })
    const { token } = await registerAndLogin()
    expect((await api().post('/api/push/subscribe').set(bearer(token)).send(body)).status).toBe(400)
  })

  it('says so (503) when the server has no VAPID keys', async () => {
    const { api } = make({ config: pushConfigFrom({}), store: memoryStore() })
    const { token } = await registerAndLogin()
    expect((await api().post('/api/push/subscribe').set(bearer(token)).send(good())).status).toBe(503)
    expect((await api().get('/api/push/status').set(bearer(token))).body.data).toMatchObject({ configured: false, publicKey: null })
  })

  it('says so (409) while the database table does not exist yet, and stores nothing anywhere else', async () => {
    const { api } = make({ config }) // the real PostgreSQL store
    const { token } = await registerAndLogin()
    const status = (await api().get('/api/push/status').set(bearer(token))).body.data
    expect(status.supported).toBe(pushStoreSupported())
    if (!pushStoreSupported()) {
      const res = await api().post('/api/push/subscribe').set(bearer(token)).send(good())
      expect(res.status).toBe(409)
      expect(res.body.message).toMatch(/database update/)
      expect((await api().post('/api/push/test').set(bearer(token))).status).toBe(409)
    }
  })

  it('"send a test" reaches only the caller\'s own devices', async () => {
    const sender = recordingSender()
    const store = memoryStore()
    const { api } = make({ config, store, sender })
    const a = await registerAndLogin()
    const b = await registerAndLogin()
    const subA = browserSubscription('https://fcm.googleapis.com/fcm/send/aaa')
    const subB = browserSubscription('https://fcm.googleapis.com/fcm/send/bbb')
    await api().post('/api/push/subscribe').set(bearer(a.token)).send(subA)
    await api().post('/api/push/subscribe').set(bearer(b.token)).send(subB)
    const res = await api().post('/api/push/test').set(bearer(a.token))
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ devices: 1, sent: 1 })
    expect(sender.requests.map((r) => r.endpoint)).toEqual([subA.endpoint])
  })

  it('limits a user to a handful of devices (the oldest is dropped)', async () => {
    const store = memoryStore()
    const { api } = make({ config, store })
    const { token, user } = await registerAndLogin()
    for (let i = 0; i < MAX_DEVICES_PER_USER + 2; i++) await api().post('/api/push/subscribe').set(bearer(token)).send(browserSubscription(`https://fcm.googleapis.com/fcm/send/dev${i}`))
    expect(await store.count(user.id)).toBe(MAX_DEVICES_PER_USER)
  })

  it('the test route is rate limited', async () => {
    const app = createApp({ authRateLimit: { limit: 1000 }, pushRateLimit: { limit: 2 }, pushOptions: { config, store: memoryStore(), sender: recordingSender() } })
    const { token } = await registerAndLogin()
    const send = () => request(app).post('/api/push/test').set(bearer(token))
    await send()
    await send()
    expect((await send()).status).toBe(429)
  })

  it('nothing here ever logs or returns a subscription endpoint or key', async () => {
    const spy = vi.spyOn(console, 'log')
    const { api } = make({ config, store: memoryStore(), sender: recordingSender() })
    const { token } = await registerAndLogin()
    const sub = good()
    const res = await api().post('/api/push/subscribe').set(bearer(token)).send(sub)
    await api().post('/api/push/test').set(bearer(token))
    const everything = JSON.stringify([res.body, spy.mock.calls])
    expect(everything).not.toContain(sub.keys.auth)
    expect(everything).not.toContain(sub.keys.p256dh)
    expect(everything).not.toContain(vapid.privateKey)
    spy.mockRestore()
  })
})
