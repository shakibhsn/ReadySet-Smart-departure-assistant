import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { PushNotificationsCard } from '@/components/settings/PushNotificationsCard'
import { keyToBytes, subscriptionToJson } from '@/lib/push'
import { getPushStatus, removePushSubscription, savePushSubscription, sendTestPush } from '@/services/pushApi'

vi.mock('@/services/pushApi', () => ({ getPushStatus: vi.fn(), savePushSubscription: vi.fn(), removePushSubscription: vi.fn(), sendTestPush: vi.fn() }))

const KEY = 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U'
const bytes = (n, fill) => new Uint8Array(n).fill(fill).buffer
const fakeSubscription = (endpoint = 'https://fcm.googleapis.com/fcm/send/abc') => ({
  endpoint,
  getKey: (name) => (name === 'p256dh' ? bytes(65, 4) : bytes(16, 9)),
  unsubscribe: vi.fn().mockResolvedValue(true),
})

let existing
let subscribe
let permission
let requestPermission

function installBrowser({ supported = true, perm = 'default', current = null } = {}) {
  existing = current
  permission = perm
  subscribe = vi.fn(async () => (existing = fakeSubscription()))
  requestPermission = vi.fn(async () => permission)
  if (supported) {
    const registration = { pushManager: { getSubscription: async () => existing, subscribe } }
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { ready: Promise.resolve(registration) } })
    window.PushManager = function PushManager() {}
    globalThis.Notification = Object.assign(function Notification() {}, { requestPermission, get permission() { return permission } })
  } else {
    Reflect.deleteProperty(navigator, 'serviceWorker')
    delete window.PushManager
    delete globalThis.Notification
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  getPushStatus.mockResolvedValue({ configured: true, supported: true, subscribed: false, publicKey: KEY })
  savePushSubscription.mockResolvedValue({ subscribed: true })
  removePushSubscription.mockResolvedValue({ subscribed: false })
  installBrowser()
})
afterEach(() => {
  Reflect.deleteProperty(navigator, 'serviceWorker')
  delete window.PushManager
  delete globalThis.Notification
})

describe('push helpers', () => {
  it('turns the URL-safe public key into bytes', () => {
    const b = keyToBytes(KEY)
    expect(b).toBeInstanceOf(Uint8Array)
    expect(b.length).toBe(65)
    expect(b[0]).toBe(4) // an uncompressed P-256 point
  })
  it('serialises a subscription as endpoint + URL-safe base64 keys', () => {
    const json = subscriptionToJson(fakeSubscription())
    expect(json.endpoint).toBe('https://fcm.googleapis.com/fcm/send/abc')
    expect(json.keys.p256dh).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(json.keys.auth).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(json.keys.p256dh.length).toBeGreaterThan(80)
  })
})

describe('PushNotificationsCard', () => {
  it('asks for the browser permission ONLY after the user clicks, never on load', async () => {
    render(<PushNotificationsCard />)
    await screen.findByRole('button', { name: 'Turn on push notifications' })
    expect(requestPermission).not.toHaveBeenCalled()
    expect(subscribe).not.toHaveBeenCalled()
  })

  it('turns on: permission, browser subscription, then the server is told; the card then offers to turn it off', async () => {
    permission = 'granted'
    render(<PushNotificationsCard />)
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on push notifications' }))
    expect(await screen.findByText('Push notifications are on for this browser.')).toBeInTheDocument()
    expect(requestPermission).toHaveBeenCalledTimes(1)
    expect(subscribe).toHaveBeenCalledWith(expect.objectContaining({ userVisibleOnly: true }))
    expect(savePushSubscription).toHaveBeenCalledWith(expect.objectContaining({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: expect.any(Object) }))
    expect(screen.getByRole('button', { name: 'Turn off for this browser' })).toBeInTheDocument()
  })

  it('a refused permission keeps push off and explains how to allow it; nothing is sent to the server', async () => {
    permission = 'denied'
    render(<PushNotificationsCard />)
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on push notifications' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/blocked/)
    expect(subscribe).not.toHaveBeenCalled()
    expect(savePushSubscription).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Turn on push notifications' })).toBeInTheDocument()
  })

  it('if the server refuses, the browser subscription it just made is removed again', async () => {
    permission = 'granted'
    savePushSubscription.mockRejectedValue(new Error('Push notifications cannot be turned on yet'))
    render(<PushNotificationsCard />)
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on push notifications' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('cannot be turned on yet')
    expect(existing.unsubscribe).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Turn on push notifications' })).toBeInTheDocument()
  })

  it('turns off: removes the server subscription and the browser subscription', async () => {
    installBrowser({ current: fakeSubscription() })
    const current = existing
    render(<PushNotificationsCard />)
    await userEvent.click(await screen.findByRole('button', { name: 'Turn off for this browser' }))
    expect(await screen.findByText('Push notifications are off for this browser.')).toBeInTheDocument()
    expect(removePushSubscription).toHaveBeenCalledWith('https://fcm.googleapis.com/fcm/send/abc')
    expect(current.unsubscribe).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Turn on push notifications' })).toBeInTheDocument()
  })

  it('"Send a test" reports whether it was delivered', async () => {
    installBrowser({ current: fakeSubscription() })
    sendTestPush.mockResolvedValue({ devices: 1, sent: 1, gone: 0, failed: 0 })
    render(<PushNotificationsCard />)
    await userEvent.click(await screen.findByRole('button', { name: 'Send a test' }))
    expect(await screen.findByText('A test notification was sent.')).toBeInTheDocument()
    sendTestPush.mockResolvedValue({ devices: 1, sent: 0, gone: 0, failed: 1 })
    await userEvent.click(screen.getByRole('button', { name: 'Send a test' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not be delivered/)
  })

  it.each([
    ['the server has no VAPID keys', { configured: false, supported: true, publicKey: null }, /not set up on this server/],
    ['the database cannot store subscriptions yet', { configured: true, supported: false, publicKey: KEY }, /need a database update/],
  ])('when %s it says so and the button is disabled', async (_n, status, text) => {
    getPushStatus.mockResolvedValue(status)
    render(<PushNotificationsCard />)
    expect(await screen.findByText(text)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Turn on push notifications' })).toBeDisabled()
  })

  it('in a browser without push support it says so and in-app notifications still work', async () => {
    installBrowser({ supported: false })
    render(<PushNotificationsCard />)
    expect(await screen.findByText(/does not support push notifications/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Turn on push notifications' })).toBeDisabled()
  })

  it('when permission is already blocked it explains how to allow it instead of prompting', async () => {
    installBrowser({ perm: 'denied' })
    render(<PushNotificationsCard />)
    expect(await screen.findByText(/blocked for ReadySet/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Turn on push notifications' })).toBeDisabled()
  })

  it('renders nothing if the status cannot be loaded', async () => {
    getPushStatus.mockRejectedValue(new Error('down'))
    const { container } = render(<PushNotificationsCard />)
    await waitFor(() => expect(container).toBeEmptyDOMElement())
  })
})
