import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { NotificationCard } from '@/components/notifications/NotificationCard'
import { WeatherAlertPreferencesCard } from '@/components/settings/WeatherAlertPreferencesCard'
import { getWeatherAlertPreferences, updateWeatherAlertPreferences } from '@/services/weatherAlertApi'

vi.mock('@/services/weatherAlertApi', () => ({ getWeatherAlertPreferences: vi.fn(), updateWeatherAlertPreferences: vi.fn() }))

const base = { enabled: true, rainThresholdPercent: 60, leadMinutes: 120, rainThresholdChoices: [30, 40, 50, 60, 70, 80, 90], leadMinuteChoices: [30, 60, 120, 180], destinationCoordinatesSupported: true }
const supported = { ...base, supported: true }
const unsupported = { ...base, supported: false, destinationCoordinatesSupported: false, note: 'Weather alert settings cannot be saved yet: they need a database update that has not been applied. The defaults shown apply.' }

beforeEach(() => vi.clearAllMocks())

describe('Weather alert settings', () => {
  it('while the server cannot save them, explains why and never pretends a change was saved', async () => {
    getWeatherAlertPreferences.mockResolvedValue(unsupported)
    render(<WeatherAlertPreferencesCard />)
    expect(await screen.findByText(/need a database update that has not been applied/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('switch', { name: 'Send weather alerts' }))
    expect(updateWeatherAlertPreferences).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Alert when rain chance is at least')).toBeDisabled()
  })

  it('saves the rain threshold, the lead time and the on/off switch', async () => {
    getWeatherAlertPreferences.mockResolvedValue(supported)
    updateWeatherAlertPreferences.mockImplementation(async (patch) => ({ ...supported, ...patch }))
    render(<WeatherAlertPreferencesCard />)
    await userEvent.selectOptions(await screen.findByLabelText('Alert when rain chance is at least'), '80')
    expect(updateWeatherAlertPreferences).toHaveBeenLastCalledWith({ rainThresholdPercent: 80 })
    await userEvent.selectOptions(screen.getByLabelText('Send the alert'), '60')
    expect(updateWeatherAlertPreferences).toHaveBeenLastCalledWith({ leadMinutes: 60 })
    await userEvent.click(screen.getByRole('switch', { name: 'Send weather alerts' }))
    expect(updateWeatherAlertPreferences).toHaveBeenLastCalledWith({ enabled: false })
    expect(await screen.findByLabelText('Alert when rain chance is at least')).toBeDisabled() // off: the details are inactive
  })

  it('shows the server\'s error when a save fails and keeps the old value', async () => {
    getWeatherAlertPreferences.mockResolvedValue(supported)
    updateWeatherAlertPreferences.mockRejectedValue(new Error('Could not save'))
    render(<WeatherAlertPreferencesCard />)
    await userEvent.selectOptions(await screen.findByLabelText('Alert when rain chance is at least'), '80')
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save')
    expect(screen.getByLabelText('Alert when rain chance is at least')).toHaveValue('60')
  })

  it('says that no alert is sent while destinations have no stored position', async () => {
    getWeatherAlertPreferences.mockResolvedValue({ ...supported, destinationCoordinatesSupported: false })
    render(<WeatherAlertPreferencesCard />)
    expect(await screen.findByText(/no weather alert is sent/)).toBeInTheDocument()
  })

  it('states that forecasts are not guaranteed', async () => {
    getWeatherAlertPreferences.mockResolvedValue(supported)
    render(<WeatherAlertPreferencesCard />)
    expect(await screen.findByText(/not guaranteed/)).toBeInTheDocument()
  })

  it('renders nothing if the settings cannot be loaded', async () => {
    getWeatherAlertPreferences.mockRejectedValue(new Error('down'))
    const { container } = render(<WeatherAlertPreferencesCard />)
    await new Promise((r) => setTimeout(r, 50))
    expect(container).toBeEmptyDOMElement()
  })
})

describe('weather notifications', () => {
  it('are labelled "Weather" with their own icon and the high-priority badge', () => {
    render(
      <MemoryRouter>
        <ul>
          <NotificationCard
            notification={{ id: 'n1', category: 'weather', priority: 'high', title: 'Rain is likely on your trip', body: 'A 80% chance of rain is forecast.', read: false, createdAt: new Date().toISOString(), eventId: null }}
            onMarkRead={() => {}} onDelete={() => {}} onSnooze={() => {}} onUnsnooze={() => {}}
          />
        </ul>
      </MemoryRouter>,
    )
    expect(screen.getByText('Rain is likely on your trip')).toBeInTheDocument()
    expect(screen.getByText(/Weather/)).toBeInTheDocument()
    expect(screen.getByText(/high/i)).toBeInTheDocument()
  })
})
