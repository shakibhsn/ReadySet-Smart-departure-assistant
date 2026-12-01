import { prisma, supportsModel } from '../../config/database.js'
import { AppError } from '../../utils/apiResponse.js'

// Push subscriptions live in the `push_subscriptions` table, which is added by a migration that is prepared but NOT
// applied yet (docs/proposed/phase_4_6). Until then these functions report `supported: false` and the API says so (409):
// nothing is stored anywhere else, and nothing pretends a subscription exists.

export const MAX_DEVICES_PER_USER = 5
export const pushStoreSupported = () => supportsModel('PushSubscription')
const requireStore = () => {
  if (!pushStoreSupported()) throw new AppError(409, 'Push notifications cannot be turned on yet: they need a database update that has not been applied.')
}

export async function countSubscriptions(userId) {
  return pushStoreSupported() ? prisma.pushSubscription.count({ where: { userId } }) : 0
}

export async function listSubscriptions(userId) {
  return pushStoreSupported() ? prisma.pushSubscription.findMany({ where: { userId } }) : []
}

/** Saves (or refreshes) one browser's subscription for this user. The endpoint is unique: another account cannot take it over silently. */
export async function saveSubscription(userId, { endpoint, keys, userAgent }) {
  requireStore()
  const data = { userId, endpoint, p256dh: keys.p256dh, auth: keys.auth, userAgent: userAgent ? String(userAgent).slice(0, 200) : null, failureCount: 0 }
  // The same browser logging into another account moves the subscription to that account (one device, one owner at a time).
  const mine = await prisma.pushSubscription.findMany({ where: { userId }, orderBy: { createdAt: 'asc' }, select: { id: true, endpoint: true } })
  if (!mine.some((m) => m.endpoint === endpoint) && mine.length >= MAX_DEVICES_PER_USER) await prisma.pushSubscription.deleteMany({ where: { id: mine[0].id } }) // keep the newest devices
  await prisma.pushSubscription.upsert({ where: { endpoint }, create: data, update: data })
  return { subscribed: true }
}

export async function removeSubscription(userId, endpoint) {
  requireStore()
  await prisma.pushSubscription.deleteMany({ where: { userId, endpoint } })
  return { subscribed: (await countSubscriptions(userId)) > 0 }
}

/** Called after a send: a subscription the push service says is gone is deleted; repeated failures are counted. */
export async function recordResult(subscription, outcome) {
  if (!pushStoreSupported()) return
  if (outcome.status === 'gone') await prisma.pushSubscription.deleteMany({ where: { id: subscription.id } })
  else if (outcome.status === 'failed') await prisma.pushSubscription.updateMany({ where: { id: subscription.id }, data: { failureCount: { increment: 1 } } })
  else await prisma.pushSubscription.updateMany({ where: { id: subscription.id }, data: { failureCount: 0, lastSuccessAt: new Date() } })
}

/** The default store (PostgreSQL). Routes and the delivery code talk to this shape, so tests can supply their own. */
export const databaseStore = {
  supported: pushStoreSupported,
  count: countSubscriptions,
  list: listSubscriptions,
  save: saveSubscription,
  remove: removeSubscription,
  record: recordResult,
}
