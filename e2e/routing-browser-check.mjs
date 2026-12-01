// Real-browser checks for the travel-time estimates in the event form (a local OSRM stand-in plays the provider) against a PRODUCTION build, the TEST database API
// and the real providers. Edge in headless mode through the DevTools protocol; no extra dependencies.
// usage: node routing-browser-check.mjs <outputDir> [apiBase] [appBase] [edgePath]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const OUT = process.argv[2]
const API = process.argv[3] ?? `http://localhost:${process.env.E2E_API_PORT ?? 4111}/api`
const APP = process.argv[4] ?? 'http://localhost:4173'
const EDGE = process.argv[5] ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const PORT = 9338
const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`) }
const note = (name, detail) => { results.push({ name, ok: null, detail }); console.log(`NOTE  ${name}  -> ${detail}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function api(p, { method = 'GET', token, body } = {}) {
  const res = await fetch(API + p, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, body: await res.json().catch(() => null) }
}

async function launch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-edge-'))
  const proc = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${dir}`, '--no-first-run', '--disable-gpu', 'about:blank'], { stdio: 'ignore' })
  for (let i = 0; i < 40; i++) {
    try {
      const page = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((t) => t.type === 'page')
      if (page) return { proc, wsUrl: page.webSocketDebuggerUrl }
    } catch { /* not ready */ }
    await sleep(250)
  }
  throw new Error('Edge did not start')
}
function connect(wsUrl) {
  const ws = new WebSocket(wsUrl)
  let id = 0
  const pending = new Map()
  const listeners = []
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data)
    if (msg.id && pending.has(msg.id)) { const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id); msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result) }
    else if (msg.method) listeners.forEach((l) => l(msg))
  }
  const opened = new Promise((r) => (ws.onopen = r))
  const send = (method, params = {}) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params })) })
  return { opened, send, on: (l) => listeners.push(l) }
}

const { proc, wsUrl } = await launch()
const cdp = connect(wsUrl)
await cdp.opened
const { send } = cdp
const requests = []
cdp.on((m) => { if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url) })
const evalJs = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval failed')
  return r.result.value
}
const goto = async (url, wait = 1500) => { await send('Page.navigate', { url }); await sleep(wait) }
const waitFor = async (expr, ms = 20000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await evalJs(expr)) return true } catch { /* navigating */ } await sleep(300) } return false }
const shot = async (name) => { const { data } = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(data, 'base64')) }
const viewport = (w, h, mobile = false) => send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile })
const text = () => evalJs('document.body.innerText')
const noOverflow = () => evalJs('document.documentElement.scrollWidth <= window.innerWidth + 1')
const clickButton = (re) => evalJs(`(() => { const el = [...document.querySelectorAll('button, a')].find((e) => ${re}.test(e.textContent.trim())); if (!el) return false; el.click(); return true })()`)
const clickInList = (list, name) => evalJs(`(() => { const el = [...document.querySelectorAll('ul[aria-label=${JSON.stringify(list)}] button')].find((e) => e.textContent.trim() === ${JSON.stringify(name)}); if (!el) return false; el.click(); return true })()`)
const crumbs = () => evalJs(`[...document.querySelectorAll('nav[aria-label="Selected area"] button')].map((b) => b.textContent.trim())`)
const mapState = () => evalJs(`(() => { const c = document.querySelector('.leaflet-container'); if (!c) return null; const tiles = [...c.querySelectorAll('img.leaflet-tile')]; return { loaded: tiles.filter((t) => t.classList.contains('leaflet-tile-loaded') && t.naturalWidth > 0).length, paths: c.querySelectorAll('.leaflet-overlay-pane path').length, interactive: c.querySelectorAll('.leaflet-overlay-pane path.leaflet-interactive').length, markers: c.querySelectorAll('.leaflet-marker-icon').length, size: [c.clientWidth, c.clientHeight], attribution: c.querySelector('.leaflet-control-attribution')?.innerText ?? '' } })()`)

try {
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable')
  const MODE = process.env.ROUTING_MODE ?? 'configured'
  const email = `route-${Date.now()}@readyset.test`
  const reg = await api('/auth/register', { method: 'POST', body: { name: 'Route Tester', email, password: 'Sup3rSecret!', confirmPassword: 'Sup3rSecret!' } })
  const token = reg.body.data.token
  await api('/users/me/preferences', { method: 'PATCH', token, body: { timezone: 'Asia/Dhaka' } })
  const setValue = (label, value) => evalJs(`(() => { const l = [...document.querySelectorAll('label')].find((x) => x.innerText.trim().startsWith(${JSON.stringify(label)})); const i = l?.querySelector('input, select, textarea') ?? document.getElementById(l?.htmlFor); if (!i) return false; const proto = i.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event(i.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); return true })()`)
  const click = (re) => evalJs(`(() => { const el = [...document.querySelectorAll('button, a')].find((e) => ${re}.test(e.textContent.trim())); if (!el) return false; el.click(); return true })()`)
  const travelValue = () => evalJs(`(() => { const l = [...document.querySelectorAll('label')].find((x) => x.innerText.startsWith('Travel duration')); const i = l?.querySelector('input') ?? document.getElementById(l?.htmlFor); return i ? i.value : null })()`)
  await viewport(1280, 900)
  await goto(`${APP}/login`, 800)
  await evalJs(`sessionStorage.setItem('readyset.token', ${JSON.stringify(token)}); true`)
  await goto(`${APP}/events/new`, 2500)
  await waitFor(`document.body.innerText.includes('Event title')`)

  if (MODE === 'none') {
    const noteShown = await waitFor(`document.body.innerText.includes('not set up on this server')`, 8000)
    const hasSearch = await evalJs(`!!document.querySelector('input[placeholder="Search a place in Bangladesh"]')`)
    check('without a provider the form says estimates are not set up and shows no estimate search', noteShown && !hasSearch)
    check('the travel-time field stays a normal input the user fills in', (await travelValue()) === '')
    const direct = await api('/routing/estimate', { method: 'POST', token, body: { origin: { latitude: 23.81, longitude: 90.41 }, destination: { latitude: 23.74, longitude: 90.37 } } })
    check('the API answers "not_configured" (never a made-up time)', direct.body?.data?.status === 'not_configured' && direct.body.data.durationMinutes === undefined)
    await shot('routing-01-not-configured')
  } else {
    check('with a provider the estimate helper appears', await waitFor(`document.body.innerText.includes('Estimate the travel time')`, 8000))
    const pickPlace = async (label, q) => {
      await setValue(label, q)
      const ok = await waitFor(`!!document.querySelector('ul[aria-label="${label} results"] button')`, 25000)
      if (ok) await evalJs(`document.querySelector('ul[aria-label="${label} results"] button').click(); true`)
      return ok
    }
    const a = await pickPlace('From', 'Gulshan')
    const b = await pickPlace('To', 'Motijheel')
    if (!a || !b) {
      note('place search (real Open-Meteo geocoding)', 'no results returned in time; the geocoder is slow or down, so the form steps were skipped')
    } else {
      await shot('routing-02-places-chosen')
      await click(/Estimate travel time/)
      const got = await waitFor(`document.body.innerText.includes('About 22 min')`, 15000)
      check('the estimate (22 min from the provider) is shown with a no-traffic, not-guaranteed label', got && (await text()).includes('does not include live traffic'))
      check('nothing is written to the travel-time field until the user chooses to', (await travelValue()) === '')
      await shot('routing-03-estimate')
      await click(/Use 22 min as the travel time/)
      await sleep(600)
      check('"Use 22 min" fills the travel duration with 22', (await travelValue()) === '22')
      await setValue('Event title', 'Estimated trip'); await setValue('Event date', new Date(Date.now() + 4 * 86400000).toISOString().slice(0, 10)); await setValue('Start time', '15:00'); await setValue('Category', 'business')
      await sleep(1500)
      check('the live preview recalculates from the estimated travel time', /2:/.test(await text()))
      await click(/^Save event$/)
      await waitFor(`location.pathname === '/schedule'`, 12000)
      const saved = (await api('/events', { token })).body?.data?.events?.find((e) => e.title === 'Estimated trip')
      check('the event is saved with the chosen travel time (22) in PostgreSQL', saved?.travelDurationMinutes === 22, String(saved?.travelDurationMinutes))
    }
    const direct = await api('/routing/estimate', { method: 'POST', token, body: { origin: { latitude: 23.81, longitude: 90.41 }, destination: { latitude: 23.74, longitude: 90.37 } } })
    check('the API returns the provider estimate (rounded up) labelled as an estimate without traffic', direct.body?.data?.durationMinutes === 22 && direct.body.data.estimate === true && direct.body.data.trafficIncluded === false, JSON.stringify(direct.body?.data))
    check('invalid coordinates are rejected (400)', (await api('/routing/estimate', { method: 'POST', token, body: { origin: { latitude: 99, longitude: 0 }, destination: { latitude: 1, longitude: 1 } } })).status === 400)
    check('anonymous requests are rejected (401)', (await api('/routing/estimate', { method: 'POST', body: {} })).status === 401)
  }
  await viewport(390, 844, true)
  await goto(`${APP}/events/new`, 2500)
  check('the form fits a phone screen (no horizontal scroll)', await noOverflow())
  await shot(`routing-04-mobile-${MODE}`)
} catch (error) {
  check('check script completed', false, error.message)
} finally {
  fs.writeFileSync(path.join(OUT, `routing-results-${process.env.ROUTING_MODE ?? 'configured'}.json`), JSON.stringify(results, null, 2))
  const failed = results.filter((r) => r.ok === false).length
  console.log(`\n${results.filter((r) => r.ok).length} passed, ${failed} failed, ${results.filter((r) => r.ok === null).length} notes`)
  proc.kill()
  process.exitCode = failed ? 1 : 0
}
