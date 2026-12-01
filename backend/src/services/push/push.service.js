import * as webpush from 'web-push'

/**
 * WEB PUSH (VAPID). Notifications that reach the user's device even when ReadySet is closed.
 *
 * - The server signs each push with the VAPID private key (never logged, never sent to the browser). The PUBLIC key is
 *   given to the browser so it can subscribe.
 * - The payload is small and non-sensitive (the same title/body the in-app notification already shows) and is encrypted
 *   by the push protocol end to end; the push service (Google, Mozilla, Apple, Microsoft) cannot read it.
 * - A subscription endpoint is a URL the SERVER later calls. To stop it being used to make the server call arbitrary
 *   addresses, only the known push services are accepted.
 * - 404 / 410 mean the user removed the subscription: it is dropped. Other failures are reported, never thrown.
 */

export const pushConfigFrom = (env) => {
  const configured = Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT)
  return configured ? { configured, publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT } : { configured: false }
}

/** What the browser needs to subscribe (never the private key). */
export const pushStatus = (config) => ({ configured: config.configured, publicKey: config.configured ? config.publicKey : null })

// Real push services. Extra hosts (for tests only) can be passed in `extraHosts`.
const PUSH_HOST_SUFFIXES = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'push.services.mozilla.com', 'web.push.apple.com', 'push.apple.com', 'notify.windows.com']
export const MAX_ENDPOINT_LENGTH = 1000

/** Only https endpoints on a known push service (or a host explicitly allowed for tests). */
export function isAllowedEndpoint(endpoint, { extraHosts = [] } = {}) {
  if (typeof endpoint !== 'string' || endpoint.length > MAX_ENDPOINT_LENGTH) return false
  let url
  try {
    url = new URL(endpoint)
  } catch {
    return false
  }
  if (url.username || url.password) return false
  if (extraHosts.includes(url.host)) return true
  return url.protocol === 'https:' && PUSH_HOST_SUFFIXES.some((s) => url.hostname === s || url.hostname.endsWith(`.${s}`))
}

/** The message shown by the service worker. Built from an in-app notification row: no ids of other users, no notes, no email. */
export function buildPushPayload(notification) {
  const url = notification.eventId ? `/events/${notification.eventId}` : '/notifications'
  return { title: String(notification.title).slice(0, 100), body: String(notification.body).slice(0, 300), url, tag: notification.dedupeKey ?? undefined, category: notification.category }
}

/**
 * Sends one push. Returns { status: 'sent' | 'gone' | 'failed', httpStatus? }. Never throws.
 * `sender` is injectable (tests); by default the real web-push library does the encryption and signing.
 */
export async function sendPush(subscription, payload, config, { sender = webpush, ttlSeconds = 3600, timeoutMs = 8000 } = {}) {
  if (!config.configured) return { status: 'failed', reason: 'not_configured' }
  try {
    await sender.sendNotification({ endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } }, JSON.stringify(payload), {
      vapidDetails: { subject: config.subject, publicKey: config.publicKey, privateKey: config.privateKey },
      TTL: ttlSeconds,
      urgency: 'high',
      timeout: timeoutMs,
    })
    return { status: 'sent' }
  } catch (err) {
    const httpStatus = Number(err?.statusCode) || undefined
    if (httpStatus === 404 || httpStatus === 410) return { status: 'gone', httpStatus }
    return { status: 'failed', httpStatus, reason: httpStatus ? 'rejected' : 'network' } // never includes the endpoint or any key
  }
}
