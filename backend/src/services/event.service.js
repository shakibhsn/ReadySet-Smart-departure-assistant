import { DateTime } from 'luxon'
import { prisma, supportsField } from '../config/database.js'
import { AppError } from '../utils/apiResponse.js'
import { DEFAULT_TIMEZONE, isDateString, localParts, parseStart, startOfLocalDay, toZone } from '../utils/timezone.js'
import { invalidateEventReminders } from './notification/notification.service.js'
import { occurrencesOf, remapExceptionKey } from './occurrence.js'
import { nthOccurrence } from './recurrence.service.js'

// SECURITY (IDOR): every query below filters by `userId`, which always comes from the verified JWT
// (req.userId). An event id alone is never enough to read, change or delete a row.

const withRule = { recurrenceRule: true, exceptions: true } // exceptions are applied by services/occurrence.js
const MAX_RANGE_DAYS = 93
const UPCOMING_HORIZON_DAYS = 90
const notFound = () => new AppError(404, 'Event not found')
const fieldError = (field, message) => new AppError(400, 'Validation failed', [{ field, message }])

// ---------- presentation ----------

const toPublicRecurrence = (rule, timezone) =>
  rule
    ? {
        frequency: rule.frequency,
        interval: rule.interval,
        daysOfWeek: rule.daysOfWeek,
        // A count-limited series reports `count` (its endsAt is derived from it); otherwise the end date, if any.
        endsOn: rule.occurrenceCount ? null : rule.endsAt ? toZone(rule.endsAt, timezone).toFormat('yyyy-MM-dd') : null,
        count: rule.occurrenceCount ?? null,
      }
    : null

/** Public shape. userId and the rule's internal id are never exposed. */
const COORDINATE_FIELDS = ['destinationLatitude', 'destinationLongitude']
export const destinationPositionStorable = () => COORDINATE_FIELDS.every((f) => supportsField('Event', f))

/** The optional destination position from the request, as database fields. Refuses (409) rather than silently dropping it. */
function positionData(input) {
  if (!COORDINATE_FIELDS.some((f) => input[f] !== undefined)) return {}
  if (!destinationPositionStorable()) throw new AppError(409, 'Saving a destination position needs a database update that has not been applied yet. The event was not saved.')
  return { destinationLatitude: input.destinationLatitude ?? null, destinationLongitude: input.destinationLongitude ?? null }
}

export function toPublicEvent(event, occurrenceStart = null, meta = {}) {
  const start = occurrenceStart ?? event.startAt
  return {
    id: event.id,
    title: event.title,
    category: event.category,
    startAt: start.toISOString(),
    timezone: event.timezone,
    ...localParts(start, event.timezone), // localDate / localTime in the EVENT's timezone
    destination: event.destination,
    ...(event.destinationLatitude !== undefined && { destinationLatitude: event.destinationLatitude, destinationLongitude: event.destinationLongitude }), // only once the position can be stored
    notes: event.notes,
    travelDurationMinutes: event.travelDurationMinutes,
    preparationMinutes: event.preparationMinutes,
    arrivalBufferMinutes: event.arrivalBufferMinutes,
    durationMinutes: event.durationMinutes ?? null,
    priority: event.priority ?? 'normal',
    isRecurring: event.isRecurring,
    recurrence: toPublicRecurrence(event.recurrenceRule, event.timezone),
    seriesStartAt: event.startAt.toISOString(),
    isOccurrence: occurrenceStart !== null,
    originalStart: (meta.originalStart ?? occurrenceStart ?? event.startAt).toISOString(), // identity of this occurrence in the series
    isModified: Boolean(meta.modified),
    createdAt: event.createdAt.toISOString(),
    updatedAt: event.updatedAt.toISOString(),
  }
}

const seriesOf = (event) => ({ startAt: event.startAt, timezone: event.timezone, rule: event.recurrenceRule })
const MAX_COUNT = 365

// ---------- helpers ----------

async function getUserTimezone(userId) {
  const pref = await prisma.userPreference.findUnique({ where: { userId }, select: { timezone: true } })
  return pref?.timezone ?? DEFAULT_TIMEZONE
}

function resolveStart(input, timezone) {
  const start = parseStart(input, timezone)
  if (!start) throw fieldError('startAt', 'Not a valid date and time')
  return start
}

