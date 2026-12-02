import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TravelEstimate } from '@/components/events/TravelEstimate'
import { searchLocations } from '@/services/exploreApi'
import { estimateTravelTime, getRoutingStatus } from '@/services/routingApi'

vi.mock('@/services/exploreApi', () => ({ searchLocations: vi.fn() }))
vi.mock('@/services/routingApi', () => ({ getRoutingStatus: vi.fn(), estimateTravelTime: vi.fn() }))

const place = (id, name, lat, lon) => ({ id, name, area: 'Dhaka, Bangladesh', latitude: lat, longitude: lon })
const okEstimate = { status: 'ok', provider: 'OpenRouteService', estimate: true, trafficIncluded: false, durationMinutes: 22, distanceMeters: 7421 }

beforeEach(() => {
  vi.clearAllMocks()
  getRoutingStatus.mockResolvedValue({ configured: true, provider: 'OpenRouteService' })
  searchLocations.mockImplementation(async (q) => ({ status: 'ok', results: q.startsWith('Gul') ? [place('1', 'Gulshan', 23.79, 90.41)] : [place('2', 'Motijheel', 23.73, 90.42)] }))
  estimateTravelTime.mockResolvedValue(okEstimate)
})

const pick = async (label, query, name) => {
  await userEvent.type(await screen.findByLabelText(label), query)
  await userEvent.click(await screen.findByRole('button', { name: new RegExp(name) }, { timeout: 4000 }))
}

describe('TravelEstimate', () => {
  it('without a routing provider it says so, offers no search, and never guesses', async () => {
    getRoutingStatus.mockResolvedValue({ configured: false, provider: null })
    render(<TravelEstimate onUse={vi.fn()} />)
    expect(await screen.findByText(/not set up on this server/)).toBeInTheDocument()
    expect(screen.queryByLabelText('From')).not.toBeInTheDocument()
    expect(estimateTravelTime).not.toHaveBeenCalled()
  })

  it('estimates between two chosen places, labels it an estimate without traffic, and only fills the time when the user says so', async () => {
    const onUse = vi.fn()
    render(<TravelEstimate onUse={onUse} />)
    await pick('From', 'Gul', 'Gulshan')
    await pick('To', 'Mot', 'Motijheel')
    expect(onUse).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: /Estimate travel time/ }))
    expect(await screen.findByText(/About 22 min/)).toBeInTheDocument()
    expect(estimateTravelTime).toHaveBeenCalledWith({ latitude: 23.79, longitude: 90.41 }, { latitude: 23.73, longitude: 90.42 })
    expect(screen.getByText(/does not include live traffic and is not guaranteed/)).toBeInTheDocument()
    expect(onUse).not.toHaveBeenCalled() // still nothing written to the form
    await userEvent.click(screen.getByRole('button', { name: /Use 22 min as the travel time/ }))
    expect(onUse).toHaveBeenCalledWith(22)
  })

  it('the estimate button waits for both places', async () => {
    render(<TravelEstimate onUse={vi.fn()} />)
    expect(await screen.findByRole('button', { name: /Estimate travel time/ })).toBeDisabled()
    await pick('From', 'Gul', 'Gulshan')
    expect(screen.getByRole('button', { name: /Estimate travel time/ })).toBeDisabled()
  })

  it('changing the destination removes the old estimate (it no longer applies)', async () => {
    render(<TravelEstimate onUse={vi.fn()} />)
    await pick('From', 'Gul', 'Gulshan')
    await pick('To', 'Mot', 'Motijheel')
    await userEvent.click(screen.getByRole('button', { name: /Estimate travel time/ }))
    await screen.findByText(/About 22 min/)
    await userEvent.click(screen.getByRole('button', { name: 'Clear to' }))
    expect(screen.queryByText(/About 22 min/)).not.toBeInTheDocument()
  })

  it.each([
    [{ status: 'no_route', message: 'No road route was found between these two places. Enter the travel time yourself.' }, /No road route/],
    [{ status: 'timeout', message: 'The data provider took too long to answer. Please try again.' }, /took too long/],
    [{ status: 'provider_unavailable', message: 'The data provider is not responding right now. Please try again shortly.' }, /not responding/],
  ])('shows the provider problem and offers no time to use (%#)', async (reply, text) => {
    estimateTravelTime.mockResolvedValue(reply)
    render(<TravelEstimate onUse={vi.fn()} />)
    await pick('From', 'Gul', 'Gulshan')
    await pick('To', 'Mot', 'Motijheel')
    await userEvent.click(screen.getByRole('button', { name: /Estimate travel time/ }))
    expect(await screen.findByText(text)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Use \d+ min/ })).not.toBeInTheDocument()
  })

  it('an API error is shown and nothing is filled in', async () => {
    estimateTravelTime.mockRejectedValue(new Error('Too many requests'))
    const onUse = vi.fn()
    render(<TravelEstimate onUse={onUse} />)
    await pick('From', 'Gul', 'Gulshan')
    await pick('To', 'Mot', 'Motijheel')
    await userEvent.click(screen.getByRole('button', { name: /Estimate travel time/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many requests')
    expect(onUse).not.toHaveBeenCalled()
  })

  it('asks for the browser location only when "Use my current location" is clicked', async () => {
    const getCurrentPosition = vi.fn((ok) => ok({ coords: { latitude: 23.8, longitude: 90.4 } }))
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: { getCurrentPosition } })
    render(<TravelEstimate onUse={vi.fn()} />)
    await screen.findByLabelText('From')
    expect(getCurrentPosition).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: /Use my current location/ }))
    await waitFor(() => expect(screen.getByText('My current location')).toBeInTheDocument())
    expect(getCurrentPosition).toHaveBeenCalledTimes(1)
    Reflect.deleteProperty(navigator, 'geolocation')
  })
})

