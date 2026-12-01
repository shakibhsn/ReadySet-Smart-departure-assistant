import { useState } from 'react'
import { CloudRain } from 'lucide-react'
import { Alert } from '@/components/common/Alert'
import { FormSelect } from '@/components/common/FormSelect'
import { Skeleton } from '@/components/common/LoadingSkeleton'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Switch } from '@/components/ui/switch'
import { useRemoteData } from '@/hooks/useRemoteData'
import { getWeatherAlertPreferences, updateWeatherAlertPreferences } from '@/services/weatherAlertApi'

const leadLabel = (m) => (m >= 60 ? `${m / 60} hour${m === 60 ? '' : 's'} before` : `${m} minutes before`)

/**
 * Settings for the weather-aware departure alerts. Hidden if the settings cannot be loaded at all; when the server
 * cannot save them yet the controls are shown disabled with the reason, never as if a change had been saved.
 */
export function WeatherAlertPreferencesCard() {
  const remote = useRemoteData(() => getWeatherAlertPreferences(), [])
  const [override, setOverride] = useState(null)
  const [state, setState] = useState({ busy: false, error: '' })
  const prefs = override ?? remote.data

  if (remote.loading && !remote.data) return <Skeleton className="h-40" />
  if (!prefs) return null

  const save = async (patch) => {
    setState({ busy: true, error: '' })
    try {
      setOverride(await updateWeatherAlertPreferences(patch))
      setState({ busy: false, error: '' })
    } catch (error) {
      setState({ busy: false, error: error.message })
    }
  }
  const locked = !prefs.supported || state.busy

  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle className="flex items-center gap-2"><CloudRain className="size-4 text-brand-600" aria-hidden="true" /> Weather alerts</CardTitle>
          <CardDescription>Before you leave, ReadySet checks the forecast for your destination and tells you if rain or severe weather looks likely.</CardDescription>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {!prefs.supported && <p className="rounded-xl bg-canvas p-3 text-xs text-muted">{prefs.note}</p>}
        {prefs.supported && !prefs.destinationCoordinatesSupported && <p className="rounded-xl bg-canvas p-3 text-xs text-muted">Alerts also need a destination with a map position, which cannot be stored yet. Until then no weather alert is sent.</p>}
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-sm font-semibold text-ink">Send weather alerts</p>
            <p className="text-xs text-muted">Uses the same forecast service as the rest of ReadySet. A stale or missing forecast never produces an alert.</p>
          </div>
          <Switch checked={prefs.enabled} label="Send weather alerts" className={locked ? 'cursor-not-allowed opacity-60' : undefined} onCheckedChange={(enabled) => { if (!locked) save({ enabled }) }} />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <FormSelect label="Alert when rain chance is at least" disabled={locked || !prefs.enabled} value={String(prefs.rainThresholdPercent)} options={prefs.rainThresholdChoices.map((v) => ({ value: String(v), label: `${v}%` }))} onChange={(e) => save({ rainThresholdPercent: Number(e.target.value) })} />
          <FormSelect label="Send the alert" disabled={locked || !prefs.enabled} value={String(prefs.leadMinutes)} options={prefs.leadMinuteChoices.map((v) => ({ value: String(v), label: leadLabel(v) }))} onChange={(e) => save({ leadMinutes: Number(e.target.value) })} hint="Before the time you should leave." />
        </div>
        <p className="text-xs text-muted">Forecasts can change and are not guaranteed. Each alert shows which hour it is for and when the forecast was loaded.</p>
        {state.error && <Alert>{state.error}</Alert>}
      </CardContent>
    </Card>
  )
}
