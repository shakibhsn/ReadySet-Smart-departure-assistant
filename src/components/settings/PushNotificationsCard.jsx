import { useEffect, useState } from 'react'
import { BellRing } from 'lucide-react'
import { Alert } from '@/components/common/Alert'
import { Skeleton } from '@/components/common/LoadingSkeleton'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { currentSubscription, pushSupported, subscribeThisBrowser, subscriptionToJson } from '@/lib/push'
import { getPushStatus, removePushSubscription, savePushSubscription, sendTestPush } from '@/services/pushApi'

/**
 * Push notifications: reminders that arrive even when ReadySet is closed. The browser permission is requested only when
 * the user presses "Turn on". Turning off removes this browser's subscription from the server and from the browser.
 */
export function PushNotificationsCard() {
  const [status, setStatus] = useState({ state: 'loading' }) // loading | ready | error
  const [subscribed, setSubscribed] = useState(false) // is THIS browser subscribed
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState({ tone: '', text: '' })
  const browserOk = pushSupported()

  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const server = await getPushStatus()
        let here = false
        if (browserOk && server.configured && server.supported) here = Boolean(await currentSubscription().catch(() => null))
        if (alive) {
          setStatus({ state: 'ready', server })
          setSubscribed(here)
        }
      } catch {
        if (alive) setStatus({ state: 'error' })
      }
    })()
    return () => {
      alive = false
    }
  }, [browserOk])

  if (status.state === 'loading') return <Skeleton className="h-40" />
  if (status.state === 'error') return null
  const { server } = status

  const turnOn = async () => {
    setBusy(true)
    setMessage({ tone: '', text: '' })
    try {
      const subscription = await subscribeThisBrowser(server.publicKey)
      await savePushSubscription(subscriptionToJson(subscription))
      setSubscribed(true)
      setMessage({ tone: 'ok', text: 'Push notifications are on for this browser.' })
    } catch (error) {
      // If the server refused, do not leave a browser subscription the server does not know about.
      await currentSubscription().then((s) => s?.unsubscribe()).catch(() => {})
      setSubscribed(false)
      setMessage({ tone: 'error', text: error.message })
    } finally {
      setBusy(false)
    }
  }

  const turnOff = async () => {
    setBusy(true)
    setMessage({ tone: '', text: '' })
    try {
      const subscription = await currentSubscription()
      if (subscription) {
        await removePushSubscription(subscription.endpoint)
        await subscription.unsubscribe()
      }
      setSubscribed(false)
      setMessage({ tone: 'ok', text: 'Push notifications are off for this browser.' })
    } catch (error) {
      setMessage({ tone: 'error', text: error.message })
    } finally {
      setBusy(false)
    }
  }

  const test = async () => {
    setBusy(true)
    setMessage({ tone: '', text: '' })
    try {
      const result = await sendTestPush()
      setMessage({ tone: result.sent > 0 ? 'ok' : 'error', text: result.sent > 0 ? 'A test notification was sent.' : 'The test could not be delivered. Try turning push off and on again.' })
    } catch (error) {
      setMessage({ tone: 'error', text: error.message })
    } finally {
      setBusy(false)
    }
  }

  let note = ''
  if (!server.configured) note = 'Push notifications are not set up on this server yet.'
  else if (!server.supported) note = 'Push notifications cannot be turned on yet: they need a database update that has not been applied.'
  else if (!browserOk) note = 'This browser does not support push notifications. In-app notifications still work.'
  else if (typeof Notification !== 'undefined' && Notification.permission === 'denied' && !subscribed) note = 'Notifications are blocked for ReadySet in this browser. You can allow them in the site settings.'
  const available = !note

  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle className="flex items-center gap-2"><BellRing className="size-4 text-brand-600" aria-hidden="true" /> Push notifications</CardTitle>
          <CardDescription>Reminders that reach this device even when ReadySet is closed. You will be asked for permission only after you click the button.</CardDescription>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {note && <p role="note" className="rounded-xl bg-canvas p-3 text-xs text-muted">{note}</p>}
        <div className="flex flex-wrap items-center gap-2">
          {subscribed ? (
            <>
              <Button variant="outline" onClick={turnOff} disabled={busy}>Turn off for this browser</Button>
              <Button variant="soft" onClick={test} disabled={busy}>Send a test</Button>
            </>
          ) : (
            <Button onClick={turnOn} disabled={busy || !available}>Turn on push notifications</Button>
          )}
        </div>
        <p className="text-xs text-muted">Each device is turned on separately. Messages are encrypted and contain only the reminder text. You can turn them off here at any time.</p>
        {message.text && (message.tone === 'error' ? <Alert>{message.text}</Alert> : <p role="status" className="text-sm text-accent-700">{message.text}</p>)}
      </CardContent>
    </Card>
  )
}
