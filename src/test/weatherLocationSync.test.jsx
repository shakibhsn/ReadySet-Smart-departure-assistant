import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { useWeatherLocation } from '@/hooks/useWeatherLocation'
import { loadLocation, saveLocation } from '@/lib/weatherLocation'
import { clearWeatherLocationRequest, getWeatherLocationRequest, saveWeatherLocationRequest } from '@/services/userApi'

vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 'user-1' } }) }))
vi.mock('@/services/userApi', () => ({ getWeatherLocationRequest: vi.fn(), saveWeatherLocationRequest: vi.fn(), clearWeatherLocationRequest: vi.fn() }))

const gulshan = { name: 'Gulshan', area: 'Dhaka, Bangladesh', latitude: 23.79, longitude: 90.41, country: 'Bangladesh', source: 'search' }
const motijheel = { name: 'Motijheel', area: null, latitude: 23.73, longitude: 90.42, country: null, source: 'search' }

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
  getWeatherLocationRequest.mockResolvedValue({ supported: true, location: null })
  saveWeatherLocationRequest.mockResolvedValue({ supported: true, location: gulshan })
  clearWeatherLocationRequest.mockResolvedValue({ supported: true, location: null })
})

describe('useWeatherLocation: server copy + browser fallback', () => {
  it('uses the location stored on the server (another device) and keeps a copy in this browser', async () => {
    getWeatherLocationRequest.mockResolvedValue({ supported: true, location: motijheel })
    const { result } = renderHook(() => useWeatherLocation())
    expect(result.current.location).toBeNull()
    await waitFor(() => expect(result.current.location?.name).toBe('Motijheel'))
    expect(loadLocation('user-1')?.name).toBe('Motijheel')
    expect(saveWeatherLocationRequest).not.toHaveBeenCalled() // nothing is sent back when the server already has it
  })

  it('the server value wins over an older choice in this browser', async () => {
    saveLocation('user-1', gulshan)
    getWeatherLocationRequest.mockResolvedValue({ supported: true, location: motijheel })
    const { result } = renderHook(() => useWeatherLocation())
    expect(result.current.location?.name).toBe('Gulshan') // instant, from the browser
    await waitFor(() => expect(result.current.location?.name).toBe('Motijheel'))
  })

  it('a choice made before the server could store it is uploaded once', async () => {
    saveLocation('user-1', gulshan)
    renderHook(() => useWeatherLocation())
    await waitFor(() => expect(saveWeatherLocationRequest).toHaveBeenCalledTimes(1))
    expect(saveWeatherLocationRequest).toHaveBeenCalledWith(expect.objectContaining({ name: 'Gulshan', latitude: 23.79 }))
  })

  it('choosing a place saves it in this browser and on the server; clearing removes both', async () => {
    const { result } = renderHook(() => useWeatherLocation())
    await waitFor(() => expect(getWeatherLocationRequest).toHaveBeenCalled())
    act(() => result.current.setLocation(gulshan))
    expect(result.current.location?.name).toBe('Gulshan')
    expect(loadLocation('user-1')?.name).toBe('Gulshan')
    await waitFor(() => expect(saveWeatherLocationRequest).toHaveBeenCalledWith(expect.objectContaining({ name: 'Gulshan' })))
    act(() => result.current.clear())
    expect(result.current.location).toBeNull()
    expect(loadLocation('user-1')).toBeNull()
    await waitFor(() => expect(clearWeatherLocationRequest).toHaveBeenCalledTimes(1))
  })

  it('does nothing on the server when it cannot store the location (database not updated)', async () => {
    saveLocation('user-1', gulshan)
    getWeatherLocationRequest.mockResolvedValue({ supported: false, location: null })
    const { result } = renderHook(() => useWeatherLocation())
    await waitFor(() => expect(getWeatherLocationRequest).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 30))
    expect(saveWeatherLocationRequest).not.toHaveBeenCalled()
    expect(result.current.location?.name).toBe('Gulshan') // the browser copy keeps working
  })

  it('every server failure is swallowed: the location still works from this browser', async () => {
    getWeatherLocationRequest.mockRejectedValue(new Error('offline'))
    saveWeatherLocationRequest.mockRejectedValue(new Error('offline'))
    clearWeatherLocationRequest.mockRejectedValue(new Error('offline'))
    const { result } = renderHook(() => useWeatherLocation())
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    act(() => result.current.setLocation(gulshan))
    expect(result.current.location?.name).toBe('Gulshan')
    act(() => result.current.clear())
    expect(result.current.location).toBeNull()
  })

  it('ignores a malformed location coming from the server', async () => {
    getWeatherLocationRequest.mockResolvedValue({ supported: true, location: { name: 'x', latitude: 'north', longitude: 1 } })
    const { result } = renderHook(() => useWeatherLocation())
    await waitFor(() => expect(getWeatherLocationRequest).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 30))
    expect(result.current.location).toBeNull()
  })
})