/** Builds the rule columns from client input, validating it against the event's start. */
function buildRuleData(rec, start, timezone) {
  const interval = rec.interval ?? 1
  let daysOfWeek = []
  if (rec.frequency === 'WEEKLY') {
    daysOfWeek = [...new Set(rec.daysOfWeek ?? [start.weekday])].sort((a, b) => a - b)
    if (!daysOfWeek.includes(start.weekday)) {
      throw fieldError('recurrence.daysOfWeek', 'The event start date must fall on one of the selected weekdays')
    }
  }
  if (rec.endsOn && rec.count) throw fieldError('recurrence.count', 'Choose either an end date or a number of occurrences, not both')
  let endsAt = null
  let occurrenceCount = null
  if (rec.endsOn) {
    const endDay = startOfLocalDay(rec.endsOn, timezone)
    if (!endDay) throw fieldError('recurrence.endsOn', 'Not a valid date')
    if (rec.endsOn < start.toFormat('yyyy-MM-dd')) throw fieldError('recurrence.endsOn', 'End date cannot be before the event start date')
    endsAt = endDay.endOf('day').toJSDate()
  } else if (rec.count) {
    if (rec.count > MAX_COUNT) throw fieldError('recurrence.count', `At most ${MAX_COUNT} occurrences`)
    const last = nthOccurrence({ startAt: start.toJSDate(), timezone, rule: { frequency: rec.frequency, interval, daysOfWeek } }, rec.count)
    if (!last) throw fieldError('recurrence.count', 'This rule cannot produce that many occurrences within ten years')
    // The series ends at the end of the local day of its Nth occurrence; readers only ever look at endsAt.
    endsAt = toZone(last, timezone).endOf('day').toJSDate()
    occurrenceCount = rec.count
  }
  return { frequency: rec.frequency, interval, daysOfWeek, endsAt, occurrenceCount }
}

function parseBound(value, timezone, edge, field) {
  if (isDateString(value)) {
    const day = startOfLocalDay(value, timezone)
    if (!day) throw fieldError(field, 'Not a valid date')
    return (edge === 'end' ? day.endOf('day') : day).toJSDate()
  }
  const dt = DateTime.fromISO(value, { setZone: true })
  if (!dt.isValid) throw fieldError(field, 'Not a valid date')
  return dt.toJSDate()
}

async function resolveRange({ from, to, timezone }, userId) {
  const tz = timezone ?? (await getUserTimezone(userId))
  const gte = from ? parseBound(from, tz, 'start', 'from') : undefined
  const lte = to ? parseBound(to, tz, 'end', 'to') : undefined
  if (gte && lte && gte > lte) throw fieldError('to', '"to" cannot be before "from"')
  return { gte, lte }
}

// ---------- operations ----------

// Event priority needs the migrated column AND a regenerated client; until then asking for a non-default value is a clear 503, never a silent drop.
function priorityData(input) {
  if (input.priority === undefined) return {}
  if (supportsField('Event', 'priority')) return { priority: input.priority }
  if (input.priority === 'normal') return {}
  throw new AppError(503, 'Event priority is not available yet: the database update has not been applied')
}

export async function createEvent(userId, input) {
  const extra = { ...priorityData(input), ...positionData(input) }
  const timezone = input.timezone ?? (await getUserTimezone(userId))
  const start = resolveStart(input.startAt, timezone)
  const rule = input.recurrence ? buildRuleData(input.recurrence, start, timezone) : null

  // Rule and event are saved together: both succeed or neither does.
  return prisma.$transaction(async (tx) => {
    const created = rule ? await tx.recurrenceRule.create({ data: { ...rule, userId } }) : null
    const event = await tx.event.create({
      data: {
        userId,
        title: input.title,
        category: input.category,
        startAt: start.toJSDate(),
        timezone,
        destination: input.destination ?? null,
        notes: input.notes ?? null,
        travelDurationMinutes: input.travelDurationMinutes,
        preparationMinutes: input.preparationMinutes,
        arrivalBufferMinutes: input.arrivalBufferMinutes,
        durationMinutes: input.durationMinutes ?? null,
        ...extra,
        isRecurring: Boolean(created),
        recurrenceRuleId: created?.id ?? null,
      },
      include: withRule,
    })
    return toPublicEvent(event)
  })
}

export async function listEvents(userId, query) {
  const { gte, lte } = await resolveRange(query, userId)
  const where = {
    userId,
    ...(query.category && { category: query.category }),
    ...((gte || lte) && { startAt: { ...(gte && { gte }), ...(lte && { lte }) } }),
  }
  const field = query.sort.replace('-', '')
  const direction = query.sort.startsWith('-') ? 'desc' : 'asc'

  const [total, rows] = await prisma.$transaction([
    prisma.event.count({ where }),
    prisma.event.findMany({
      where,
      include: withRule,
      orderBy: [{ [field]: direction }, { id: 'asc' }], // id makes the order stable for equal values
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    }),
  ])

  return {
    events: rows.map((e) => toPublicEvent(e)),
    pagination: { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) },
  }
}

