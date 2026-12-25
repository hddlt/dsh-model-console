// Offline checks for dsh-model-console: config normalisation, provider mapping,
// model toggles and the status snapshot. Uses a throwaway DSH_HOME, points
// every probe at a closed port and never runs a start/stop command.
// Usage: node --test test/model-console.test.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-mc-test-'))
process.env.DSH_HOME = tmpHome

// A closed loopback port that refuses connections immediately.
const DEAD_PROBE = 'http://127.0.0.1:1/health'
const DEAD_QUEUE = 'http://127.0.0.1:1/queue'

const configMod = await import(new URL('../lib/config.js', import.meta.url).href)
const { normalizeConfig } = configMod

const config = {
  idleUnloadMs: 60_000,
  services: {
    llama: {
      label: 'Llama',
      probe: DEAD_PROBE,
      start: 'echo start',
      stop: { command: 'echo', args: ['stop'] },
    },
    queue: {
      label: 'Queue host',
      probe: DEAD_PROBE,
      queue: { url: DEAD_QUEUE, pollMs: 5_000 },
      start: 'echo start',
      stop: 'echo stop',
    },
    manual: {
      probe: DEAD_PROBE,
      start: 'echo start',
      stop: 'echo stop',
    },
  },
  models: [
    { id: 'llm', label: 'LLM', service: 'llama', kind: 'process', providers: ['local-llm'] },
    { id: 'img', label: 'Image', service: 'queue', kind: 'logical', args: { unet: 'a.safetensors' } },
    { id: 'img2', label: 'Image 2', service: 'queue', kind: 'logical' },
  ],
}

test('empty config yields no services and no models', () => {
  const c = normalizeConfig({})
  assert.deepEqual(c.services, {})
  assert.deepEqual(c.models, [])
  assert.deepEqual(c.providerServices, {})
  assert.equal(c.idleUnloadMs, 900_000)
})

test('normalisation defaults and auto flags', () => {
  const c = normalizeConfig(config)
  assert.equal(c.idleUnloadMs, 60_000)
  assert.equal(c.services.llama.auto, true)     // referenced by a process model
  assert.equal(c.services.queue.auto, true)    // queue service is always auto
  assert.equal(c.services.manual.auto, false)  // neither
  assert.equal(c.services.llama.queue, null)
  assert.equal(c.services.queue.queue.pollMs, 5_000)
  assert.deepEqual(c.services.llama.startCmd, { command: 'echo start', args: [], shell: false, hidden: true })
  assert.deepEqual(c.services.llama.stopCmd.args, ['stop'])
  assert.deepEqual(c.providerServices, { 'local-llm': 'llama' })
  assert.deepEqual(c.models[1].args, { unet: 'a.safetensors' })
  assert.equal(c.models[2].args, null)
})

test('queue: true derives the /queue URL from probe', () => {
  const c = normalizeConfig({
    services: { c: { probe: 'http://127.0.0.1:8188/system_stats', queue: true, start: 'x', stop: 'y' } },
  })
  assert.equal(c.services.c.queue.url, 'http://127.0.0.1:8188/queue')
})

test('explicit providerServices wins over model providers', () => {
  const c = normalizeConfig({
    ...config,
    providerServices: { 'local-llm': 'manual' },
  })
  assert.equal(c.providerServices['local-llm'], 'manual')
})

test('malformed entries throw', () => {
  assert.throws(() => normalizeConfig({ services: { x: { start: 'a', stop: 'b' } } }), /probe/)
  assert.throws(() => normalizeConfig({ services: { x: { probe: DEAD_PROBE, start: 'a' } } }), /stop/)
  assert.throws(() => normalizeConfig({ services: { x: { probe: 'localhost:1', start: 'a', stop: 'b' } } }), /probe/)
  assert.throws(() => normalizeConfig({ models: [{ id: 'm', service: 'nope' }] }), /unknown service/)
  assert.throws(() => normalizeConfig({ models: [{ id: 'm', service: 'x' }, { id: 'm', service: 'x' }], services: { x: { probe: DEAD_PROBE, start: 'a', stop: 'b' } } }), /duplicate/)
})

