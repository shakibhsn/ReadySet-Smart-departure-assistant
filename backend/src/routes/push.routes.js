import { Router } from 'express'
import { env } from '../config/env.js'
import { requireAuth } from '../middleware/auth.middleware.js'
import { validate } from '../middleware/validate.middleware.js'
import { subscribeSchema, unsubscribeSchema } from '../schemas/push.schema.js'
import { deliverPush } from '../services/notification/insert.js'
import { isAllowedEndpoint, pushConfigFrom, pushStatus } from '../services/push/push.service.js'
import { databaseStore } from '../services/push/pushSubscriptions.service.js'
import { AppError, sendSuccess } from '../utils/apiResponse.js'
import { makeLimiter } from './auth.routes.js'

// Web Push subscription management. Everything needs a login; the user id always comes from the token.
// `pushOptions` lets tests supply the VAPID config, an in-memory store, extra allowed hosts and a fake sender.
export function createPushRouter({ pushOptions = {}, pushRateLimit } = {}) {
  const config = () => pushOptions.config ?? pushConfigFrom(env)
  const store = pushOptions.store ?? databaseStore
  const router = Router()
  router.use(requireAuth)

  router.get('/status', async (req, res) => {
    const supported = store.supported()
    sendSuccess(res, 200, 'Push status', { ...pushStatus(config()), supported, subscribed: supported ? (await store.count(req.userId)) > 0 : false })
  })

  router.post('/subscribe', makeLimiter(20, { windowMs: 10 * 60 * 1000, ...pushRateLimit }), validate(subscribeSchema), async (req, res) => {
    if (!config().configured) throw new AppError(503, 'Push notifications are not set up on this server.')
    if (!isAllowedEndpoint(req.body.endpoint, { extraHosts: pushOptions.allowedHosts })) throw new AppError(400, 'Validation failed', [{ field: 'endpoint', message: 'This is not a supported push service address' }])
    sendSuccess(res, 200, 'Push notifications turned on', await store.save(req.userId, { ...req.body, userAgent: req.get('user-agent') }))
  })

  router.delete('/subscribe', makeLimiter(20, { windowMs: 10 * 60 * 1000, ...pushRateLimit }), validate(unsubscribeSchema), async (req, res) => {
    sendSuccess(res, 200, 'Push notifications turned off', await store.remove(req.userId, req.body.endpoint))
  })

  // "Send me a test": goes only to the caller's own subscriptions.
  router.post('/test', makeLimiter(5, { windowMs: 10 * 60 * 1000, ...pushRateLimit }), async (req, res) => {
    if (!config().configured) throw new AppError(503, 'Push notifications are not set up on this server.')
    if (!store.supported()) throw new AppError(409, 'Push notifications cannot be turned on yet: they need a database update that has not been applied.')
    const result = await deliverPush([{ userId: req.userId, eventId: null, category: 'system', title: 'ReadySet test notification', body: 'Push notifications are working on this device.', dedupeKey: `test:${req.userId}:${Date.now()}` }], { config: config(), sender: pushOptions.sender, store })
    sendSuccess(res, 200, 'Test sent', { devices: result.sent + result.gone + result.failed, ...result })
  })

  return router
}
