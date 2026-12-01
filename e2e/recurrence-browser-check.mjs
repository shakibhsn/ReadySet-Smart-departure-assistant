// Real-browser checks for the recurring events: skip one occurrence, edit the series against a PRODUCTION build, the TEST database API
// and the real providers. Edge in headless mode through the DevTools protocol; no extra dependencies.
// usage: node recurrence-browser-check.mjs <outputDir> [apiBase] [appBase] [edgePath]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const OUT = process.argv[2]
const API = process.argv[3] ?? `http://localhost:${process.env.E2E_API_PORT ?? 4111}/api`
const APP = process.argv[4] ?? 'http://localhost:4173'
const EDGE = process.argv[5] ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const PORT = 9340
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
  const email = `rec-${Date.now()}@readyset.test`
  const reg = await api('/auth/register', { method: 'POST', body: { name: 'Recurrence Tester', email, password: 'Sup3rSecret!', confirmPassword: 'Sup3rSecret!' } })
  const token = reg.body.data.token
  await api('/users/me/preferences', { method: 'PATCH', token, body: { timezone: 'Asia/Dhaka' } })
  const setValue = (label, value) => evalJs(`(() => { const l = [...document.querySelectorAll('label')].find((x) => x.innerText.trim().startsWith(${JSON.stringify(label)})); const i = l?.querySelector('input, select, textarea') ?? document.getElementById(l?.htmlFor); if (!i) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  const click = (re) => evalJs(`(() => { const el = [...document.querySelectorAll('button, a')].find((e) => ${re}.test(e.textContent.trim())); if (!el) return false; el.click(); return true })()`)
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10)
  const ev = (await api('/events', { method: 'POST', token, body: { title: 'Daily standup', category: 'business', startAt: `${day(2)}T10:00`, timezone: 'Asia/Dhaka', travelDurationMinutes: 20, preparationMinutes: 10, arrivalBufferMinutes: 5, recurrence: { frequency: 'DAILY', interval: 1, count: 5 } } })).body.data.event
  const occ = async () => (await api(`/events/occurrences?from=${day(0)}&to=${day(12)}`, { token })).body.data.events.filter((e) => e.title === 'Daily standup')
  check('a daily series of 5 occurrences is created', (await occ()).length === 5)

  await viewport(1280, 900)
  await goto(`${APP}/login`, 800)
  await evalJs(`sessionStorage.setItem('readyset.token', ${JSON.stringify(token)}); true`)
  await goto(`${APP}/events/${ev.id}`, 2500)
  await waitFor(`document.body.innerText.includes('Skip this occurrence')`, 10000)
  await shot('recurrence-01-detail')
  await click(/Skip this occurrence/)
  await sleep(600)
  await evalJs(`(() => { const d = document.querySelector('dialog[open]'); const b = [...(d?.querySelectorAll('button') ?? [])].find((x) => !/cancel|keep/i.test(x.textContent)); b?.click(); return true })()`)
  await sleep(1800)
  const afterSkip = await occ()
  check('skipping the next occurrence in the browser removes exactly that one', afterSkip.length === 4 && !afterSkip.some((e) => e.localDate === day(2)), afterSkip.map((e) => e.localDate).join(' '))

  await goto(`${APP}/events/${ev.id}/edit`, 2500)
  await waitFor(`document.body.innerText.includes('Event title')`)
  await setValue('Start time', '11:00')
  await sleep(500)
  await click(/^Save changes$/)
  await waitFor(`location.pathname === '/schedule' || location.pathname.startsWith('/events/')`, 10000)
  await sleep(1200)
  const afterEdit = await occ()
  check('after editing the whole series to 11:00 the skipped day stays cancelled', !afterEdit.some((e) => e.localDate === day(2)), afterEdit.map((e) => e.localDate).join(' '))
  check('the other four occurrences moved to 11:00', afterEdit.length === 4 && afterEdit.every((e) => e.localTime === '11:00'), afterEdit.map((e) => e.localTime).join(' '))
  check('no occurrence is duplicated', new Set(afterEdit.map((e) => e.startAt)).size === afterEdit.length)
  await goto(`${APP}/schedule`, 2500)
  await shot('recurrence-02-schedule')

  await viewport(390, 844, true)
  await goto(`${APP}/events/${ev.id}`, 2500)
  check('the series page fits a phone screen', await noOverflow())
  await shot('recurrence-03-mobile')
} catch (error) {
  check('check script completed', false, error.message)
} finally {
  fs.writeFileSync(path.join(OUT, 'recurrence-results.json'), JSON.stringify(results, null, 2))
  const failed = results.filter((r) => r.ok === false).length
  console.log(`\n${results.filter((r) => r.ok).length} passed, ${failed} failed, ${results.filter((r) => r.ok === null).length} notes`)
  proc.kill()
  process.exitCode = failed ? 1 : 0
}
