import { useEffect, useId, useRef, useState } from 'react'
import { Check, Compass, LocateFixed, Loader2, Route, Search, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useDebouncedValue } from '@/hooks/useDebouncedValue'
import { useRemoteData } from '@/hooks/useRemoteData'
import { cn } from '@/lib/utils'
import { searchLocations } from '@/services/exploreApi'
import { estimateTravelTime, getRoutingStatus } from '@/services/routingApi'

const toPlace = (r) => ({ name: r.name, area: r.area || null, latitude: r.latitude, longitude: r.longitude })

/** A small search box that returns a place WITH coordinates (the coordinates are used for this estimate only). */
function PlacePick({ label, value, onChange, allowCurrent = false }) {
  const id = useId()
  const [text, setText] = useState('')
  const [geo, setGeo] = useState({ busy: false, message: '' })
  const query = useDebouncedValue(text.trim(), 400)
  const search = useRemoteData(() => (query.length >= 2 ? searchLocations(query, { country: 'BD', count: 6 }) : null), [query])
  const results = text.trim() === query && search.data?.status === 'ok' ? search.data.results : []
  const problem = text.trim() === query && query.length >= 2 && !search.loading && (search.error || (search.data && search.data.status !== 'ok'))

  const useCurrent = () => {
    if (!navigator.geolocation) return setGeo({ busy: false, message: 'This browser cannot share a location. Search for a place instead.' })
    setGeo({ busy: true, message: '' })
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        setGeo({ busy: false, message: '' })
        onChange({ name: 'My current location', area: null, latitude: coords.latitude, longitude: coords.longitude })
      },
      () => setGeo({ busy: false, message: 'Location was not shared. Search for a place instead.' }),
      { enableHighAccuracy: false, timeout: 10_000, maximumAge: 300_000 },
    )
  }

  if (value) {
    return (
      <div>
        <span className="mb-1 block text-sm font-medium text-ink">{label}</span>
        <div className="flex min-h-11 items-center justify-between gap-2 rounded-xl border border-brand-200 bg-brand-50/50 px-3 text-sm">
          <span className="min-w-0 truncate"><strong>{value.name}</strong>{value.area ? <span className="text-muted"> · {value.area}</span> : null}</span>
          <button type="button" onClick={() => onChange(null)} aria-label={`Clear ${label.toLowerCase()}`} className="shrink-0 cursor-pointer rounded-lg p-1 text-muted hover:text-ink"><X className="size-4" /></button>
        </div>
      </div>
    )
  }

  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-sm font-medium text-ink">{label}</label>
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" aria-hidden="true" />
        <input id={id} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" placeholder="Search a place in Bangladesh" maxLength={80} className="h-11 w-full rounded-xl border border-line bg-surface pl-9 pr-3 text-sm text-ink placeholder:text-muted focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-200" />
      </div>
      {results.length > 0 && (
        <ul className="mt-1 max-h-48 overflow-y-auto rounded-xl border border-line bg-surface shadow-card" aria-label={`${label} results`}>
          {results.map((r) => (
            <li key={r.id}>
              <button type="button" onClick={() => { onChange(toPlace(r)); setText('') }} className="block w-full cursor-pointer px-3 py-2 text-left text-sm hover:bg-brand-50">
                <span className="font-medium text-ink">{r.name}</span><span className="block text-xs text-muted">{r.area}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {problem && <p role="status" className="mt-1 text-xs text-muted">Place search is unavailable right now. You can still enter the travel time yourself.</p>}
      {allowCurrent && (
        <button type="button" onClick={useCurrent} disabled={geo.busy} className="mt-1 inline-flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-brand-700 hover:underline disabled:opacity-60">
          {geo.busy ? <Loader2 className="size-3.5 animate-spin" /> : <LocateFixed className="size-3.5" />} Use my current location
        </button>
      )}
      {geo.message && <p role="status" className="mt-1 text-xs text-muted">{geo.message}</p>}
    </div>
  )
}

const km = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${m} m`)

/**
 * Optional helper in the event form: estimate the travel time between two chosen places with the server's routing
 * provider. It never fills anything on its own: "Use this time" copies the number into the travel-time field.
 * Without a configured provider it says so and the user keeps typing the time themselves.
 */
export function TravelEstimate({ onUse, destinationText }) {
  const status = useRemoteData(() => getRoutingStatus(), [])
  const [from, setFrom] = useState(null)
  const [to, setTo] = useState(null)
  const [state, setState] = useState({ busy: false, result: null, error: '', used: false })

  const latest = useRef(0) // only the newest request may update the screen (a slow, older answer is ignored)
  const configured = Boolean(status.data?.configured)
  const reset = () => { latest.current += 1; setState({ busy: false, result: null, error: '', used: false, refreshed: false }) }
  const pickFrom = (p) => { setFrom(p); reset() }
  const pickTo = (p) => { setTo(p); reset() } // a different destination makes any earlier estimate wrong

  // Automatic refresh: as soon as both places are chosen, and whenever either one changes, the route is estimated again.
  // Nothing is written to the form by this: the number only goes into the travel-time field when the user presses "Use".
  useEffect(() => {
    if (!configured || !from || !to) return undefined
    const timer = setTimeout(() => run(true), 500)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configured, from, to])

  if (status.loading && !status.data) return null
  if (!status.data?.configured) {
    return (
      <p className="flex items-start gap-2 rounded-xl bg-canvas p-3 text-xs text-muted sm:col-span-2">
        <Route className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        Travel-time estimates are not set up on this server, so enter the travel time yourself. ReadySet never guesses it.
      </p>
    )
  }

  async function run(automatic = false) {
    const mine = ++latest.current
    setState((s) => ({ busy: true, result: null, error: '', used: false, refreshed: automatic && Boolean(s.result) }))
    try {
      const result = await estimateTravelTime({ latitude: from.latitude, longitude: from.longitude }, { latitude: to.latitude, longitude: to.longitude })
      if (mine === latest.current) setState((s) => ({ busy: false, result, error: '', used: false, refreshed: s.refreshed }))
    } catch (error) {
      if (mine === latest.current) setState({ busy: false, result: null, error: error.message, used: false, refreshed: false })
    }
  }
  const { result } = state

  return (
    <fieldset className="space-y-3 rounded-xl border border-line p-4 sm:col-span-2">
      <legend className="flex items-center gap-1.5 px-1 text-sm font-semibold"><Compass className="size-4 text-brand-600" aria-hidden="true" /> Estimate the travel time (optional)</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        <PlacePick label="From" value={from} onChange={pickFrom} allowCurrent />
        <PlacePick label="To" value={to} onChange={pickTo} />
      </div>
      <Button type="button" variant="outline" size="sm" disabled={!from || !to || state.busy} onClick={() => run(false)}>
        {state.busy ? <Loader2 className="size-4 animate-spin" /> : <Route className="size-4" />} Estimate travel time
      </Button>
      {state.error && <p role="alert" className="text-sm text-rose-700">{state.error}</p>}
      {result && result.status !== 'ok' && <p role="status" className="text-sm text-muted">{result.message}</p>}
      {result?.status === 'ok' && (
        <div role="status" className="space-y-2 rounded-xl bg-brand-50/60 p-3 text-sm">
          <p><strong>About {result.durationMinutes} min</strong> by road ({km(result.distanceMeters)}).</p>
          {state.refreshed && <p className="text-xs font-medium text-brand-700">Updated for the places you changed. Press the button below to use the new time; the travel-time field was not changed.</p>}
          <p className="text-xs text-muted">Estimate from {result.provider} at typical speeds. It does not include live traffic and is not guaranteed; add a safety buffer. It updates by itself when you change a place, and does not depend on the event time.</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={state.used} onClick={() => { onUse(result.durationMinutes); setState((s) => ({ ...s, used: true })) }}>
              {state.used ? <Check className="size-4" /> : null} {state.used ? 'Travel time set' : `Use ${result.durationMinutes} min as the travel time`}
            </Button>
            {destinationText && to && <button type="button" onClick={() => destinationText(to, Boolean(status.data?.destinationPositionStorable))} className={cn('cursor-pointer text-xs font-semibold text-brand-700 hover:underline')}>Also use "{to.name}" as the destination</button>}
          </div>
        </div>
      )}
    </fieldset>
  )
}
