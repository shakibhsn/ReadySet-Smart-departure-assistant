import { apiRequest } from '@/lib/apiClient'

// Web Push. `configured`: the server has VAPID keys. `supported`: the database can store subscriptions.
export const getPushStatus = async () => (await apiRequest('/push/status')).data
export const savePushSubscription = async (subscription) => (await apiRequest('/push/subscribe', { method: 'POST', body: subscription })).data
export const removePushSubscription = async (endpoint) => (await apiRequest('/push/subscribe', { method: 'DELETE', body: { endpoint } })).data
export const sendTestPush = async () => (await apiRequest('/push/test', { method: 'POST' })).data
