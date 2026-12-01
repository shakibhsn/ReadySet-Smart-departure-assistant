import { DateTime } from 'luxon'
import { describe, expect, it } from 'vitest'
import { prisma } from '../src/config/database.js'
import { remapExceptionKey } from '../src/services/occurrence.js'
import { api, bearer, registerAndLogin } from './helpers.js'

// ---------- pure: where an exception goes when the series' clock time or timezone is edited ----------
describe('remapExceptionKey', () => {
  const zoned = (iso, zone) => DateTime.fromISO(iso, { zone })

  it('keeps the same local day and moves to the new local clock time', () => {
    const newStart = zoned('2030-05-06T11:00', 'Asia/Dhaka')
    expect(remapExceptionKey(new Date('2030-05-07T04:00:00Z'), 'Asia/Dhaka', newStart).toISOString()).toBe('2030-05-07T05:00:00.000Z')
  })

  it('follows a timezone change (same local day and clock time in the new zone)', () => {
    const newStart = zoned('2030-05-06T10:00', 'America/New_York')
    expect(remapExceptionKey(new Date('2030-05-07T04:00:00Z'), 'Asia/Dhaka', newStart).toISOString()).toBe('2030-05-07T14:00:00.000Z')
  })

  it('uses the occurrence\'s OWN local day, even when its UTC date differs', () => {
    // 00:30 in Dhaka on 8 May is 18:30Z on 7 May
    const newStart = zoned('2030-05-06T00:45', 'Asia/Dhaka')
    expect(remapExceptionKey(new Date('2030-05-07T18:30:00Z'), 'Asia/Dhaka', newStart).toISOString()).toBe('2030-05-07T18:45:00.000Z')
  })

  it('respects daylight saving on the exception\'s own day', () => {
    const newStart = zoned('2030-03-01T09:30', 'America/New_York')
    expect(remapExceptionKey(new Date('2030-03-11T14:00:00Z'), 'America/New_York', newStart).toISOString()).toBe('2030-03-11T13:30:00.000Z') // EDT after the change on 10 March
  })
})

// ---------- API ----------
const make = async (token, overrides = {}) =>
  (await api().post('/api/events').set(bearer(token)).send({ title: 'Standup', category: 'business', startAt: '2030-05-06T10:00', timezone: 'Asia/Dhaka', travelDurationMinutes: 20, preparationMinutes: 10, arrivalBufferMinutes: 5, recurrence: { frequency: 'DAILY', interval: 1, count: 5 }, ...overrides })).body.data.event
const days = async (token) => (await api().get('/api/events/occurrences?from=2030-05-06&to=2030-05-12').set(bearer(token))).body.data.events
const starts = async (token) => (await days(token)).map((e) => e.startAt)

