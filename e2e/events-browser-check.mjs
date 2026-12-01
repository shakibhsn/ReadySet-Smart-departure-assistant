// Real-browser checks for the event create / edit / checklist / planner / delete flows against a PRODUCTION build, the TEST database API
// and the real providers. Edge in headless mode through the DevTools protocol; no extra dependencies.
// usage: node events-browser-check.mjs <outputDir> [apiBase] [appBase] [edgePath]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const OUT = process.argv[2]
const API = process.argv[3] ?? `http://localhost:${process.env.E2E_API_PORT ?? 4111}/api`
const APP = process.argv[4] ?? 'http://localhost:4173'
const EDGE = process.argv[5] ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const PORT = 9337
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
  const email = `events-${Date.now()}@readyset.test`
  const reg = await api('/auth/register', { method: 'POST', body: { name: 'Events Tester', email, password: 'Sup3rSecret!', confirmPassword: 'Sup3rSecret!' } })
  const token = reg.body.data.token
  await api('/users/me/preferences', { method: 'PATCH', token, body: { timezone: 'Asia/Dhaka' } })
  const setValue = (label, value) => evalJs(`(() => { const l = [...document.querySelectorAll('label')].find((x) => x.innerText.trim().startsWith(${JSON.stringify(label)})); const i = l?.querySelector('input, select, textarea') ?? document.getElementById(l?.htmlFor); if (!i) return false; const proto = i.tagName === 'SELECT' ? HTMLSelectElement.prototype : i.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event(i.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); return true })()`)
  const click = (re) => evalJs(`(() => { const el = [...document.querySelectorAll('button, a')].find((e) => ${re}.test(e.textContent.trim())); if (!el) return false; el.click(); return true })()`)

  await viewport(1280, 900)
  await goto(`${APP}/login`, 800)
  await evalJs('sessionStorage.clear(); localStorage.clear(); true')
  await goto(`${APP}/schedule`, 1500)
  check('a protected page without a session redirects to the login page', (await evalJs('location.pathname')) === '/login', await evalJs('location.pathname'))
  await evalJs(`sessionStorage.setItem('readyset.token', ${JSON.stringify(token)}); true`)

  // ---- create through the real form ----
  await goto(`${APP}/events/new`, 2000)
  await waitFor(`document.body.innerText.includes('Event title')`)
  const day = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10)
  await setValue('Event title', 'Browser test meeting'); await setValue('Category', 'business'); await setValue('Destination', 'Gulshan 2, Dhaka')
  await setValue('Event date', day); await setValue('Start time', '10:00'); await setValue('Travel duration', '35'); await setValue('Preparation time', '30'); await setValue('Arrival buffer', '10')
  await sleep(1500)
  const preview = await text()
  check('the live preview shows backend-calculated times (prepare 8:45, leave 9:15)', /8:45/.test(preview) && /9:15/.test(preview))
  await shot('events-01-create-form')
  await click(/^Save event$/)
  const created = await waitFor(`location.pathname === '/schedule'`, 15000)
  check('creating an event through the form returns to the schedule page', created, await evalJs('location.pathname'))
  const list = await api('/events', { token })
  const ev = list.body?.data?.events?.find((e) => e.title === 'Browser test meeting')
  check('the event exists in PostgreSQL with the entered values', Boolean(ev) && ev.travelDurationMinutes === 35 && ev.preparationMinutes === 30 && ev.arrivalBufferMinutes === 10 && ev.destination === 'Gulshan 2, Dhaka', JSON.stringify(ev && { t: ev.travelDurationMinutes, p: ev.preparationMinutes, b: ev.arrivalBufferMinutes }))
  await shot('events-02-detail')

  // ---- validation ----
  await goto(`${APP}/events/${ev.id}/edit`, 2000)
  await waitFor(`document.body.innerText.includes('Event title')`)
  await setValue('Travel duration', '0')
  await click(/^Save changes$/)
  await sleep(1500)
  const stillOld = (await api(`/events/${ev.id}`, { token })).body.data.event.travelDurationMinutes === 35
  check('an invalid travel time is rejected and nothing is saved', stillOld && ((await evalJs('[...document.querySelectorAll("input")].some((i) => !i.checkValidity())')) || /at least 1|required|must|valid/i.test(await text())))

  // ---- edit ----
  await setValue('Travel duration', '45'); await setValue('Event title', 'Browser test meeting (edited)')
  await click(/^Save changes$/)
  await waitFor(`document.body.innerText.includes('(edited)')`, 10000)
  const edited = (await api(`/events/${ev.id}`, { token })).body.data.event
  check('editing saves the new travel time and title', edited.travelDurationMinutes === 45 && /edited/.test(edited.title))

  // ---- checklist persists ----
  await goto(`${APP}/events/${ev.id}`, 2500)
  await waitFor(`document.body.innerText.includes('Add item')`, 10000)
  await setValue('Add item', 'Umbrella')
  await evalJs(`document.querySelector('input[placeholder="e.g. Umbrella"]')?.form?.requestSubmit(); true`)
  check('a checklist item is added', await waitFor(`document.body.innerText.includes('Umbrella')`, 8000))
  await evalJs(`(() => { const c = document.querySelector('[role=checkbox], input[type=checkbox]'); c?.click(); return true })()`)
  await sleep(1500)
  await goto(`${APP}/events/${ev.id}`, 2500)
  await waitFor(`document.body.innerText.includes('Umbrella')`, 8000)
  const items = (await api(`/events/${ev.id}/checklist`, { token })).body.data.items
  check('the ticked item is still ticked after a reload and in the database', items.some((i) => i.text === 'Umbrella' && i.done === true), JSON.stringify(items.map((i) => [i.text, i.done])))

  // ---- planner ----
  await goto(`${APP}/planner?event=${ev.id}`, 2500)
  await waitFor(`/prepar/i.test(document.body.innerText)`, 8000)
  await shot('events-03-planner')
  const planner = await text()
  check('the planner shows preparation start, departure and arrival', /prepar/i.test(planner) && /leave|departure/i.test(planner) && /arriv/i.test(planner))

  // ---- delete ----
  await goto(`${APP}/events/${ev.id}`, 2000)
  await click(/^Delete$/)
  await sleep(600)
  await evalJs(`(() => { const d = document.querySelector('dialog[open]'); const b = [...(d?.querySelectorAll('button') ?? [])].find((x) => x.textContent.trim() === 'Delete'); b?.click(); return true })()`)
  const gone = await waitFor(`!location.pathname.startsWith('/events/${ev.id}')`, 10000)
  const after = await api(`/events/${ev.id}`, { token })
  check('deleting removes the event (404 afterwards)', gone && after.status === 404)

  // ---- mobile ----
  await viewport(390, 844, true)
  await goto(`${APP}/events/new`, 2000)
  check('the create form fits a phone screen (no horizontal scroll)', await noOverflow())
  await shot('events-04-create-mobile')
} catch (error) {
  check('check script completed', false, error.message)
} finally {
  fs.writeFileSync(path.join(OUT, 'events-results.json'), JSON.stringify(results, null, 2))
  const failed = results.filter((r) => r.ok === false).length
  console.log(`\n${results.filter((r) => r.ok).length} passed, ${failed} failed, ${results.filter((r) => r.ok === null).length} notes`)
  proc.kill()
  process.exitCode = failed ? 1 : 0
}
