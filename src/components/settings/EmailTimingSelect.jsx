import { useState } from 'react'
import { FormSelect } from '@/components/common/FormSelect'
import { useRemoteData } from '@/hooks/useRemoteData'
import { getEmailTimingRequest, updateEmailTimingRequest } from '@/services/userApi'

const label = (m) => (m === 0 ? 'At the moment itself' : m === 60 ? '1 hour before' : `${m} minutes before`)

/** "When should reminder emails be sent?" Hidden if it cannot be loaded; disabled with the reason while the server cannot save it. */
export function EmailTimingSelect() {
  const remote = useRemoteData(() => getEmailTimingRequest(), [])
  const [override, setOverride] = useState(null)
  const [state, setState] = useState({ busy: false, error: '' })
  const timing = override ?? remote.data
  if (!timing) return null

  const change = async (e) => {
    setState({ busy: true, error: '' })
    try {
      setOverride(await updateEmailTimingRequest(Number(e.target.value)))
      setState({ busy: false, error: '' })
    } catch (error) {
      setState({ busy: false, error: error.message })
    }
  }

  return (
    <div className="space-y-1">
      <FormSelect label="Send reminder emails" value={String(timing.leadMinutes)} disabled={!timing.supported || state.busy} options={timing.choices.map((m) => ({ value: String(m), label: label(m) }))} onChange={change} hint="Relative to the start of preparing, the time to leave, and the event." />
      {!timing.supported && <p className="text-xs text-muted">{timing.note}</p>}
      {state.error && <p role="alert" className="text-xs text-rose-700">{state.error}</p>}
    </div>
  )
}