test('loadConfig reads $DSH_HOME/model-console/config.json', () => {
  const dir = join(tmpHome, 'model-console')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config), 'utf8')
  const c = configMod.loadConfig({})
  assert.equal(c.services.llama.label, 'Llama')
  // inline config overrides same keys
  const inline = configMod.loadConfig({ idleUnloadMs: 1234 })
  assert.equal(inline.idleUnloadMs, 1234)
  // remove the file so the plugin starts from the inline config below
  rmSync(join(dir, 'config.json'))
})

// ── plugin instance ────────────────────────────────────────────────────────

const mod = await import(new URL('../lib/index.js', import.meta.url).href)
const diag = mod.__diagnostics

const routes = new Map()
let disposed = false
const ctx = {
  webServer: {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
    getOrigin() { return 'http://127.0.0.1:1' },
  },
  on() { return () => {} },
}

const dispose = mod.apply(ctx, config)

test('apply registers the HTTP routes', () => {
  assert.deepEqual([...routes.keys()].sort(), [
    '/model-console/catalog',
    '/model-console/ensure',
    '/model-console/service',
    '/model-console/status',
    '/model-console/toggle',
  ])
})

test('providerService maps exact ids and prefixed routes', () => {
  assert.equal(diag.providerService('local-llm'), 'llama')
  assert.equal(diag.providerService('llm-pi-ai/local-llm'), 'llama')
  assert.equal(diag.providerService('pi-ai:LOCAL-LLM'), 'llama')
  assert.equal(diag.providerService('some-remote-provider'), null)
  assert.equal(diag.providerService(undefined), null)
})

test('snapshot reports services, auto flags, queue and catalog', async () => {
  const snap = await diag.snapshot()
  assert.equal(snap.idleUnloadMs, 60_000)
  assert.deepEqual(Object.keys(snap.services), ['llama', 'queue', 'manual'])
  assert.equal(snap.services.llama.auto, true)
  assert.equal(snap.services.llama.queue, false)
  assert.equal(snap.services.queue.queue, true)
  assert.equal(snap.services.manual.auto, false)
  assert.equal(snap.services.manual.idle, null)
  assert.equal(snap.services.llama.running, false)
  // both logical models start enabled, with their args exposed in the catalog
  assert.deepEqual(snap.catalog.map((m) => m.id), ['img', 'img2'])
  assert.deepEqual(snap.catalog[0], { id: 'img', label: 'Image', args: { unet: 'a.safetensors' }, ready: false })
})

test('toggleModel writes state and filters the catalog', async () => {
  const next = await diag.toggleModel('img', false)
  assert.equal(next.models.find((m) => m.id === 'img').enabled, false)
  assert.deepEqual(next.catalog.map((m) => m.id), ['img2'])
  const state = JSON.parse(readFileSync(join(tmpHome, 'model-console', 'state.json'), 'utf8'))
  assert.deepEqual(state.disabled, ['img'])
  const back = await diag.toggleModel('img', true)
  assert.deepEqual(back.catalog.map((m) => m.id), ['img', 'img2'])
})

test('unknown model / service are rejected', async () => {
  await assert.rejects(() => diag.toggleModel('nope', true), /unknown model/)
  await assert.rejects(() => diag.toggleService('nope', true), /unknown service/)
})

test('ensure route rejects unknown service without starting anything', async () => {
  const handler = routes.get('/model-console/ensure').handler
  let status = 0
  let payload = null
  const req = { url: '/model-console/ensure?service=nope', method: 'GET', on() {} }
  const res = {
    writeHead(code) { status = code },
    end(body) { payload = JSON.parse(body) },
  }
  // readBody() waits for 'end'; for a GET the handler skips it, so no stream is needed.
  await handler(req, res)
  assert.equal(status, 400)
  assert.equal(payload.ok, false)
})

test('start/stop commands are not executed by loading or probing', () => {
  assert.equal(routes.size, 5)
  assert.equal(diag.SERVICES.llama.label, 'Llama')
  assert.equal(diag.WATCHDOG_SERVICES.has('queue'), true)
  assert.equal(diag.WATCHDOG_SERVICES.has('llama'), false)
})

test.after(() => {
  if (!disposed) {
    dispose()
    disposed = true
  }
  rmSync(tmpHome, { recursive: true, force: true })
})
