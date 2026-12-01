import { apiRequest } from '@/lib/apiClient'

// Travel-time estimates. A provider problem comes back as a normal reply with a `status`; only coordinates are sent.
export const getRoutingStatus = async () => (await apiRequest('/routing/status')).data
export const estimateTravelTime = async (origin, destination) =>
  (await apiRequest('/routing/estimate', { method: 'POST', body: { origin, destination } })).data
