import { apiRequest } from '@/lib/apiClient'

export const updateProfileRequest = (data) => apiRequest('/users/me', { method: 'PATCH', body: data })
export const updatePreferencesRequest = (data) => apiRequest('/users/me/preferences', { method: 'PATCH', body: data })

export const getEmailPreferencesRequest = async () => (await apiRequest('/users/me/email-preferences')).data.preferences
export const updateEmailPreferencesRequest = async (data) =>
  (await apiRequest('/users/me/email-preferences', { method: 'PATCH', body: data })).data.preferences

/** Starts an email change. The address only changes after the NEW address confirms the emailed link. */
export const requestEmailChangeRequest = (newEmail, password) =>
  apiRequest('/users/me/email-change', { method: 'POST', body: { newEmail, password } })

// When reminder emails are sent (separate from the on/off switches above). `supported: false` = a database update is pending.
export const getEmailTimingRequest = async () => (await apiRequest('/users/me/email-reminder-timing')).data.timing
export const updateEmailTimingRequest = async (leadMinutes) => (await apiRequest('/users/me/email-reminder-timing', { method: 'PATCH', body: { leadMinutes } })).data.timing

// The weather location, kept per user on the server so it follows them across devices. `supported: false` = nothing can be stored there.
export const getWeatherLocationRequest = async () => (await apiRequest('/users/me/weather-location')).data
export const saveWeatherLocationRequest = async (location) => (await apiRequest('/users/me/weather-location', { method: 'PUT', body: location })).data
export const clearWeatherLocationRequest = async () => (await apiRequest('/users/me/weather-location', { method: 'DELETE' })).data
