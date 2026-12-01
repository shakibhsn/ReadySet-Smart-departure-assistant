import { apiRequest } from '@/lib/apiClient'

// Weather alert settings. `supported: false` means the server cannot save them yet (a database update is pending).
export const getWeatherAlertPreferences = async () => (await apiRequest('/users/me/weather-alert-preferences')).data.preferences
export const updateWeatherAlertPreferences = async (patch) => (await apiRequest('/users/me/weather-alert-preferences', { method: 'PATCH', body: patch })).data.preferences
