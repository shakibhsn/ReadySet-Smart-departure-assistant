import { prisma, supportsField } from '../config/database.js'
import { AppError } from '../utils/apiResponse.js'
import { EMAIL_LEAD_CHOICES } from './reminder.service.js'

// When the reminder emails are sent: at each milestone (0, the default) or N minutes before it. A separate endpoint, so
// the existing email-preferences contract is unchanged. The column comes with a migration that is prepared but not
// applied (docs/proposed/phase_3_6): until then this says so (409) instead of pretending to save.

export const emailTimingSupported = () => supportsField('UserPreference', 'emailReminderLeadMinutes')

export async function getEmailTiming(userId) {
  const base = { choices: EMAIL_LEAD_CHOICES, supported: emailTimingSupported() }
  if (!base.supported) return { leadMinutes: 0, ...base, note: 'Choosing when reminder emails are sent needs a database update that has not been applied yet. Emails are sent at each milestone.' }
  const row = await prisma.userPreference.findUnique({ where: { userId }, select: { emailReminderLeadMinutes: true } })
  return { leadMinutes: row?.emailReminderLeadMinutes ?? 0, ...base }
}

export async function updateEmailTiming(userId, leadMinutes) {
  if (!emailTimingSupported()) throw new AppError(409, 'Choosing when reminder emails are sent needs a database update that has not been applied yet.')
  await prisma.userPreference.update({ where: { userId }, data: { emailReminderLeadMinutes: leadMinutes } })
  return getEmailTiming(userId)
}