describe('TravelEstimate: using the chosen place as the destination', () => {
  it('hands over the whole place (with its position) and whether the server can store a position', async () => {
    getRoutingStatus.mockResolvedValue({ configured: true, provider: 'OpenRouteService', destinationPositionStorable: true })
    const useDestination = vi.fn()
    render(<TravelEstimate onUse={vi.fn()} destinationText={useDestination} />)
    await pick('From', 'Gul', 'Gulshan')
    await pick('To', 'Mot', 'Motijheel')
    await userEvent.click(screen.getByRole('button', { name: /Estimate travel time/ }))
    await screen.findByText(/About 22 min/)
    await userEvent.click(screen.getByRole('button', { name: /Also use "Motijheel" as the destination/ }))
    expect(useDestination).toHaveBeenCalledWith(expect.objectContaining({ name: 'Motijheel', latitude: 23.73, longitude: 90.42 }), true)
  })

  it('says the position cannot be stored when the server cannot', async () => {
    getRoutingStatus.mockResolvedValue({ configured: true, provider: 'OpenRouteService', destinationPositionStorable: false })
    const useDestination = vi.fn()
    render(<TravelEstimate onUse={vi.fn()} destinationText={useDestination} />)
    await pick('From', 'Gul', 'Gulshan')
    await pick('To', 'Mot', 'Motijheel')
    await userEvent.click(screen.getByRole('button', { name: /Estimate travel time/ }))
    await screen.findByText(/About 22 min/)
    await userEvent.click(screen.getByRole('button', { name: /Also use "Motijheel" as the destination/ }))
    expect(useDestination).toHaveBeenCalledWith(expect.objectContaining({ name: 'Motijheel' }), false)
  })
})

describe('TravelEstimate: automatic refresh', () => {
  it('estimates by itself once both places are chosen, and again when a place changes, without touching the form', async () => {
    const onUse = vi.fn()
    render(<TravelEstimate onUse={onUse} />)
    await pick('From', 'Gul', 'Gulshan')
    expect(estimateTravelTime).not.toHaveBeenCalled() // one place is not enough
    await pick('To', 'Mot', 'Motijheel')
    expect(await screen.findByText(/About 22 min/, {}, { timeout: 4000 })).toBeInTheDocument()
    expect(estimateTravelTime).toHaveBeenCalledTimes(1) // no button press needed
    estimateTravelTime.mockResolvedValue({ ...okEstimate, durationMinutes: 35, distanceMeters: 11000 })
    await userEvent.click(screen.getByRole('button', { name: 'Clear to' }))
    await userEvent.type(await screen.findByLabelText('To'), 'Mot')
    await userEvent.click(await screen.findByRole('button', { name: /Motijheel/ }, { timeout: 4000 }))
    expect(await screen.findByText(/About 35 min/, {}, { timeout: 4000 })).toBeInTheDocument()
    expect(estimateTravelTime).toHaveBeenCalledTimes(2)
    expect(onUse).not.toHaveBeenCalled() // the travel-time field is only ever changed by the user pressing "Use"
  })

  it('a slow older answer never replaces a newer one', async () => {
    let releaseFirst
    estimateTravelTime.mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = () => resolve({ ...okEstimate, durationMinutes: 99 }) }))
    render(<TravelEstimate onUse={vi.fn()} />)
    await pick('From', 'Gul', 'Gulshan')
    await pick('To', 'Mot', 'Motijheel')
    await waitFor(() => expect(estimateTravelTime).toHaveBeenCalledTimes(1), { timeout: 4000 })
    await userEvent.click(screen.getByRole('button', { name: 'Clear from' })) // the pair changed: the first request is now stale
    releaseFirst()
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.queryByText(/About 99 min/)).not.toBeInTheDocument()
  })
})
