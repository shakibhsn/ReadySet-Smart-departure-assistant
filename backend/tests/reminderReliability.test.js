import { describe, expect, it } from 'vitest'
import { prisma } from '../src/config/database.js'
import { MAX_TOTAL_ATTEMPTS, RETRY_COOLDOWN_MS, STUCK_AFTER_MS, sendEmail } from '../src/services/email/emailService.js'
import { progressKey, suppressedByProgress } from '../src/services/notification/progress.js'
import { runNotificationSweep } from '../src/services/notification/notificationSweep.service.js'
import { dueReminders, runReminderSweep } from '../src/services/reminder.service.js'
import { flushEmails, mailbox, registerAndLogin } from './helpers.js'

const MIN = 60_000
const template = { subject: 'Reminder', html: '<p>x</p>', text: 'x' }

describe('progress suppression (pure)', () => {
  it('nothing is suppressed without a log, or when only the tracker was cancelled', () => {
    expect(suppressedByProgress('prep_now', null)).toBe(false)
    expect(suppressedByProgress('prep_now', { cancelledAt: new Date() })).toBe(false)
  })
  it('once the user has left, every reminder about that occurrence is skipped', () => {
    for (const k of ['upcoming', 'prep', 'prep_soon', 'prep_now', 'departure', 'departure_soon', 'departure_now', 'checklist']) expect(suppressedByProgress(k, { leftAt: new Date() })).toBe(true)
  })
  it('after "start preparing" or "I\'m ready" only the preparation reminders are skipped', () => {
    for (const log of [{ prepStartedAt: new Date() }, { readyAt: new Date() }]) {
      expect(suppressedByProgress('prep_now', log)).toBe(true)
      expect(suppressedByProgress('prep', log)).toBe(true)
      expect(suppressedByProgress('departure_soon', log)).toBe(false)
      expect(suppressedByProgress('upcoming', log)).toBe(false)
    }
  })
  it('keys logs by event and the occurrence\'s original start', () => {
    expect(progressKey('e1', new Date('2030-05-10T04:00:00Z'))).toBe('e1|2030-05-10T04:00:00.000Z')
  })
})

describe('configurable email timing (pure)', () => {
  const event = { timezone: 'Asia/Dhaka', travelDurationMinutes: 35, preparationMinutes: 30, arrivalBufferMinutes: 10 }
  const start = new Date('2030-05-10T04:00:00Z') // prep 02:45Z, depart 03:15Z, upcoming 03:00Z
  const only = (k, extra = {}) => ({ emailUpcomingReminders: false, emailPrepReminders: false, emailDepartureReminders: false, [k]: true, ...extra })
  const t = (hhmm) => new Date(`2030-05-10T${hhmm}:00Z`)

  it('by default (0 or unset) reminders are sent at the milestone', () => {
    expect(dueReminders(event, start, only('emailDepartureReminders'), t('03:14'))).toEqual([])
    expect(dueReminders(event, start, only('emailDepartureReminders'), t('03:15'))).toEqual(['departure'])
    expect(dueReminders(event, start, only('emailDepartureReminders', { emailReminderLeadMinutes: 0 }), t('03:14'))).toEqual([])
  })
  it('a chosen lead sends that many minutes earlier, for every reminder type', () => {
    const lead = { emailReminderLeadMinutes: 15 }
    expect(dueReminders(event, start, only('emailDepartureReminders', lead), t('03:00'))).toEqual(['departure'])
    expect(dueReminders(event, start, only('emailDepartureReminders', lead), t('02:59'))).toEqual([])
    expect(dueReminders(event, start, only('emailPrepReminders', lead), t('02:30'))).toEqual(['prep'])
    expect(dueReminders(event, start, only('emailUpcomingReminders', lead), t('02:45'))).toEqual(['upcoming'])
  })
  it('an unsupported lead value falls back to the milestone', () => {
    expect(dueReminders(event, start, only('emailDepartureReminders', { emailReminderLeadMinutes: 7 }), t('03:14'))).toEqual([])
  })
})

