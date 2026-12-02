import { useCallback, useEffect, useState } from 'react'
import { useAuth } from '@/hooks/useAuth'
import { clearLocation, loadLocation, normalizeLocation, saveLocation, subscribeLocation } from '@/lib/weatherLocation'
import { clearWeatherLocationRequest, getWeatherLocationRequest, saveWeatherLocationRequest } from '@/services/userApi'

/**
 * The signed-in user's weather location, shared by every component on the page.
 * The server copy (user_preferences) wins when it exists, so the choice follows the user to another device; the browser's
 * localStorage copy stays as the instant/offline fallback. A choice made before the server could store it is uploaded once.
 * Every server call is best-effort: if it fails, the location still works from this browser exactly as before.
 */
export function useWeatherLocation() {
  const { user } = useAuth()
  const userId = user?.id ?? null
  const [location, setLocationState] = useState(() => loadLocation(userId))

  useEffect(() => {
    const sync = () => setLocationState(loadLocation(userId))
    sync()
    return subscribeLocation(sync)
  }, [userId])

  useEffect(() => {
    if (!userId) return undefined
    let cancelled = false
    ;(async () => {
      try {
        const remote = await getWeatherLocationRequest()
        if (cancelled || !remote?.supported) return
        const fromServer = normalizeLocation(remote.location)
        if (fromServer) {
          const local = loadLocation(userId)
          if (JSON.stringify(local) !== JSON.stringify(fromServer)) saveLocation(userId, fromServer)
        } else {
          const local = loadLocation(userId)
          if (local) await saveWeatherLocationRequest(local) // first time on the server: keep what the user already chose
        }
      } catch {
        /* offline or not signed in: the browser copy keeps working */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [userId])

  const setLocation = useCallback(
    (next) => {
      const saved = saveLocation(userId, next)
      setLocationState(saved)
      if (saved) saveWeatherLocationRequest(saved).catch(() => {})
    },
    [userId],
  )
  const clear = useCallback(() => {
    clearLocation(userId)
    setLocationState(null)
    clearWeatherLocationRequest().catch(() => {})
  }, [userId])
  return { location, setLocation, clear }
}