export async function getEvent(userId, id) {
  const event = await prisma.event.findFirst({ where: { id, userId }, include: withRule })
  if (!event) throw notFound() // same response whether it does not exist or belongs to someone else
  return toPublicEvent(event)
}

export async function updateEvent(userId, id, input) {
  const existing = await prisma.event.findFirst({ where: { id, userId }, include: withRule })
  if (!existing) throw notFound()

  const timezone = input.timezone ?? existing.timezone
  let start = toZone(existing.startAt, existing.timezone)
  const timeChanged = input.startAt !== undefined || timezone !== existing.timezone
  if (input.startAt !== undefined) {
    start = resolveStart(input.startAt, timezone)
  } else if (timezone !== existing.timezone) {
    // Zone changed without a new time: keep the same LOCAL wall time, re-read in the new zone.
    start = resolveStart(start.toFormat("yyyy-MM-dd'T'HH:mm:ss"), timezone)
  }

  // Work out the recurrence outcome: undefined = keep, null = remove, object = new rule data.
  let ruleChange
  if (input.recurrence === null) ruleChange = null
  else if (input.recurrence) ruleChange = buildRuleData(input.recurrence, start, timezone)
  else if (existing.recurrenceRule && timeChanged) {
    // Rule untouched but the start moved: re-validate it against the new start (same local end day).
    const old = existing.recurrenceRule
    const endsOn = old.endsAt ? toZone(old.endsAt, existing.timezone).toFormat('yyyy-MM-dd') : null
    ruleChange = buildRuleData({ frequency: old.frequency, interval: old.interval, daysOfWeek: old.daysOfWeek.length ? old.daysOfWeek : undefined, ...(old.occurrenceCount ? { count: old.occurrenceCount } : { endsOn }) }, start, timezone)
  }

  const data = { ...priorityData(input), ...positionData(input) }
  // A new destination text without a new position must not keep the OLD place's position (it would point somewhere else).
  if (input.destination !== undefined && input.destination !== existing.destination && input.destinationLatitude === undefined && destinationPositionStorable()) {
    data.destinationLatitude = null
    data.destinationLongitude = null
  }
  for (const key of ['title', 'category', 'destination', 'notes', 'travelDurationMinutes', 'preparationMinutes', 'arrivalBufferMinutes', 'durationMinutes']) {
    if (input[key] !== undefined) data[key] = input[key]
  }
  if (timeChanged) {
    data.startAt = start.toJSDate()
    data.timezone = timezone
  }

  // Did anything that moves a reminder change? (Compare real values: re-saving identical numbers is not a change.)
  const scheduleChanged =
    (timeChanged && (start.toMillis() !== existing.startAt.getTime() || timezone !== existing.timezone)) ||
    ['travelDurationMinutes', 'preparationMinutes', 'arrivalBufferMinutes'].some((k) => input[k] !== undefined && input[k] !== existing[k]) ||
    input.recurrence !== undefined

  const oldStart = toZone(existing.startAt, existing.timezone)
  const scheduleMoved = timeChanged && (oldStart.hour !== start.hour || oldStart.minute !== start.minute || existing.timezone !== timezone)
  const result = await prisma.$transaction(async (tx) => {
    const ruleId = existing.recurrenceRuleId
    if (ruleChange === null && ruleId) {
      await tx.event.update({ where: { id, userId }, data: { recurrenceRuleId: null, isRecurring: false } })
      await tx.recurrenceRule.deleteMany({ where: { id: ruleId, userId } })
    } else if (ruleChange && ruleId) {
      await tx.recurrenceRule.update({ where: { id: ruleId, userId }, data: ruleChange })
    } else if (ruleChange) {
      const created = await tx.recurrenceRule.create({ data: { ...ruleChange, userId } })
      data.recurrenceRuleId = created.id
      data.isRecurring = true
    }
    // A changed clock time or zone moves where the series' occurrences fall: carry skipped / edited occurrences along
    // (otherwise a cancelled day would silently come back after the series is edited).
    if (scheduleMoved && existing.recurrenceRuleId) {
      const exceptions = await tx.eventException.findMany({ where: { eventId: id, userId } })
      if (exceptions.length > 0) {
        const moved = exceptions.map(({ id: _id, createdAt: _c, updatedAt: _u, ...e }) => ({ ...e, originalStart: remapExceptionKey(e.originalStart, existing.timezone, start) }))
        await tx.eventException.deleteMany({ where: { eventId: id, userId } }) // re-created below (keys may shift by a day or more, so no in-place update)
        await tx.eventException.createMany({ data: moved })
      }
    }
    const updated = await tx.event.update({ where: { id, userId }, data, include: withRule })
    return toPublicEvent(updated)
  })
  // Unread reminders built from the OLD schedule are removed; the next sweep creates correct ones.
  if (scheduleChanged) await invalidateEventReminders(userId, id)
  return result
}

