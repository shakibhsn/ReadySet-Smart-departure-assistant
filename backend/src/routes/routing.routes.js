import { Router } from 'express'
import { env } from '../config/env.js'
import { requireAuth } from '../middleware/auth.middleware.js'
import { validate } from '../middleware/validate.middleware.js'
import { estimateSchema } from '../schemas/routing.schema.js'
import { destinationPositionStorable } from '../services/event.service.js'
import { estimateTravel, routingConfigFrom, routingStatus } from '../services/routing/routing.service.js'
import { sendSuccess } from '../utils/apiResponse.js'
import { makeLimiter } from './auth.routes.js'

// Travel-time estimates. Login required (this protects the provider's quota), rate limited, coordinates only.
export function createRoutingRouter({ routingConfig, routingOptions = {}, routingRateLimit } = {}) {
  const { fetchFn, now = () => new Date() } = routingOptions
  const router = Router()
  const config = () => routingConfig ?? routingConfigFrom(env)
  router.use(requireAuth)
  router.get('/status', (_req, res) => sendSuccess(res, 200, 'Routing status', routingStatus(config(), { destinationPositionStorable: destinationPositionStorable() })))
  router.post('/estimate', makeLimiter(30, { windowMs: 10 * 60 * 1000, ...routingRateLimit }), validate(estimateSchema), async (req, res) => {
    sendSuccess(res, 200, 'Travel estimate', await estimateTravel(req.body, config(), now(), fetchFn))
  })
  return router
}
