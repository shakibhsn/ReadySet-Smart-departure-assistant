import { createCache, getJson, ProviderError, unavailable } from '../explore/providerHttp.js'

/**
 * TRAVEL-TIME ESTIMATES (real routing provider; nothing is ever invented).
 *
 * Providers (ROUTING_PROVIDER):
 *   none (default)   no estimate is possible: the reply says "not_configured" and the user enters the time themselves
 *   openrouteservice OpenRouteService directions (needs ROUTING_API_KEY, sent in a header, never in the URL or logs)
 *   osrm             an OSRM server you run (ROUTING_URL). The public demo server is for demos only and is refused in production.
 *
 * An estimate is road distance at typical speeds. Neither provider here knows live traffic, so every reply says
 * `trafficIncluded: false` and `estimate: true`. Only two coordinate pairs are sent to the provider: never a user id or name.
 * Replies are cached 30 minutes per ~100 m cell pair, and identical concurrent requests share one provider call.
 */

export const ROUTING_PROVIDERS = ['none', 'openrouteservice', 'osrm']
const FRESH_MS = 30 * 60 * 1000
const TIMEOUT_MS = 6000
const ORS_URL = 'https://api.openrouteservice.org/v2/directions/driving-car'
export const PUBLIC_OSRM_HOST = 'router.project-osrm.org'
const cache = createCache({ ttlMs: FRESH_MS, max: 500 })
export const clearRoutingCache = () => cache.clear()

const cell = (p) => `${p.latitude.toFixed(3)},${p.longitude.toFixed(3)}`

/** Reads the provider settings from the environment. `configured` is false when something needed is missing. */
export function routingConfigFrom(env) {
  const provider = env.ROUTING_PROVIDER ?? 'none'
  if (provider === 'openrouteservice') return { provider, configured: Boolean(env.ROUTING_API_KEY), apiKey: env.ROUTING_API_KEY, label: 'OpenRouteService' }
  if (provider === 'osrm') return { provider, configured: Boolean(env.ROUTING_URL), url: env.ROUTING_URL?.replace(/\/+$/, ''), label: 'OSRM' }
  return { provider: 'none', configured: false, label: null }
}

/** Whether the app should offer estimates (no secrets in the reply). */
export const routingStatus = (config, extra = {}) => ({ configured: config.configured, provider: config.configured ? config.label : null, ...extra })

async function viaOpenRouteService({ origin, destination }, config, fetchFn) {
  const params = new URLSearchParams({ start: `${origin.longitude},${origin.latitude}`, end: `${destination.longitude},${destination.latitude}` })
  const body = await getJson(`${ORS_URL}?${params}`, fetchFn, { timeoutMs: TIMEOUT_MS, init: { headers: { Authorization: config.apiKey } } })
  const summary = body?.features?.[0]?.properties?.summary
  if (!summary) throw new ProviderError('failed')
  return { durationSeconds: summary.duration, distanceMeters: summary.distance }
}

async function viaOsrm({ origin, destination }, config, fetchFn) {
  const coords = `${origin.longitude},${origin.latitude};${destination.longitude},${destination.latitude}`
  const body = await getJson(`${config.url}/route/v1/driving/${coords}?overview=false`, fetchFn, { timeoutMs: TIMEOUT_MS })
  if (body?.code === 'NoRoute') return null
  const route = body?.code === 'Ok' ? body.routes?.[0] : null
  if (!route) throw new ProviderError('failed')
  return { durationSeconds: route.duration, distanceMeters: route.distance }
}

/** Returns { status: 'ok', ... } or { status: 'not_configured' | 'no_route' | 'timeout' | 'provider_unavailable', message }. */
export async function estimateTravel({ origin, destination }, config, now = new Date(), fetchFn = (...a) => globalThis.fetch(...a)) {
  if (!config.configured) return { status: 'not_configured', message: 'Travel-time estimates are not set up on this server. Enter the travel time yourself.' }
  const key = `${config.provider}:${cell(origin)}>${cell(destination)}`
  try {
    const found = await cache.memo(key, now.getTime(), async () => {
      const result = config.provider === 'openrouteservice' ? await viaOpenRouteService({ origin, destination }, config, fetchFn) : await viaOsrm({ origin, destination }, config, fetchFn)
      if (result && !(Number.isFinite(result.durationSeconds) && result.durationSeconds >= 0)) throw new ProviderError('failed')
      return { result, loadedAt: now.getTime() }
    })
    if (!found.result) return { status: 'no_route', message: 'No road route was found between these two places. Enter the travel time yourself.' }
    const { durationSeconds, distanceMeters } = found.result
    return {
      status: 'ok',
      provider: config.label,
      estimate: true,
      trafficIncluded: false,
      durationSeconds: Math.round(durationSeconds),
      durationMinutes: Math.max(1, Math.ceil(durationSeconds / 60)),
      distanceMeters: Math.round(distanceMeters),
      fetchedAt: new Date(found.loadedAt).toISOString(),
      note: 'An estimate for driving at typical speeds. It does not include live traffic and is not guaranteed.',
    }
  } catch (err) {
    return unavailable(err)
  }
}
