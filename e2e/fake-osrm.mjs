// A LOCAL STAND-IN for an OSRM server, used only by the browser checks (e2e/routing-browser-check.mjs).
// It is NOT a real routing provider: it answers EVERY route with the same fixed result (22 min, 7421 m), so the browser check can verify
// ReadySet's own behaviour (requests, labels, caching, error handling) without a provider account.
// A passing check against this stand-in proves nothing about the accuracy or availability of a real provider.
//
// usage: node e2e/fake-osrm.mjs [port]            (default 5999)
//        FAKE_OSRM_MODE=down|slow|noroute makes it fail in that way (default ok).
import http from 'node:http'

const PORT = Number(process.argv[2] ?? 5999)
const MODE = process.env.FAKE_OSRM_MODE ?? 'ok'
http
  .createServer((req, res) => {
    const m = /^\/route\/v1\/driving\/([-\d.]+),([-\d.]+);([-\d.]+),([-\d.]+)/.exec(req.url ?? '')
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (!m) return send(404, { code: 'InvalidUrl' })
    if (MODE === 'down') return send(503, { code: 'Error' })
    if (MODE === 'noroute') return send(200, { code: 'NoRoute', routes: [] })
    const run = () => {
      send(200, { code: 'Ok', routes: [{ distance: 7421, duration: 1320 }] })
    }
    if (MODE === 'slow') setTimeout(run, 12000)
    else run()
  })
  .listen(PORT, '127.0.0.1', () => console.log(`fake OSRM stand-in on http://127.0.0.1:${PORT} (mode ${MODE})`))
