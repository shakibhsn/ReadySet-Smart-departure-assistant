// Real-browser checks for the Saved places page and the Analytics page against a PRODUCTION build and the TEST database API.
// Edge in headless mode through the DevTools protocol; no extra dependencies.
// usage: node saved-places-analytics-browser-check.mjs <outputDir> [apiBase] [appBase] [edgePath]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const OUT = process.argv[2]
const API = process.argv[3] ?? `http://localhost:${process.env.E2E_API_PORT ?? 4111}/api`
const APP = process.argv[4] ?? 'http://localhost:4173'
const EDGE = process.argv[5] ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const PORT = 9342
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
const clickAria = (label) => evalJs(`(() => { const el = document.querySelector('[aria-label=${JSON.stringify(label)}]'); if (!el) return false; el.click(); return true })()`)

try {
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable')
  const stamp = Date.now()
  const register = async (tag) => (await api('/auth/register', { method: 'POST', body: { name: `${tag} Tester`, email: `${tag}-${stamp}@readyset.test`, password: 'Sup3rSecret!', confirmPassword: 'Sup3rSecret!' } })).body.data.token
  const token = await register('places')
  const other = await register('other')
  await api('/users/me/preferences', { method: 'PATCH', token, body: { timezone: 'Asia/Dhaka' } })
  const setValue = (label, value) => evalJs(`(() => { const l = [...document.querySelectorAll('label')].find((x) => x.innerText.trim().startsWith(${JSON.stringify(label)})); const i = l?.querySelector('input, select, textarea') ?? document.getElementById(l?.htmlFor); if (!i) return false; const proto = i.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event(i.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); return true })()`)
  const click = (re) => clickButton(re)
  const login = async (t) => { await goto(`${APP}/login`, 600); await evalJs(`sessionStorage.clear(); localStorage.clear(); sessionStorage.setItem('readyset.token', ${JSON.stringify(t)}); true`) }

  await viewport(1280, 900)
  await login(token)

  // ================= Saved places =================
  await goto(`${APP}/places`, 2000)
  await waitFor(`document.body.innerText.includes('Saved Places')`)
  check('Saved places: a new account sees the empty state', /No saved places yet/.test(await text()))
  await shot('places-01-empty')

  await click(/^Add place$/)
  await sleep(800)
  check('Saved places: an empty name is rejected with a message and nothing is saved', /Give the place a name/.test(await text()) && (await api('/places', { token })).body.data.places.length === 0)

  await setValue('Name', 'Home'); await setValue('Type', 'home'); await setValue('Address or place', '12 Lake Road, Dhaka')
  await evalJs(`(() => { const c = [...document.querySelectorAll('input[type=checkbox]')][0]; if (c && !c.checked) c.click(); return true })()`)
  await click(/^Add place$/)
  await waitFor(`document.body.innerText.includes('12 Lake Road')`, 10000)
  const home = (await api('/places', { token })).body.data.places
  check('Saved places: adding a place saves it in PostgreSQL and shows the "Default start" badge', home.length === 1 && home[0].label === 'Home' && home[0].address === '12 Lake Road, Dhaka' && home[0].isDefaultStart === true && /Default start/.test(await text()), JSON.stringify(home.map((p) => [p.label, p.isDefaultStart])))
  await shot('places-02-added')

  await setValue('Name', 'Office'); await setValue('Type', 'office'); await setValue('Address or place', 'Level 4, Gulshan Avenue')
  await click(/^Add place$/)
  await waitFor(`document.body.innerText.includes('Level 4, Gulshan Avenue')`, 10000)
  await clickAria('Use Office as default start')
  await sleep(1500)
  const places2 = (await api('/places', { token })).body.data.places
  check('Saved places: "Set as default" moves the default to the other place (only one default)', places2.filter((p) => p.isDefaultStart).map((p) => p.label).join() === 'Office', JSON.stringify(places2.map((p) => [p.label, p.isDefaultStart])))

  await clickAria('Edit Office')
  await sleep(600)
  const editedName = await evalJs(`(() => { const form = [...document.querySelectorAll('form')].find((f) => [...f.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Save changes')); const lab = form && [...form.querySelectorAll('label')].find((l) => l.innerText.trim().startsWith('Name')); const i = lab && (lab.querySelector('input') ?? document.getElementById(lab.htmlFor)); if (!i) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'Head office'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  check('Saved places: the edit form opens in place with the current values', editedName === true)
  await click(/^Save changes$/)
  await waitFor(`document.body.innerText.includes('Head office')`, 10000)
  check('Saved places: editing saves the new name', (await api('/places', { token })).body.data.places.some((p) => p.label === 'Head office'))

  await api('/places', { method: 'POST', token: other, body: { label: 'Secret hideout', kind: 'other', address: 'Somewhere private' } })
  await goto(`${APP}/places`, 1800)
  await waitFor(`document.body.innerText.includes('Head office')`, 10000)
  check("Saved places: another user's place is never shown", !/Secret hideout|Somewhere private/.test(await text()))

  await viewport(390, 844, true)
  await goto(`${APP}/places`, 1800)
  await waitFor(`document.body.innerText.includes('Head office')`, 10000)
  check('Saved places: no horizontal overflow on a phone', await noOverflow())
  await shot('places-03-phone')
  await viewport(1280, 900)

  await goto(`${APP}/places`, 1800)
  await waitFor(`document.body.innerText.includes('Home')`, 10000)
  await clickAria('Delete Home')
  await sleep(600)
  check('Saved places: deleting asks for confirmation first (nothing removed yet)', /Delete this place\?/.test(await text()) && (await api('/places', { token })).body.data.places.length === 2)
  await shot('places-04-confirm')
  await evalJs(`(() => { const d = document.querySelector('dialog[open]'); if (!d) return false; const b = [...d.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Delete'); if (!b) return false; b.click(); return true })()`)
  await sleep(1500)
  const left = (await api('/places', { token })).body.data.places
  check('Saved places: confirming deletes only that place', left.length === 1 && left[0].label === 'Head office', JSON.stringify(left.map((p) => p.label)))
  check("Saved places: the other user's place is untouched", (await api('/places', { token: other })).body.data.places.length === 1)

  // ================= Analytics =================
  const token2 = await register('analytics')
  await api('/users/me/preferences', { method: 'PATCH', token: token2, body: { timezone: 'Asia/Dhaka' } })
  await login(token2)
  await goto(`${APP}/analytics`, 2000)
  await waitFor(`/No events in this period/.test(document.body.innerText)`, 10000)
  check('Analytics: a new account sees the empty state, not zeros or invented numbers', /No events in this period/.test(await text()) && !/\d+%/.test(await text()))
  await shot('analytics-01-empty')

  const day = (back) => new Date(Date.now() - back * 86400000).toISOString().slice(0, 10)
  const ids = []
  for (const [i, title] of ['Lecture', 'Gym', 'Dentist', 'Study group'].entries()) {
    const r = await api('/events', { method: 'POST', token: token2, body: { title, category: ['university', 'gym', 'appointment', 'university'][i], startAt: `${day(2 + i * 2)}T10:00`, timezone: 'Asia/Dhaka', destination: 'Somewhere', travelDurationMinutes: 20, preparationMinutes: 15, arrivalBufferMinutes: 5 } })
    ids.push(r.body.data.event.id)
  }
  for (const id of ids.slice(0, 2)) {
    for (const t of ['Wallet', 'Keys']) {
      const it = (await api(`/events/${id}/checklist`, { method: 'POST', token: token2, body: { text: t, group: 'Essentials' } })).body.data.item
      if (t === 'Wallet') await api(`/events/${id}/checklist/${it.id}`, { method: 'PATCH', token: token2, body: { done: true } })
    }
  }
  const from = day(27); const to = day(0)
  const apiData = (await api(`/analytics?from=${from}&to=${to}&granularity=week`, { token: token2 })).body.data
  await goto(`${APP}/analytics`, 2500)
  await waitFor(`document.body.innerText.includes('Checklist completion')`, 12000)
  const t = await text()
  check('Analytics: with events present the figures appear (no empty state)', apiData.hasEvents === true && !/No events in this period/.test(t) && /Checklist completion/.test(t) && /Trends/.test(t))
  check('Analytics: the checklist numbers on screen equal the API numbers from the database', t.includes(`${apiData.checklist.doneItems} of ${apiData.checklist.totalItems} items`), `api: ${apiData.checklist.doneItems} of ${apiData.checklist.totalItems}`)
  await shot('analytics-02-with-data')

  await setValue('From', day(400)); await setValue('To', day(390))
  await waitFor(`/No events in this period/.test(document.body.innerText)`, 10000)
  check('Analytics: choosing a range without events shows the empty state again', /No events in this period/.test(await text()))
  await setValue('From', day(5)); await setValue('To', day(10))
  await sleep(600)
  check('Analytics: a start date after the end date is refused with a message', /not after the end date/.test(await text()))
  await shot('analytics-03-invalid-range')

  await login(other)
  await goto(`${APP}/analytics`, 2000)
  await waitFor(`/No events in this period/.test(document.body.innerText)`, 10000)
  check("Analytics: one user's events never appear in another user's statistics", /No events in this period/.test(await text()))

  await login(token2)
  await viewport(390, 844, true)
  await goto(`${APP}/analytics`, 2500)
  await waitFor(`document.body.innerText.includes('Checklist completion')`, 12000)
  check('Analytics: no horizontal overflow on a phone', await noOverflow())
  await shot('analytics-04-phone')
} catch (error) {
  check('the script finished without an unexpected error', false, error.message)
} finally {
  fs.writeFileSync(path.join(OUT, 'places-analytics-results.json'), JSON.stringify(results, null, 2))
  const failed = results.filter((r) => r.ok === false).length
  console.log(`\n${results.filter((r) => r.ok).length} passed, ${failed} failed, ${results.filter((r) => r.ok === null).length} notes`)
  proc.kill()
  process.exitCode = failed ? 1 : 0
}