describe('recurring events: edits, cancellations and the series', () => {
  it('a cancelled occurrence STAYS cancelled when the series\' time is edited (it used to come back)', async () => {
    const { token } = await registerAndLogin()
    const ev = await make(token)
    await api().post(`/api/events/${ev.id}/occurrences/skip`).set(bearer(token)).send({ originalStart: '2030-05-07T04:00:00.000Z' })
    expect(await starts(token)).toEqual(['2030-05-06T04:00:00.000Z', '2030-05-08T04:00:00.000Z', '2030-05-09T04:00:00.000Z', '2030-05-10T04:00:00.000Z'])
    expect((await api().patch(`/api/events/${ev.id}`).set(bearer(token)).send({ startAt: '2030-05-06T11:00' })).status).toBe(200)
    expect(await starts(token)).toEqual(['2030-05-06T05:00:00.000Z', '2030-05-08T05:00:00.000Z', '2030-05-09T05:00:00.000Z', '2030-05-10T05:00:00.000Z'])
  })

  it('an edited occurrence keeps its own changes and its place when the series\' time is edited', async () => {
    const { token } = await registerAndLogin()
    const ev = await make(token)
    await api().patch(`/api/events/${ev.id}/occurrences`).set(bearer(token)).send({ originalStart: '2030-05-08T04:00:00.000Z', title: 'Standup (special)', travelDurationMinutes: 50 })
    await api().patch(`/api/events/${ev.id}`).set(bearer(token)).send({ startAt: '2030-05-06T09:00' })
    const list = await days(token)
    const special = list.find((e) => e.title === 'Standup (special)')
    expect(special).toBeTruthy()
    expect(special.travelDurationMinutes).toBe(50)
    expect(list.filter((e) => e.title === 'Standup')).toHaveLength(4)
    expect(new Set(list.map((e) => e.startAt)).size).toBe(list.length) // no duplicates
  })

  it('keeps cancelled days cancelled when the series changes timezone', async () => {
    const { token } = await registerAndLogin()
    const ev = await make(token)
    await api().post(`/api/events/${ev.id}/occurrences/skip`).set(bearer(token)).send({ originalStart: '2030-05-07T04:00:00.000Z' })
    await api().patch(`/api/events/${ev.id}`).set(bearer(token)).send({ timezone: 'Asia/Karachi' })
    const list = await days(token)
    expect(list).toHaveLength(4)
    expect(list.map((e) => e.localDate)).not.toContain('2030-05-07')
  })

  it('an unrelated edit (title) leaves every exception exactly as it was', async () => {
    const { user, token } = await registerAndLogin()
    const ev = await make(token)
    await api().post(`/api/events/${ev.id}/occurrences/skip`).set(bearer(token)).send({ originalStart: '2030-05-07T04:00:00.000Z' })
    const before = await prisma.eventException.findMany({ where: { eventId: ev.id, userId: user.id } })
    await api().patch(`/api/events/${ev.id}`).set(bearer(token)).send({ title: 'Renamed' })
    const after = await prisma.eventException.findMany({ where: { eventId: ev.id, userId: user.id } })
    expect(after.map((e) => [e.id, e.originalStart.toISOString()])).toEqual(before.map((e) => [e.id, e.originalStart.toISOString()]))
  })

  it('editing ONE occurrence never changes the series or the other occurrences', async () => {
    const { token } = await registerAndLogin()
    const ev = await make(token)
    await api().patch(`/api/events/${ev.id}/occurrences`).set(bearer(token)).send({ originalStart: '2030-05-08T04:00:00.000Z', title: 'Only this one', startAt: '2030-05-08T14:00' })
    const series = (await api().get(`/api/events/${ev.id}`).set(bearer(token))).body.data.event
    expect(series.title).toBe('Standup')
    expect(series.startAt).toBe('2030-05-06T04:00:00.000Z')
    const list = await days(token)
    expect(list.filter((e) => e.title === 'Only this one')).toHaveLength(1)
    expect(list.filter((e) => e.title === 'Standup')).toHaveLength(4)
    expect(list.find((e) => e.title === 'Only this one').startAt).toBe('2030-05-08T08:00:00.000Z') // 14:00 Dhaka
  })

  it('restoring a cancelled occurrence brings it back once (no duplicates), and cancelling twice is harmless', async () => {
    const { user, token } = await registerAndLogin()
    const ev = await make(token)
    const skip = () => api().post(`/api/events/${ev.id}/occurrences/skip`).set(bearer(token)).send({ originalStart: '2030-05-07T04:00:00.000Z' })
    await skip()
    await skip()
    expect(await prisma.eventException.count({ where: { eventId: ev.id, userId: user.id } })).toBe(1)
    await api().post(`/api/events/${ev.id}/occurrences/restore`).set(bearer(token)).send({ originalStart: '2030-05-07T04:00:00.000Z' })
    const list = await starts(token)
    expect(list).toHaveLength(5)
    expect(new Set(list).size).toBe(5)
  })

  it('cancelled occurrences still count toward "number of occurrences" (the series ends on schedule)', async () => {
    const { token } = await registerAndLogin()
    const ev = await make(token) // 5 occurrences: 6th..10th of May
    await api().post(`/api/events/${ev.id}/occurrences/skip`).set(bearer(token)).send({ originalStart: '2030-05-09T04:00:00.000Z' })
    const list = await starts(token)
    expect(list).toEqual(['2030-05-06T04:00:00.000Z', '2030-05-07T04:00:00.000Z', '2030-05-08T04:00:00.000Z', '2030-05-10T04:00:00.000Z'])
  })

  it('a user cannot skip or edit occurrences of someone else\'s series', async () => {
    const a = await registerAndLogin()
    const b = await registerAndLogin()
    const ev = await make(a.token)
    expect((await api().post(`/api/events/${ev.id}/occurrences/skip`).set(bearer(b.token)).send({ originalStart: '2030-05-07T04:00:00.000Z' })).status).toBe(404)
    expect((await api().patch(`/api/events/${ev.id}/occurrences`).set(bearer(b.token)).send({ originalStart: '2030-05-07T04:00:00.000Z', title: 'x' })).status).toBe(404)
  })

  it('a monthly series on the 31st lands on the last day of shorter months and never duplicates', async () => {
    const { token } = await registerAndLogin()
    await make(token, { startAt: '2030-01-31T10:00', recurrence: { frequency: 'MONTHLY', interval: 1, count: 4 } })
    const first = await api().get('/api/events/occurrences?from=2030-01-01&to=2030-03-31').set(bearer(token)) // the endpoint answers at most 93 days at a time
    const second = await api().get('/api/events/occurrences?from=2030-04-01&to=2030-06-30').set(bearer(token))
    expect([...first.body.data.events, ...second.body.data.events].map((e) => e.localDate)).toEqual(['2030-01-31', '2030-02-28', '2030-03-31', '2030-04-30'])
  })

  it('selected weekdays across a daylight-saving change keep the local clock time', async () => {
    const { token } = await registerAndLogin()
    await make(token, { timezone: 'America/New_York', startAt: '2030-03-04T09:00', recurrence: { frequency: 'WEEKLY', interval: 1, daysOfWeek: [1, 3], count: 6 } })
    const res = await api().get('/api/events/occurrences?from=2030-03-01&to=2030-03-31').set(bearer(token))
    const e = res.body.data.events
    expect(e.map((x) => x.localTime)).toEqual(Array(6).fill('09:00'))
    expect(e[0].startAt).toBe('2030-03-04T14:00:00.000Z') // EST
    expect(e[2].startAt).toBe('2030-03-11T13:00:00.000Z') // EDT after 10 March
  })
})