describe('email delivery: failed and stuck reminders are retried, sent ones never repeat', () => {
  const key = () => `reminder:test:${Date.now()}:${Math.random()}:prep`
  const send = (dedupeKey) => sendEmail({ type: 'EVENT_REMINDER_PREP', to: 'someone@readyset.test', template, dedupeKey })
  const age = (id, ms) => prisma.emailLog.update({ where: { id }, data: { updatedAt: new Date(Date.now() - ms) } })

  it('a reminder whose attempt failed is NOT retried at once, but is retried (and delivered) after the cooldown', async () => {
    mailbox.reset()
    const dedupeKey = key()
    mailbox.failNext(1, { retryable: false, code: 'rejected' })
    const first = await send(dedupeKey)
    expect(first.status).toBe('FAILED')
    expect((await send(dedupeKey)).status).toBe('DUPLICATE') // right away: cooling down
    expect(mailbox.sent).toHaveLength(0)
    await age(first.logId, RETRY_COOLDOWN_MS + 1000)
    const retry = await send(dedupeKey)
    expect(retry.status).toBe('ACCEPTED')
    expect(retry.logId).toBe(first.logId) // the same log row, so the history stays in one place
    expect(mailbox.sent).toHaveLength(1)
    const row = await prisma.emailLog.findUnique({ where: { dedupeKey } })
    expect(row).toMatchObject({ status: 'ACCEPTED', attempts: 2, errorCode: null })
  })

  it('a row stuck PENDING (the server died mid-send) is taken over after a while, not before', async () => {
    mailbox.reset()
    const dedupeKey = key()
    const stuck = await prisma.emailLog.create({ data: { emailType: 'EVENT_REMINDER_PREP', recipient: 'someone@readyset.test', provider: 'mock', status: 'PENDING', dedupeKey } })
    expect((await send(dedupeKey)).status).toBe('DUPLICATE') // may still be in flight
    await age(stuck.id, STUCK_AFTER_MS + 1000)
    expect((await send(dedupeKey)).status).toBe('ACCEPTED')
    expect(mailbox.sent).toHaveLength(1)
  })

  it('an accepted email is never sent again, however old the row is', async () => {
    mailbox.reset()
    const dedupeKey = key()
    const first = await send(dedupeKey)
    expect(first.status).toBe('ACCEPTED')
    await age(first.logId, 24 * 60 * MIN)
    expect((await send(dedupeKey)).status).toBe('DUPLICATE')
    expect(mailbox.sent).toHaveLength(1)
  })

  it('two processes retrying at the same moment send it only once (atomic claim)', async () => {
    mailbox.reset()
    const dedupeKey = key()
    mailbox.failNext(1, { retryable: false })
    const first = await send(dedupeKey)
    await age(first.logId, RETRY_COOLDOWN_MS + 1000)
    const results = await Promise.all([send(dedupeKey), send(dedupeKey), send(dedupeKey)])
    expect(results.filter((r) => r.status === 'ACCEPTED')).toHaveLength(1)
    expect(mailbox.sent).toHaveLength(1)
  })

  it('gives up after the maximum number of attempts', async () => {
    mailbox.reset()
    const dedupeKey = key()
    const row = await prisma.emailLog.create({ data: { emailType: 'EVENT_REMINDER_PREP', recipient: 'someone@readyset.test', provider: 'mock', status: 'FAILED', attempts: MAX_TOTAL_ATTEMPTS, dedupeKey } })
    await age(row.id, RETRY_COOLDOWN_MS + 1000)
    expect((await send(dedupeKey)).status).toBe('DUPLICATE')
    expect(mailbox.sent).toHaveLength(0)
  })
})

