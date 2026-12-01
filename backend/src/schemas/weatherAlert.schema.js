import { z } from 'zod'
import { LEAD_MINUTE_CHOICES, RAIN_THRESHOLD_CHOICES } from '../services/weatherAlerts/weatherAlertRules.js'

export const updateWeatherAlertPrefsSchema = z
  .strictObject({
    enabled: z.boolean({ error: 'enabled must be true or false' }),
    rainThresholdPercent: z.number({ error: 'rainThresholdPercent must be a number' }).refine((v) => RAIN_THRESHOLD_CHOICES.includes(v), `rainThresholdPercent must be one of ${RAIN_THRESHOLD_CHOICES.join(', ')}`),
    leadMinutes: z.number({ error: 'leadMinutes must be a number' }).refine((v) => LEAD_MINUTE_CHOICES.includes(v), `leadMinutes must be one of ${LEAD_MINUTE_CHOICES.join(', ')}`),
  })
  .partial()
  .refine((d) => Object.keys(d).length > 0, { message: 'Provide at least one setting to update' })
