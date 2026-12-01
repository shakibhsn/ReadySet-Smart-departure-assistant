import { prisma } from '../../config/database.js'
import { env } from '../../config/env.js'
import { logger } from '../../utils/logger.js'
import { buildPushPayload, pushConfigFrom, sendPush } from '../push/push.service.js'
import { databaseStore } from '../push/pushSubscriptions.service.js'

// The one place where sweeps write in-app notifications. New rows (not already present) are also pushed to the user's
// devices, in the background: a slow or failing push service never delays or breaks a sweep, and the in-app notification
// exists whatever happens to the push. The unique dedupeKey means a reminder is inserted, and therefore pushed, once.

const pending = new Set()
/** Resolves when background pushes have finished (tests, graceful shutdown). */
export async function idlePush() {
  while (pending.size > 0) await Promise.all([...pending])
}

export async function deliverPush(rows, { config = pushConfigFrom(env), sender, store = databaseStore } = {}) {
  if (!config.configured || rows.length === 0) return { sent: 0, gone: 0, failed: 0 }
  const totals = { sent: 0, gone: 0, failed: 0 }
  const byUser = new Map()
  for (const row of rows) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row])
  for (const [userId, userRows] of byUser) {
    const subscriptions = await store.list(userId)
    for (const row of userRows) {
      const payload = buildPushPayload(row)
      for (const sub of subscriptions) {
        const outcome = await sendPush(sub, payload, config, sender ? { sender } : {})
        await store.record(sub, outcome)
        totals[outcome.status] += 1
      }
    }
  }
  if (totals.sent + totals.gone + totals.failed > 0) logger.info('push.delivered', totals) // counts only: no endpoints, keys or text
  return totals
}

/**
 * Inserts rows (duplicates skipped) and pushes only the genuinely new ones. Returns how many rows were created.
 * @param rows notification rows ({ userId, eventId, type, category, title, body, occurrenceStart, dedupeKey })
 */
export async function insertNotifications(rows, options = {}) {
  if (rows.length === 0) return 0
  const known = new Set((await prisma.notification.findMany({ where: { dedupeKey: { in: rows.map((r) => r.dedupeKey) } }, select: { dedupeKey: true } })).map((n) => n.dedupeKey))
  const fresh = rows.filter((r) => !known.has(r.dedupeKey))
  const { count } = await prisma.notification.createMany({ data: rows, skipDuplicates: true })
  if (fresh.length > 0) {
    const job = deliverPush(fresh, options).catch((err) => logger.error('push.failed', { code: err?.code ?? err?.name })).finally(() => pending.delete(job))
    pending.add(job)
  }
  return count
}