describe('sweeps skip reminders the user has already acted on', () => {
  const lead = 75
  async function verifiedUser(prefs) {
    const reg = await registerAndLogin()
    await prisma.user.update({ where: { id: reg.user.id }, data: { emailVerifiedAt: new Date() } })
    await prisma.userPreference.update({ where: { userId: reg.user.id }, data: prefs })
    mailbox.reset()
    return reg
  }
  const eventDueForPrep = (userId) => prisma.event.create({ data: { userId, title: 'Exam', category: 'university', timezone: 'Asia/Dhaka', startAt: new Date(Date.now() + (lead - 1) * MIN), travelDurationMinutes: 35, preparationMinutes: 30, arrivalBufferMinutes: 10 } })

  it('no email "time to start getting ready" once the user pressed "Start preparing"', async () => {
    const { user } = await verifiedUser({ emailPrepReminders: true, emailUpcomingReminders: false, emailDepartureReminders: false })
    const ev = await eventDueForPrep(user.id)
    await prisma.preparationLog.create({ data: { userId: user.id, eventId: ev.id, occurrenceStart: ev.startAt, category: 'university', plannedPrepMinutes: 30, plannedDepartureAt: new Date(ev.startAt.getTime() - 45 * MIN), prepStartedAt: new Date() } })
    await runReminderSweep()
    await flushEmails()
    expect(mailbox.sent).toHaveLength(0)
  })

  it('the same email IS sent when no log exists (the rule is what changed the outcome)', async () => {
    const { user } = await verifiedUser({ emailPrepReminders: true, emailUpcomingReminders: false, emailDepartureReminders: false })
    await eventDueForPrep(user.id)
    await runReminderSweep()
    await flushEmails()
    expect(mailbox.sent).toHaveLength(1)
  })

  it('no in-app "start preparing" notification once the user is ready, while the departure one still arrives', async () => {
    const { user } = await registerAndLogin()
    // start in 36 min, prepare 20 + travel 30 + buffer 5: preparation began 19 min ago, departure is in 1 minute
    const mk = () => prisma.event.create({ data: { userId: user.id, title: 'Class', category: 'university', timezone: 'Asia/Dhaka', startAt: new Date(Date.now() + 36 * MIN), travelDurationMinutes: 30, preparationMinutes: 20, arrivalBufferMinutes: 5 } })
    const plain = await registerAndLogin()
    const control = await prisma.event.create({ data: { userId: plain.user.id, title: 'Class', category: 'university', timezone: 'Asia/Dhaka', startAt: new Date(Date.now() + 36 * MIN), travelDurationMinutes: 30, preparationMinutes: 20, arrivalBufferMinutes: 5 } })
    const ev = await mk()
    await prisma.preparationLog.create({ data: { userId: user.id, eventId: ev.id, occurrenceStart: ev.startAt, category: 'university', plannedPrepMinutes: 20, plannedDepartureAt: new Date(ev.startAt.getTime() - 35 * MIN), readyAt: new Date() } })
    await runNotificationSweep()
    const typesOf = async (id) => (await prisma.notification.findMany({ where: { userId: id } })).map((n) => n.type)
    expect(await typesOf(plain.user.id)).toContain('PREP_NOW') // without a log the reminder IS created
    const mine = await typesOf(user.id)
    expect(mine).not.toContain('PREP_NOW')
    expect(mine).toContain('DEPARTURE_SOON')
    expect(control.id).toBeTruthy()
  })

  it('no in-app reminders at all after "I left"', async () => {
    const { user } = await registerAndLogin()
    const ev = await prisma.event.create({ data: { userId: user.id, title: 'Trip', category: 'university', timezone: 'Asia/Dhaka', startAt: new Date(Date.now() + 40 * MIN), travelDurationMinutes: 30, preparationMinutes: 20, arrivalBufferMinutes: 5 } })
    await prisma.preparationLog.create({ data: { userId: user.id, eventId: ev.id, occurrenceStart: ev.startAt, category: 'university', plannedPrepMinutes: 20, plannedDepartureAt: new Date(ev.startAt.getTime() - 35 * MIN), leftAt: new Date() } })
    await runNotificationSweep()
    expect(await prisma.notification.count({ where: { userId: user.id } })).toBe(0)
  })
})

describe('email reminder timing API (separate from the existing email preferences)', () => {
  const call = async () => ({ api: (await import('./helpers.js')).api, bearer: (await import('./helpers.js')).bearer })
  it('requires a login', async () => {
    const { api } = await call()
    expect((await api().get('/api/users/me/email-reminder-timing')).status).toBe(401)
    expect((await api().patch('/api/users/me/email-reminder-timing').send({ leadMinutes: 10 })).status).toBe(401)
  })
  it('reports the choices and "at the milestone"; a change is refused (409) until the database update exists', async () => {
    const { token } = await registerAndLogin()
    const { api, bearer } = await call()
    const timing = (await api().get('/api/users/me/email-reminder-timing').set(bearer(token))).body.data.timing
    expect(timing).toMatchObject({ leadMinutes: 0, choices: [0, 5, 10, 15, 30, 60] })
    if (!timing.supported) {
      const res = await api().patch('/api/users/me/email-reminder-timing').set(bearer(token)).send({ leadMinutes: 10 })
      expect(res.status).toBe(409)
      expect(res.body.message).toMatch(/database update/)
    }
  })
  it('rejects a lead that is not one of the choices (400)', async () => {
    const { token } = await registerAndLogin()
    const { api, bearer } = await call()
    for (const leadMinutes of [7, '10', -5, null]) expect((await api().patch('/api/users/me/email-reminder-timing').set(bearer(token)).send({ leadMinutes })).status, String(leadMinutes)).toBe(400)
  })
  it('the existing email preferences keep their exact shape', async () => {
    const { token } = await registerAndLogin()
    const { api, bearer } = await call()
    const prefs = (await api().get('/api/users/me/email-preferences').set(bearer(token))).body.data.preferences
    expect(Object.keys(prefs).sort()).toEqual(['departureReminders', 'prepStartReminders', 'required', 'upcomingEventReminders'])
  })
})
