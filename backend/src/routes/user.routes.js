import { Router } from 'express'
import * as controller from '../controllers/user.controller.js'
import * as notifications from '../controllers/notification.controller.js'
import { requireAuth } from '../middleware/auth.middleware.js'
import { validate } from '../middleware/validate.middleware.js'
import { requestEmailChangeSchema, updateEmailPreferencesSchema } from '../schemas/accountEmail.schema.js'
import { updatePreferencesSchema as updateNotificationPreferencesSchema } from '../schemas/notification.schema.js'
import { updatePreferencesSchema, updateProfileSchema } from '../schemas/user.schema.js'
import { updateWeatherAlertPrefsSchema } from '../schemas/weatherAlert.schema.js'
import { getWeatherAlertPreferences, updateWeatherAlertPreferences } from '../services/weatherAlerts/weatherAlertPrefs.service.js'
import { sendSuccess } from '../utils/apiResponse.js'
import { makeLimiter } from './auth.routes.js'

export function createUserRouter({ authRateLimit } = {}) {
  const router = Router()
  router.use(requireAuth)

  router.get('/me', controller.getMe)
  router.patch('/me', validate(updateProfileSchema), controller.updateMe)
  router.get('/me/preferences', controller.getMyPreferences)
  router.patch('/me/preferences', validate(updatePreferencesSchema), controller.updateMyPreferences)
  router.get('/me/email-preferences', controller.getMyEmailPreferences)
  router.patch('/me/email-preferences', validate(updateEmailPreferencesSchema), controller.updateMyEmailPreferences)
  router.get('/me/notification-preferences', notifications.getPreferences)
  router.patch('/me/notification-preferences', validate(updateNotificationPreferencesSchema), notifications.updatePreferences)
  router.get('/me/weather-alert-preferences', async (req, res) => sendSuccess(res, 200, 'Weather alert preferences retrieved', { preferences: await getWeatherAlertPreferences(req.userId) }))
  router.patch('/me/weather-alert-preferences', validate(updateWeatherAlertPrefsSchema), async (req, res) => sendSuccess(res, 200, 'Weather alert preferences updated', { preferences: await updateWeatherAlertPreferences(req.userId, req.body) }))
  router.post('/me/email-change', makeLimiter(5, authRateLimit), validate(requestEmailChangeSchema), controller.requestEmailChange)
  return router
}
