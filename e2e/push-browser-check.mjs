// Real-browser checks for the push notifications: settings card and the service worker push handler against a PRODUCTION build, the TEST database API
// and the real providers. Edge in headless mode through the DevTools protocol; no extra dependencies.
// usage: node push-browser-check.mjs <outputDir> [apiBase] [appBase] [edgePath]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const OUT = process.argv[2]
const API = process.argv[3] ?? `http://localhost:${process.env.E2E_API_PORT ?? 4111}/api`
const APP = process.argv[4] ?? 'http://localhost:4173'
const EDGE = process.argv[5] ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const PORT = 9341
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
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable'); await send('ServiceWorker.enable')
  const regs = new Map()
  cdp.on((m) => { if (m.method === 'ServiceWorker.workerRegistrationUpdated') for (const r of m.params.registrations) regs.set(r.scopeURL, r.registrationId) })
  const email = `push-${Date.now()}@readyset.test`
  const reg = await api('/auth/register', { method: 'POST', body: { name: 'Push Tester', email, password: 'Sup3rSecret!', confirmPassword: 'Sup3rSecret!' } })
  const token = reg.body.data.token
  await viewport(1280, 1000)
  await goto(`${APP}/login`, 800)
  await evalJs(`sessionStorage.setItem('readyset.token', ${JSON.stringify(token)}); localStorage.setItem('readyset.theme', 'light'); true`)
  await goto(`${APP}/settings`, 3000)
  check('the Push notifications card is on the Settings page', await waitFor(`document.body.innerText.includes('Push notifications')`, 10000))
  const t = await text()
  check('with no VAPID keys on the server the card says push is not set up and the button is disabled', /not set up on this server yet/.test(t) && (await evalJs(`[...document.querySelectorAll('button')].find((b) => /Turn on push notifications/.test(b.textContent))?.disabled === true`)))
  check('the page never asked for notification permission on load (still "default")', (await evalJs(`Notification.permission`)) === 'default')
  const status = (await api('/push/status', { token })).body.data
  check('the API reports push as not configured and exposes no key', status.configured === false && status.publicKey === null)
  const sub = await api('/push/subscribe', { method: 'POST', token, body: { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: { p256dh: 'abcdefghij', auth: 'abcdefghij' } } })
  check('subscribing is refused with 503 while push is not configured', sub.status === 503)
  check('anonymous push requests are refused (401)', (await api('/push/status')).status === 401)
  await shot('push-01-settings')

  // ---- the service worker's push handler, driven through the browser's own push delivery ----
  await send('Browser.grantPermissions', { origin: APP, permissions: ['notifications'] })
  await evalJs(`navigator.serviceWorker.ready.then(() => true)`)
  await goto(`${APP}/settings`, 2500)
  await waitFor(`!!navigator.serviceWorker.controller || true`)
  let registrationId = regs.get(`${APP}/`)
  for (let i = 0; i < 20 && !registrationId; i++) { await sleep(300); registrationId = regs.get(`${APP}/`) }
  check('the service worker registration is available', Boolean(registrationId), String(registrationId))
  const deliver = async (data) => { await send('ServiceWorker.deliverPushMessage', { origin: APP, registrationId, data }); await sleep(900) }
  const shown = () => evalJs(`navigator.serviceWorker.ready.then((r) => r.getNotifications()).then((list) => list.map((n) => ({ title: n.title, body: n.body, tag: n.tag, url: n.data?.url })))`)
  if (registrationId) {
    await deliver(JSON.stringify({ title: 'Time to leave', body: 'Client meeting: leave now to arrive by 9:50 AM.', url: '/events/abc', tag: 'n:abc:departure_now' }))
    let list = await shown()
    check('a pushed message shows a system notification with its title, text and target page', list.length === 1 && list[0].title === 'Time to leave' && /leave now/.test(list[0].body) && list[0].url === '/events/abc', JSON.stringify(list))
    await deliver(JSON.stringify({ title: 'Time to leave', body: 'again', url: '/events/abc', tag: 'n:abc:departure_now' }))
    list = await shown()
    check('the same reminder (same tag) replaces the notification instead of showing it twice', list.length === 1, String(list.length))
    await deliver('this is not json')
    list = await shown()
    check('a malformed push still shows a harmless default notification instead of crashing the worker', list.some((n) => n.title === 'ReadySet'), JSON.stringify(list.map((n) => n.title)))
    await deliver(JSON.stringify({ title: 'x'.repeat(500), body: 'y'.repeat(900) }))
    list = await shown()
    check('very long text is cut to a sensible length', list.some((n) => n.title.length === 100 && n.body.length === 300))
    await shot('push-02-after-pushes')
  }
  await viewport(390, 844, true)
  await goto(`${APP}/settings`, 2500)
  check('Settings with the push card fits a phone screen', await noOverflow())
  await shot('push-03-mobile')
} catch (error) {
  check('check script completed', false, error.message)
} finally {
  fs.writeFileSync(path.join(OUT, 'push-results.json'), JSON.stringify(results, null, 2))
  const failed = results.filter((r) => r.ok === false).length
  console.log(`\n${results.filter((r) => r.ok).length} passed, ${failed} failed, ${results.filter((r) => r.ok === null).length} notes`)
  proc.kill()
  process.exitCode = failed ? 1 : 0
}
