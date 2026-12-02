// Real-browser checks for the weather alert settings and notifications against a PRODUCTION build, the TEST database API
// and the real providers. Edge in headless mode through the DevTools protocol; no extra dependencies.
// usage: node weather-alert-browser-check.mjs <outputDir> [apiBase] [appBase] [edgePath]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const OUT = process.argv[2]
const API = process.argv[3] ?? `http://localhost:${process.env.E2E_API_PORT ?? 4111}/api`
const APP = process.argv[4] ?? 'http://localhost:4173'
const EDGE = process.argv[5] ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const PORT = 9339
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
  const patches = []
  cdp.on((m) => { if (m.method === 'Network.requestWillBeSent' && m.params.request.method === 'PATCH') patches.push(m.params.request.url) })
  const email = `wa-${Date.now()}@readyset.test`
  const reg = await api('/auth/register', { method: 'POST', body: { name: 'Weather Tester', email, password: 'Sup3rSecret!', confirmPassword: 'Sup3rSecret!' } })
  const token = reg.body.data.token
  await viewport(1280, 1000)
  await goto(`${APP}/login`, 800)
  await evalJs(`sessionStorage.setItem('readyset.token', ${JSON.stringify(token)}); localStorage.setItem('readyset.theme', 'light'); true`)
  await goto(`${APP}/settings`, 2500)
  check('the Weather alerts card is on the Settings page', await waitFor(`document.body.innerText.includes('Weather alerts')`, 10000))
  const t = await text()
  check('it says what the alerts do and that forecasts are not guaranteed', /forecast for your destination/.test(t) && /not guaranteed/.test(t))
  const prefs = (await api('/users/me/weather-alert-preferences', { token })).body.data.preferences
  if (prefs.supported) note('weather alert settings are stored', 'supported by this database')
  else check('while the database update is pending the card says so (no fake "saved")', /need a database update that has not been applied/.test(t))
  await evalJs(`document.querySelector('button[role=switch][aria-label="Send weather alerts"]')?.click(); true`)
  await sleep(800)
  check('clicking the switch while unsupported sends no change to the server', prefs.supported || patches.length === 0, JSON.stringify(patches))
  check('the real API reports the defaults (60 %, 2 hours) and refuses changes with 409', prefs.supported || ((await api('/users/me/weather-alert-preferences', { method: 'PATCH', token, body: { leadMinutes: 60 } })).status === 409 && prefs.rainThresholdPercent === 60 && prefs.leadMinutes === 120))
  if (prefs.supported) {
    // the real save path: change settings through the UI, check PostgreSQL via the API, then reload and see them again
    const setSelect = (label, value) => evalJs(`(() => { const l = [...document.querySelectorAll('label')].find((x) => x.innerText.trim().startsWith(${JSON.stringify(label)})); const i = l?.querySelector('select') ?? document.getElementById(l?.htmlFor); if (!i) return false; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
    check('Settings: the card is editable (not locked) when the database supports it', !/need a database update that has not been applied/.test(t))
    // the generic click above already switched alerts off; switch them on again so the selects are enabled, edit them, then switch off
    await evalJs(`document.querySelector('button[role=switch][aria-label="Send weather alerts"]')?.click(); true`); await sleep(1500)
    await setSelect('Alert when rain chance is at least', '80'); await sleep(1200)
    await setSelect('Send the alert', '60'); await sleep(1200)
    await evalJs(`document.querySelector('button[role=switch][aria-label="Send weather alerts"]')?.click(); true`); await sleep(1500)
    let saved = (await api('/users/me/weather-alert-preferences', { token })).body.data.preferences
    check('Settings: changes made in the browser are stored in PostgreSQL', saved.enabled === false && saved.rainThresholdPercent === 80 && saved.leadMinutes === 60, JSON.stringify([saved.enabled, saved.rainThresholdPercent, saved.leadMinutes]))
    await goto(`${APP}/settings`, 2500)
    await waitFor(`document.body.innerText.includes('Weather alerts')`, 10000)
    const sw = await evalJs(`document.querySelector('button[role=switch][aria-label="Send weather alerts"]')?.getAttribute('aria-checked')`)
    check('Settings: after a reload the browser shows the stored values', sw === 'false', 'switch aria-checked=' + sw)
    await evalJs(`document.querySelector('button[role=switch][aria-label="Send weather alerts"]')?.click(); true`); await sleep(1500)
    saved = (await api('/users/me/weather-alert-preferences', { token })).body.data.preferences
    check('Settings: switching alerts back on is stored too', saved.enabled === true)
  }
  check('invalid values are rejected (400)', (await api('/users/me/weather-alert-preferences', { method: 'PATCH', token, body: { rainThresholdPercent: 55 } })).status === 400)
  await evalJs(`document.querySelector('button[role=switch][aria-label="Send weather alerts"]')?.scrollIntoView({ block: 'center' }); true`)
  await sleep(400)
  await shot('weather-alerts-01-settings')
  await goto(`${APP}/notifications`, 2000)
  check('the Notifications page filter offers a Weather category', await evalJs(`/Weather/.test(document.body.innerText) || !!document.querySelector('select option[value=weather]')`))
  await shot('weather-alerts-02-notifications')
  await viewport(390, 844, true)
  await goto(`${APP}/settings`, 2500)
  check('Settings with the weather card fits a phone screen', await noOverflow())
  await shot('weather-alerts-03-mobile')
} catch (error) {
  check('check script completed', false, error.message)
} finally {
  fs.writeFileSync(path.join(OUT, 'weather-alerts-results.json'), JSON.stringify(results, null, 2))
  const failed = results.filter((r) => r.ok === false).length
  console.log(`\n${results.filter((r) => r.ok).length} passed, ${failed} failed, ${results.filter((r) => r.ok === null).length} notes`)
  proc.kill()
  process.exitCode = failed ? 1 : 0
}
