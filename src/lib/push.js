// Browser side of Web Push. Nothing here runs on page load: the permission prompt and the subscription are created
// only from a click handler (see PushNotificationsCard).

export const pushSupported = () => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

/** The VAPID public key (URL-safe base64) as the byte array the browser expects. */
export function keyToBytes(base64url) {
  const padded = base64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(base64url.length / 4) * 4, '=')
  const raw = atob(padded)
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

const toBase64Url = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** The plain object the API stores (endpoint + the two keys). */
export function subscriptionToJson(subscription) {
  return { endpoint: subscription.endpoint, keys: { p256dh: toBase64Url(subscription.getKey('p256dh')), auth: toBase64Url(subscription.getKey('auth')) } }
}

export async function currentSubscription() {
  const registration = await navigator.serviceWorker.ready
  return registration.pushManager.getSubscription()
}

/** Asks for permission (call from a click), then subscribes this browser. Throws a short, user-readable Error. */
export async function subscribeThisBrowser(publicKey) {
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') throw new Error(permission === 'denied' ? 'Notifications are blocked for ReadySet in this browser. You can allow them in the site settings.' : 'Permission was not given, so push notifications stay off.')
  const registration = await navigator.serviceWorker.ready
  return registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyToBytes(publicKey) })
}
