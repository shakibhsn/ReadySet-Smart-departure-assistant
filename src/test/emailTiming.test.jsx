import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { EmailTimingSelect } from '@/components/settings/EmailTimingSelect'
import { getEmailTimingRequest, updateEmailTimingRequest } from '@/services/userApi'

vi.mock('@/services/userApi', () => ({ getEmailTimingRequest: vi.fn(), updateEmailTimingRequest: vi.fn() }))

const timing = { leadMinutes: 0, choices: [0, 5, 10, 15, 30, 60], supported: true }
beforeEach(() => vi.clearAllMocks())

describe('email reminder timing', () => {
  it('saves a new timing', async () => {
    getEmailTimingRequest.mockResolvedValue(timing)
    updateEmailTimingRequest.mockResolvedValue({ ...timing, leadMinutes: 15 })
    render(<EmailTimingSelect />)
    await userEvent.selectOptions(await screen.findByLabelText('Send reminder emails'), '15')
    expect(updateEmailTimingRequest).toHaveBeenCalledWith(15)
    expect(await screen.findByLabelText('Send reminder emails')).toHaveValue('15')
  })
  it('while the server cannot save it, the choice is disabled and the reason is shown', async () => {
    getEmailTimingRequest.mockResolvedValue({ ...timing, supported: false, note: 'Choosing when reminder emails are sent needs a database update that has not been applied yet.' })
    render(<EmailTimingSelect />)
    expect(await screen.findByLabelText('Send reminder emails')).toBeDisabled()
    expect(screen.getByText(/needs a database update/)).toBeInTheDocument()
  })
  it('shows a failed save and keeps the old value', async () => {
    getEmailTimingRequest.mockResolvedValue(timing)
    updateEmailTimingRequest.mockRejectedValue(new Error('Could not save'))
    render(<EmailTimingSelect />)
    await userEvent.selectOptions(await screen.findByLabelText('Send reminder emails'), '30')
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save')
    expect(screen.getByLabelText('Send reminder emails')).toHaveValue('0')
  })
  it('renders nothing when the timing cannot be loaded', async () => {
    getEmailTimingRequest.mockRejectedValue(new Error('down'))
    const { container } = render(<EmailTimingSelect />)
    await new Promise((r) => setTimeout(r, 50))
    expect(container).toBeEmptyDOMElement()
  })
})