export async function deleteEvent(userId, id) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.event.findFirst({ where: { id, userId }, select: { recurrenceRuleId: true } })
    if (!existing) throw notFound()
    await tx.event.deleteMany({ where: { id, userId } })
    // The rule belongs to this event only, so it is removed with it (no orphan rules).
    if (existing.recurrenceRuleId) await tx.recurrenceRule.deleteMany({ where: { id: existing.recurrenceRuleId, userId } })
  })
}

/** Upcoming occurrences (not just base events), earliest first. Past events are excluded. */
export async function getUpcoming(userId, { limit }) {
  const now = new Date()
  const horizon = new Date(now.getTime() + UPCOMING_HORIZON_DAYS * 86_400_000)

  const [single, recurring] = await Promise.all([
    prisma.event.findMany({
      where: { userId, recurrenceRuleId: null, startAt: { gte: now } },
      include: withRule,
      orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
      take: limit,
    }),
    prisma.event.findMany({
      where: {
        userId,
        recurrenceRuleId: { not: null },
        startAt: { lte: horizon },
        recurrenceRule: { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
      },
      include: withRule,
      take: 200,
    }),
  ])

  const items = single.map((e) => ({ event: e, at: e.startAt }))
  for (const e of recurring) {
    for (const o of occurrencesOf(e, now, horizon, { max: limit })) items.push({ event: o.event, at: o.at, originalStart: o.originalStart, modified: o.modified })
  }
  items.sort((a, b) => a.at - b.at || a.event.id.localeCompare(b.event.id))
  return { events: items.slice(0, limit).map(({ event, at, originalStart, modified }) => toPublicEvent(event, event.isRecurring ? at : null, { originalStart, modified })) }
}

/**
 * Raw occurrences (event row + exact start instant) of one user's events inside [from, to], recurring
 * series expanded, single events included, sorted by start. Shared by the occurrences endpoint and
 * the departure-plan service, so recurrence expansion exists in exactly one place.
 * Scoped by userId like every other query in this file.
 */
export async function listOccurrenceRecords(userId, from, to, { category } = {}) {
  const categoryFilter = category ? { category } : {}
  const [single, recurring] = await Promise.all([
    prisma.event.findMany({ where: { userId, ...categoryFilter, recurrenceRuleId: null, startAt: { gte: from, lte: to } }, include: withRule, take: 500 }),
    prisma.event.findMany({
      where: {
        userId,
        ...categoryFilter,
        recurrenceRuleId: { not: null },
        startAt: { lte: to },
        recurrenceRule: { OR: [{ endsAt: null }, { endsAt: { gte: from } }] },
      },
      include: withRule,
      take: 200,
    }),
  ])

  const items = single.map((event) => ({ event, at: event.startAt, originalStart: event.startAt, modified: false }))
  for (const event of recurring) items.push(...occurrencesOf(event, from, to))
  items.sort((a, b) => a.at - b.at || a.event.id.localeCompare(b.event.id))
  return items
}

/** All occurrences of the user's events inside [from, to], recurring series expanded. */
export async function getOccurrences(userId, query) {
  const { gte, lte } = await resolveRange(query, userId)
  if ((lte - gte) / 86_400_000 > MAX_RANGE_DAYS) throw fieldError('to', `Range cannot exceed ${MAX_RANGE_DAYS} days`)
  const items = await listOccurrenceRecords(userId, gte, lte, { category: query.category })
  return { events: items.map(({ event, at, originalStart, modified }) => toPublicEvent(event, event.isRecurring ? at : null, { originalStart, modified })) }
}

/** Single owned event row (with its recurrence rule) or a 404. Used by the departure-plan service. */
export async function findOwnedEvent(userId, id) {
  const event = await prisma.event.findFirst({ where: { id, userId }, include: withRule })
  if (!event) throw notFound()
  return event
}

export { seriesOf }
