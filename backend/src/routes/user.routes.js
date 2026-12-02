import { Router } from 'express'
import * as controller from '../controllers/user.controller.js'
import * as notifications from '../controllers/notification.controller.js'
import { requireAuth } from '../middleware/auth.middleware.js'
import { validate } from '../middleware/validate.middleware.js'
import { requestEmailChangeSchema, updateEmailPreferencesSchema } from '../schemas/accountEmail.schema.js'
import { updatePreferencesSchema as updateNotificationPreferencesSchema } from '../schemas/notification.schema.js'
import { updatePreferencesSchema, updateProfileSchema } from '../schemas/user.schema.js'
import { z } from 'zod'
import { getEmailTiming, updateEmailTiming } from '../services/emailTiming.service.js'
import { EMAIL_LEAD_CHOICES } from '../services/reminder.service.js'
import { updateWeatherAlertPrefsSchema } from '../schemas/weatherAlert.schema.js'
import { getWeatherAlertPreferences, updateWeatherAlertPreferences } from '../services/weatherAlerts/weatherAlertPrefs.service.js'
import { weatherLocationSchema } from '../schemas/weatherLocation.schema.js'
import { clearWeatherLocation, getWeatherLocation, setWeatherLocation } from '../services/weatherLocation.service.js'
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
  router.get('/me/email-reminder-timing', async (req, res) => sendSuccess(res, 200, 'Email reminder timing retrieved', { timing: await getEmailTiming(req.userId) }))
  router.patch('/me/email-reminder-timing', validate(z.strictObject({ leadMinutes: z.number({ error: 'leadMinutes must be a number' }).refine((v) => EMAIL_LEAD_CHOICES.includes(v), `leadMinutes must be one of ${EMAIL_LEAD_CHOICES.join(', ')}`) })), async (req, res) => sendSuccess(res, 200, 'Email reminder timing updated', { timing: await updateEmailTiming(req.userId, req.body.leadMinutes) }))
  router.get('/me/weather-alert-preferences', async (req, res) => sendSuccess(res, 200, 'Weather alert preferences retrieved', { preferences: await getWeatherAlertPreferences(req.userId) }))
  router.patch('/me/weather-alert-preferences', validate(updateWeatherAlertPrefsSchema), async (req, res) => sendSuccess(res, 200, 'Weather alert preferences updated', { preferences: await updateWeatherAlertPreferences(req.userId, req.body) }))
  router.get('/me/weather-location', async (req, res) => sendSuccess(res, 200, 'Weather location retrieved', await getWeatherLocation(req.userId)))
  router.put('/me/weather-location', validate(weatherLocationSchema), async (req, res) => sendSuccess(res, 200, 'Weather location saved', await setWeatherLocation(req.userId, req.body)))
  router.delete('/me/weather-location', async (req, res) => sendSuccess(res, 200, 'Weather location cleared', await clearWeatherLocation(req.userId)))
  router.post('/me/email-change', makeLimiter(5, authRateLimit), validate(requestEmailChangeSchema), controller.requestEmailChange)
  return router
}
