/**
 * dsh-model-console — node half.
 *
 * Adds a local-models section to DSH settings. Every service and model comes
 * from the plugin config (inline `config` in cordis.patch.yml and/or
 * $DSH_HOME/model-console/config.json — see lib/config.js and
 * examples/config.example.json):
 *
 *   process  kind — the switch starts/stops the service that hosts the model;
 *                  an LLM request to one of its `providers` cold-starts it, and
 *                  the service is stopped again after the idle window.
 *   logical  kind — the hosting service is resident (for example ComfyUI), so
 *                  the switch only marks the model enabled/disabled for
 *                  callers. Logical models never add another process.
 *
 * A service with a `queue` URL is driven by the queue watchdog (ComfyUI and
 * compatible queue servers): it is woken on demand through
 * /model-console/ensure and unloaded after the idle window once its queue
 * stays empty.
 *
 * HTTP API mounted on the dsh webserver under /model-console:
 *
 *   GET  /model-console/status          → { services, models, catalog }
 *   POST /model-console/toggle          → { model, on }
 *   POST /model-console/service         → { service, on }
 *   GET|POST /model-console/ensure      → ?service=<id> | ?model=<id>
 *   GET  /model-console/catalog[?ensure=1]
 *
 * No dependencies: only node builtins, and only injected dsh services.
 */

import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import http from 'node:http'
import { dshHome, loadConfig } from './config.js'

export const name = 'dsh-model-console'
export const inject = ['webServer']

/** Exported for diagnostics and the offline tests; the settings section never calls it directly. */
export const __diagnostics = {
  startHidden,
  runDetached,
  launchCommand,
  providerService,
  loadSettings,
  normalizeConfig: loadConfig,
  // getters: the settings are filled by loadSettings() in apply()
  get IDLE_UNLOAD_MS() {
    return IDLE_UNLOAD_MS
  },
  get PROVIDER_SERVICES() {
    return PROVIDER_SERVICES
  },
  get SERVICES() {
    return SERVICES
  },
  get MODELS() {
    return MODELS
  },
  get WATCHDOG_SERVICES() {
    return WATCHDOG_SERVICES
  },
  adoptTick,
  queueTick,
  snapshot,
  toggleModel,
  toggleService,
}

// ── settings (filled from plugin config by loadSettings() in apply()) ───────

let SERVICES = {}
let MODELS = []
let PROVIDER_SERVICES = {}
let WATCHDOG_SERVICES = new Set()

/** Unload a local service after this much silence: 900 s = 15 min by default. */
let IDLE_UNLOAD_MS = 900_000

/** How long one cold start may take before the waiting request is let through. */
const DEFAULT_READY_BUDGET_MS = 180_000

/** Poll interval while waiting for a service to answer after a cold start. */
let READY_POLL_MS = 1_500

/** How often the queue watchdog samples each queue service. */
let QUEUE_POLL_MS = 30_000

/**
 * How often the idle-adopt scan looks for services that came up while the
 * plugin was already loaded — hand-started ones, or a start that happened
 * after the one-shot adopt at plugin load.
 */
let ADOPT_POLL_MS = 60_000

/** Read the plugin config and (re)build the runtime service table. */
function loadSettings(config) {
  const loaded = loadConfig(config)
  const next = {}
  for (const [id, def] of Object.entries(loaded.services)) {
    next[id] = {
      label: def.label,
      endpoint: def.endpoint,
      probe: def.probe,
      auto: def.auto === true,
      readyBudgetMs: def.readyBudgetMs,
      queue: def.queue,
      start: () => launchCommand(def.startCmd, 'start', id),
      stop: () => launchCommand(def.stopCmd, 'stop', id),
    }
  }
  SERVICES = next
  MODELS = loaded.models
  PROVIDER_SERVICES = loaded.providerServices
  WATCHDOG_SERVICES = new Set(
    Object.entries(next).filter(([, svc]) => svc.queue).map(([id]) => id),
  )
  IDLE_UNLOAD_MS = loaded.idleUnloadMs
  ADOPT_POLL_MS = loaded.adoptPollMs
  READY_POLL_MS = loaded.readyPollMs
  const polls = Object.values(next).map((svc) => svc.queue?.pollMs).filter((n) => Number.isFinite(n))
  QUEUE_POLL_MS = polls.length > 0 ? Math.min(...polls) : 30_000
}

// ── state (logical switches only) ───────────────────────────────────────────

const DSH_HOME = dshHome()
const STATE_DIR = join(DSH_HOME, 'model-console')
const STATE_FILE = join(STATE_DIR, 'state.json')
const PROBE_TIMEOUT_MS = 2500

function readState() {
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    return { disabled: Array.isArray(raw?.disabled) ? raw.disabled : [] }
  } catch {
    return { disabled: [] }
  }
}

function writeState(state) {
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', 'utf8')
}

// ── process helpers ─────────────────────────────────────────────────────────

/**
 * Fire-and-forget a short-lived launcher.
 *
 * NOT detached: a detached powershell.exe would not execute Start-Process
 * reliably (verified on this machine), and these launchers exit in a second
 * anyway. The real service process is created by Start-Process, so it survives
 * both the launcher and dsh.
 */
function runDetached(exe, args, options = {}) {
  const child = spawn(exe, args, {
    stdio: 'ignore',
    windowsHide: true,
    ...options,
  })
  child.on('error', () => {})
  child.unref()
  return child
}

/**
 * Run a configured start/stop command and return immediately.
 *
 * On Windows `hidden` (the default) keeps console programs from popping a
 * window: Start-Process -WindowStyle Hidden is the launch path SW_HIDE
 * reliably reaches. Set `hidden: false` in the config to spawn directly.
 */
function launchCommand(cmd, field, serviceId) {
  if (!cmd || typeof cmd.command !== 'string' || !cmd.command) {
    throw new Error(`service "${serviceId}": no "${field}" command configured`)
  }
  const args = Array.isArray(cmd.args) ? cmd.args : []
  if (process.platform === 'win32' && cmd.hidden !== false) {
    return startHidden(cmd.command, args, cmd.cwd)
  }
  return runDetached(cmd.command, args, { cwd: cmd.cwd, shell: cmd.shell === true })
}

/**
 * Start a program with no console window.
 *
 * Console programs (wsl.exe, python.exe) spawned directly can pop a terminal
 * window, and `Start-Process -WindowStyle Hidden` is the one launch path
 * Windows reliably hides (SW_HIDE reaches the child's STARTUPINFO). The
 * launcher powershell exits at once; the started child keeps running.
 */
function startHidden(exe, argList, cwd) {
  const q = (value) => "'" + String(value).replace(/'/g, "''") + "'"
  // Start-Process does NOT quote array elements for us — a bare array turns
  // `bash -lc "sleep 200"` into three broken arguments. Build one command line
  // string, quoting only what needs it, and hand that over as a single value.
  const line = argList
    .map((arg) => {
      const value = String(arg)
      // Inside the PowerShell single-quoted string below, double quotes are
      // literal — so just quote what has whitespace, no backslash escaping.
      return /\s/.test(value) ? '"' + value + '"' : value
    })
    .join(' ')
  let script = 'Start-Process -FilePath ' + q(exe) + ' -ArgumentList ' + q(line) + ' -WindowStyle Hidden'
  if (cwd) script += ' -WorkingDirectory ' + q(cwd)
  return runDetached('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle', 'Hidden',
    '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
  ])
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Any 2xx–4xx answer means the HTTP server is up. */function probe(url, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      resolve(value)
    }
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      res.resume()
      finish(res.statusCode >= 200 && res.statusCode < 500)
    })
    req.on('timeout', () => {
      req.destroy()
      finish(false)
    })
    req.on('error', () => finish(false))
  })
}

// ── status / actions ────────────────────────────────────────────────────────

const busy = new Set()

/**
 * Service id → { target, startedAt } while a switch is in flight.
 *
 * Starting a service takes tens of seconds, so the toggle returns immediately and
 * the section polls: `pending` drives the half-open, unclickable switch until
 * the probe agrees with the target (or the request gives up).
 */
const pending = new Map()
const PENDING_TIMEOUT_MS = 120_000

async function snapshot() {
  const state = readState()
  // Resolve probes concurrently, then insert in SERVICES order: the settings
  // card renders in key order, and a racing insert would reshuffle it every poll.
  const entries = await Promise.all(
    Object.entries(SERVICES).map(async ([id, svc]) => {
      const running = await probe(svc.probe)
      const inflight = pending.get(id)
      if (inflight
        && (running === inflight.target || Date.now() - inflight.startedAt > PENDING_TIMEOUT_MS)) {
        pending.delete(id)
      }
      const current = pending.get(id)
      const used = lastUsed.get(id) ?? 0
      const serving = (activeRequests.get(id) ?? 0) > 0 || (toolInflight.get(id) ?? 0) > 0
      return [id, {
        label: svc.label,
        endpoint: svc.endpoint,
        running,
        pending: current ? current.target : null,
        busy: busy.has(id),
        auto: svc.auto === true,
        queue: Boolean(svc.queue),
        idle: svc.auto === true
          ? {
              inflight: activeRequests.get(id) ?? 0,
              toolsRunning: toolInflight.get(id) ?? 0,
              lastUsedAt: used || null,
              unloadAt: used && running && !serving ? used + IDLE_UNLOAD_MS : null,
            }
          : null,
      }]
    }),
  )
  const services = Object.fromEntries(entries)

  const models = MODELS.map((m) => {
    const svc = services[m.service]
    const enabled = m.kind === 'process' ? svc.running : !state.disabled.includes(m.id)
    return {
      id: m.id,
      label: m.label,
      service: m.service,
      kind: m.kind,
      note: m.note,
      enabled,
      serviceRunning: svc.running,
      args: m.kind === 'logical' ? m.args ?? null : null,
    }
  })

  const catalog = models
    .filter((m) => m.kind === 'logical' && m.enabled)
    .map((m) => ({ id: m.id, label: m.label, args: m.args, ready: m.serviceRunning }))

  return {
    services,
    models,
    // Every enabled logical model is listed with a `ready` flag instead of
    // being hidden while its queue service sleeps: hiding it would tell
    // callers that no model exists, and then nothing would ever wake the
    // service again.
    catalog,
    idleUnloadMs: IDLE_UNLOAD_MS,
  }
}

async function toggleService(serviceId, on) {
  const svc = SERVICES[serviceId]
  if (!svc) throw new Error('unknown service: ' + serviceId)
  if (busy.has(serviceId)) throw new Error('busy: ' + serviceId)
  busy.add(serviceId)
  try {
    const running = await probe(svc.probe)
    if (on && !running) {
      svc.start()
      pending.set(serviceId, { target: true, startedAt: Date.now() })
      // A hand-started LLM service gets the same idle window as a cold start,
      // so switching one on does not pin VRAM forever.
      if (svc.auto === true) {
        touch(serviceId)
        armIdle(serviceId)
      }    } else if (!on && running) {
      svc.stop()
      pending.set(serviceId, { target: false, startedAt: Date.now() })
      healthyAt.delete(serviceId)
      clearIdleTimer(serviceId)
    }
    // No sleep: the section polls /status and holds the switch half-open until
    // the probe flips.
    return await snapshot()
  } finally {
    busy.delete(serviceId)
  }
}

async function toggleModel(modelId, on) {
  const model = MODELS.find((m) => m.id === modelId)
  if (!model) throw new Error('unknown model: ' + modelId)
  if (model.kind === 'process') return toggleService(model.service, on)

  const state = readState()
  const disabled = new Set(state.disabled)
  if (on) disabled.delete(model.id)
  else disabled.add(model.id)
  writeState({ disabled: [...disabled] })
  return await snapshot()
}

// ── cold start / idle unload ────────────────────────────────────────────────

const activeRequests = new Map() // service id → requests currently streaming
// service id → tool calls currently executing on behalf of that model's agent.
// A tool produces no `llm/stream` request, so without this a 25-minute build
// looks like 25 minutes of idleness.
const toolInflight = new Map()
const launching = new Map() // service id → in-flight cold-start promise
const idleTimers = new Map() // service id → pending unload timer
const lastUsed = new Map() // service id → last request timestamp
const healthyAt = new Map() // service id → last successful probe

const HEALTHY_TTL_MS = 5000

/** Append a line to $DSH_HOME/logs/model-console.log; logging never breaks a call. */
function log(line) {
  try {
    const dir = join(DSH_HOME, 'logs')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'model-console.log'), `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* best effort only */
  }
}

/**
 * Map a request's provider id onto a local service.
 *
 * The exact config key wins; a route prefix (`llm-pi-ai/<provider>`,
 * `pi-ai:<provider>`) is tolerated by matching the last segment too.
 */
function providerService(provider) {
  if (typeof provider !== 'string' || !provider) return null
  if (PROVIDER_SERVICES[provider]) return PROVIDER_SERVICES[provider]
  const tail = provider.split(/[/:]/).pop()
  if (!tail) return null
  return PROVIDER_SERVICES[tail] ?? PROVIDER_SERVICES[tail.toLowerCase()] ?? null
}

function clearIdleTimer(serviceId) {
  const timer = idleTimers.get(serviceId)
  if (timer) {
    clearTimeout(timer)
    idleTimers.delete(serviceId)
  }
}

/** Record a request touching a service and restart its idle countdown. */
function touch(serviceId) {
  lastUsed.set(serviceId, Date.now())
  clearIdleTimer(serviceId)
}

/** (Re)arm the unload timer; only for services that are not serving anything. */
function armIdle(serviceId) {
  clearIdleTimer(serviceId)
  // Queue services are unloaded by the watchdog, never by a blind timer: a long
  // render can outlast IDLE_UNLOAD_MS while the queue is still busy.
  if (WATCHDOG_SERVICES.has(serviceId)) return
  if (!(IDLE_UNLOAD_MS > 0)) return
  if ((activeRequests.get(serviceId) ?? 0) > 0) return
  if ((toolInflight.get(serviceId) ?? 0) > 0) return
  const timer = setTimeout(async () => {
    idleTimers.delete(serviceId)
    if ((activeRequests.get(serviceId) ?? 0) > 0 || (toolInflight.get(serviceId) ?? 0) > 0) {
      armIdle(serviceId)
      return
    }
    const svc = SERVICES[serviceId]
    if (!svc) return
    try {
      if (!(await probe(svc.probe))) return
      // Re-check after the probe: a request or a tool call may have landed.
      if ((activeRequests.get(serviceId) ?? 0) > 0 || (toolInflight.get(serviceId) ?? 0) > 0) {
        armIdle(serviceId)
        return
      }
      await toggleService(serviceId, false)
      healthyAt.delete(serviceId)
      log(`idle ${Math.round(IDLE_UNLOAD_MS / 1000)}s → stopped ${serviceId}`)
    } catch (error) {
      log(`idle unload failed for ${serviceId}: ${error?.message ?? error}`)
    }
  }, IDLE_UNLOAD_MS)
  timer.unref?.()
  idleTimers.set(serviceId, timer)
}

/** Small JSON GET for a queue probe; `null` on any failure. */
function httpJson(url, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      resolve(value)
    }
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        raw += chunk
        if (raw.length > 200_000) req.destroy()
      })
      res.on('end', () => {
        try {
          finish(JSON.parse(raw))
        } catch {
          finish(null)
        }
      })
    })
    req.on('timeout', () => {
      req.destroy()
      finish(null)
    })
    req.on('error', () => finish(null))
  })
}

/**
 * One queue-watchdog sample for a queue service (ComfyUI or compatible).
 *
 * A queue service has no "last used" timestamp and every model it hosts shares
 * the same process, so the queue is the only honest signal: a non-empty queue
 * keeps the service awake, an empty one lets the idle clock run. When the queue
 * endpoint is unreachable the sample counts as busy — never unload on a failed
 * probe.
 */
async function queueTick(serviceId) {
  const svc = SERVICES[serviceId]
  if (!svc || !svc.queue) return
  const running = await probe(svc.probe)
  if (!running) {
    activeRequests.set(serviceId, 0)
    lastUsed.delete(serviceId)
    return
  }
  const queue = await httpJson(svc.queue.url)
  const busy = queue === null
    || ((queue.queue_running?.length ?? 0) + (queue.queue_pending?.length ?? 0)) > 0
  if (busy) {
    activeRequests.set(serviceId, 1)
    lastUsed.set(serviceId, Date.now())
    return
  }
  activeRequests.set(serviceId, 0)
  const used = lastUsed.get(serviceId)
  if (!used) {
    lastUsed.set(serviceId, Date.now())
    return
  }
  if (Date.now() - used < IDLE_UNLOAD_MS) return
  try {
    await toggleService(serviceId, false)
    healthyAt.delete(serviceId)
    lastUsed.delete(serviceId)
    log(`idle ${Math.round(IDLE_UNLOAD_MS / 1000)}s → stopped ${serviceId}`)
  } catch (error) {
    log(`idle unload failed for ${serviceId}: ${error?.message ?? error}`)
  }
}

let queueWatchdog = null

function startQueueWatchdog() {
  if (queueWatchdog || WATCHDOG_SERVICES.size === 0) return
  const loop = async () => {
    try {
      await Promise.all([...WATCHDOG_SERVICES].map((id) => queueTick(id)))
    } catch (error) {
      log(`queue watchdog: ${error?.message ?? error}`)
    }
    if (queueWatchdog) queueWatchdog = setTimeout(loop, QUEUE_POLL_MS)
  }
  queueWatchdog = setTimeout(loop, QUEUE_POLL_MS)
  queueWatchdog.unref?.()
}

function stopQueueWatchdog() {
  if (queueWatchdog) {
    clearTimeout(queueWatchdog)
    queueWatchdog = null
  }
}

/** Start a service and wait until its probe answers; concurrent callers share it. */
function ensureReady(serviceId) {
  const running = launching.get(serviceId)
  if (running) return running
  const promise = startAndWait(serviceId).finally(() => launching.delete(serviceId))
  launching.set(serviceId, promise)
  return promise
}

async function startAndWait(serviceId) {
  const svc = SERVICES[serviceId]
  if (!svc) throw new Error('unknown service: ' + serviceId)
  // Already streaming for us: it is up by definition, skip the probe.
  if ((activeRequests.get(serviceId) ?? 0) > 0) return true
  if (Date.now() - (healthyAt.get(serviceId) ?? 0) < HEALTHY_TTL_MS) return true
  if (await probe(svc.probe)) {
    healthyAt.set(serviceId, Date.now())
    return true
  }

  const budget = svc.readyBudgetMs ?? DEFAULT_READY_BUDGET_MS
  const startedAt = Date.now()

  // A manual switch may already be starting it; never spawn a second server.
  if (pending.get(serviceId)?.target !== true) {
    busy.add(serviceId)
    try {
      log(`cold start ${serviceId} (${svc.label})`)
      svc.start()
      pending.set(serviceId, { target: true, startedAt })
    } finally {
      busy.delete(serviceId)
    }
  }

  while (Date.now() - startedAt < budget) {
    await sleep(READY_POLL_MS)
    if (await probe(svc.probe)) {
      pending.delete(serviceId)
      healthyAt.set(serviceId, Date.now())
      log(`${serviceId} ready after ${Math.round((Date.now() - startedAt) / 1000)}s`)
      return true
    }
    // Keep the "starting" mark fresh so the settings card does not drop it.
    const watch = pending.get(serviceId)
    if (watch && watch.target === true) watch.startedAt = Date.now()
  }
  pending.delete(serviceId)
  throw new Error(`${serviceId} did not answer within ${Math.round(budget / 1000)}s`)
}

/**
 * `llm/stream` waterfall: wake the service before the request reaches its
 * adapter, and hold the idle clock open for as long as the stream runs.
 */
function coldStartHook(options, next) {
  const serviceId = providerService(options?.provider)
  if (!serviceId) return next()
  const stream = next()
  return (async function* preloaded() {
    try {
      await ensureReady(serviceId)
    } catch (error) {
      // Let the request fail on its own: the adapter's error is more useful.
      log(`cold start failed for ${options.provider}: ${error?.message ?? error}`)
    }
    activeRequests.set(serviceId, (activeRequests.get(serviceId) ?? 0) + 1)
    touch(serviceId)
    try {
      yield* stream
    } finally {
      const left = (activeRequests.get(serviceId) ?? 1) - 1
      activeRequests.set(serviceId, Math.max(0, left))
      touch(serviceId)
      if (left <= 0) armIdle(serviceId)
    }
  })()
}

/**
 * `tools/execute` waterfall: tool calls count as activity.
 *
 * A turn that runs `cargo build` for 25 minutes sends no `llm/stream` request in
 * between, so a server watching only model requests looks idle the whole time
 * and gets unloaded mid-turn. Here the caller agent's current route is mapped
 * onto a local service; while any of that service's tool calls is running the
 * idle timer is held off, and each finish re-arms it.
 *
 * The route is read from `exec.agent.model.current()`, which resolves recorded
 * selections and the agent's live options. Calls with no agent (or a remote
 * model) simply pass through.
 */
function toolService(exec) {
  try {
    const route = exec?.agent?.model?.current?.()
    return providerService(route?.provider)
  } catch {
    // A disposed or foreign agent must never break tool dispatch.
    return null
  }
}

async function toolActivityHook(exec, next) {
  const serviceId = toolService(exec)
  if (!serviceId) return next()
  toolInflight.set(serviceId, (toolInflight.get(serviceId) ?? 0) + 1)
  touch(serviceId)
  clearIdleTimer(serviceId)
  try {
    return await next()
  } finally {
    const left = (toolInflight.get(serviceId) ?? 1) - 1
    toolInflight.set(serviceId, Math.max(0, left))
    touch(serviceId)
    if (left <= 0) armIdle(serviceId)
  }
}

/** A server that was already up at load time gets one idle window too. */
let adoptEnabled = true

function adoptRunningServices() {
  for (const [id, svc] of Object.entries(SERVICES)) {
    if (svc.auto !== true) continue
    if (WATCHDOG_SERVICES.has(id)) continue // the queue watchdog seeds its own clock
    probe(svc.probe)
      .then((running) => {
        if (!running || !adoptEnabled) return
        touch(id)
        armIdle(id)
      })
      .catch(() => {})
  }
}

/**
 * The one-shot adopt above only knows what was running when the plugin loaded.
 * Anything started later — a hand-started llama-server, a start script run in
 * a WSL shell, a service the plugin itself never spawned — would otherwise stay
 * untracked and never hit the idle unload. Re-probe every ADOPT_POLL_MS and give
 * untracked-but-running services the same idle window.
 *
 * `idleTimers.has(id)` is the tracked test, not `lastUsed`: the last-used mark
 * outlives the service being stopped, and re-arming on a stale mark would unload
 * a healthy server on the first scan after a manual start.
 */
async function adoptTick() {
  if (!adoptEnabled) return
  const candidates = Object.entries(SERVICES).filter(([id, svc]) =>
    svc.auto === true
    && !WATCHDOG_SERVICES.has(id)
    && !idleTimers.has(id)
    && (activeRequests.get(id) ?? 0) === 0)
  if (candidates.length === 0) return
  const results = await Promise.all(candidates.map(([, svc]) => probe(svc.probe).catch(() => false)))
  if (!adoptEnabled) return
  candidates.forEach(([id], index) => {
    if (!results[index]) return
    // Re-check: a request or a switch may have landed while probing.
    if (idleTimers.has(id) || (activeRequests.get(id) ?? 0) > 0) return
    touch(id)
    armIdle(id)
  })
}

let adoptWatchdog = null

function startAdoptWatchdog() {
  if (adoptWatchdog) return
  const loop = async () => {
    try {
      await adoptTick()
    } catch (error) {
      log(`adopt watchdog: ${error?.message ?? error}`)
    }
    if (adoptWatchdog) adoptWatchdog = setTimeout(loop, ADOPT_POLL_MS)
  }
  adoptWatchdog = setTimeout(loop, ADOPT_POLL_MS)
  adoptWatchdog.unref?.()
}

function stopAdoptWatchdog() {
  if (adoptWatchdog) {
    clearTimeout(adoptWatchdog)
    adoptWatchdog = null
  }
}

// ── HTTP plumbing ───────────────────────────────────────────────────────────

/** Query params of a request; empty on malformed URLs. */
function queryOf(req) {
  try {
    return new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
  } catch {
    return new URLSearchParams()
  }
}

/** `service` wins, then `model`; either may come from the query or the body. */
function resolveService(params, body) {
  const service = String(params.get('service') ?? body?.service ?? '')
  if (service && SERVICES[service]) return service
  const model = String(params.get('model') ?? body?.model ?? '')
  const hit = MODELS.find((m) => m.id === model)
  return hit ? hit.service : null
}

let endpointCtx = null
let endpointOrigin = ''

/**
 * Publish the host origin to ~/.dsh/model-console/endpoint.json, so local
 * runners can call /model-console/ensure without guessing the random port
 * the desktop app bound on this launch.
 */
function writeEndpoint() {
  try {
    const origin = endpointCtx?.webServer?.getOrigin?.()
    if (!origin || origin === endpointOrigin) return
    mkdirSync(STATE_DIR, { recursive: true })
    writeFileSync(
      join(STATE_DIR, 'endpoint.json'),
      JSON.stringify({ origin, updatedAt: new Date().toISOString() }, null, 2) + '\n',
      'utf8',
    )
    endpointOrigin = origin
  } catch {
    /* listener not bound yet: retried on the next request */
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 1_000_000) req.destroy()
    })
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

const ROUTES = [
  {
    kind: 'exact',
    path: '/model-console/status',
    handler: async (_req, res) => {
      writeEndpoint()
      sendJson(res, 200, await snapshot())
    },
  },
  {
    // Cold-start entry for callers that do not go through `llm/stream`
    // (local runners, skills, curl).
    kind: 'exact',
    path: '/model-console/ensure',
    handler: async (req, res) => {
      const params = queryOf(req)
      const body = req.method === 'GET' ? {} : await readBody(req)
      const serviceId = resolveService(params, body)
      const startedAt = Date.now()
      if (!serviceId) {
        sendJson(res, 400, { ok: false, error: 'unknown service or model' })
        return
      }
      try {
        const wasUp = await probe(SERVICES[serviceId].probe)
        writeEndpoint()
        await ensureReady(serviceId)
        if (SERVICES[serviceId].auto === true) {
          touch(serviceId)
          if (!WATCHDOG_SERVICES.has(serviceId)) armIdle(serviceId)
        }
        sendJson(res, 200, {
          ok: true,
          service: serviceId,
          ready: true,
          started: !wasUp,
          elapsedMs: Date.now() - startedAt,
        })
      } catch (error) {
        sendJson(res, 503, {
          ok: false,
          service: serviceId,
          ready: false,
          error: String(error?.message ?? error),
          elapsedMs: Date.now() - startedAt,
        })
      }
    },
  },
  {
    // Diffusion catalog. `?ensure=1` waits for every queue service first, so a
    // runner can call one URL and get a ready server plus the model arguments.
    kind: 'exact',
    path: '/model-console/catalog',
    handler: async (req, res) => {
      const params = queryOf(req)
      if (params.get('ensure') === '1') {
        for (const id of WATCHDOG_SERVICES) {
          try {
            await ensureReady(id)
            touch(id)
          } catch (error) {
            log(`catalog ensure failed for ${id}: ${error?.message ?? error}`)
          }
        }
      }
      const snap = await snapshot()
      const queueRunning = Object.fromEntries(
        [...WATCHDOG_SERVICES].map((id) => [id, snap.services[id]?.running === true]),
      )
      sendJson(res, 200, { catalog: snap.catalog, queueRunning })
    },
  },
  {
    kind: 'exact',
    path: '/model-console/toggle',
    handler: async (req, res) => {
      const body = await readBody(req)
      try {
        const next = await toggleModel(String(body.model ?? ''), body.on === true)
        sendJson(res, 200, { ok: true, ...next })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
      }
    },
  },
  {
    kind: 'exact',
    path: '/model-console/service',
    handler: async (req, res) => {
      const body = await readBody(req)
      try {
        const next = await toggleService(String(body.service ?? ''), body.on === true)
        sendJson(res, 200, { ok: true, ...next })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
      }
    },
  },
]

export function apply(ctx, config = {}) {
  try {
    loadSettings(config)
  } catch (error) {
    log(`config error: ${error?.message ?? error}`)
    // Keep the plugin loaded with no services/models rather than break the host.
    loadSettings({ configPath: join(DSH_HOME, 'model-console', '__no-config__.json') })
  }
  const disposers = ROUTES.map((route) => ctx.webServer.register(route))
  // Cold start on use + idle unload, both driven from the LLM stream waterfall.
  const offStream = typeof ctx.on === 'function' ? ctx.on('llm/stream', coldStartHook) : null
  // Tool calls count as activity too: a long build emits no LLM request but does
  // keep the agent, and therefore its model server, in use.
  const offTools = typeof ctx.on === 'function' ? ctx.on('tools/execute', toolActivityHook) : null
  endpointCtx = ctx
  writeEndpoint()
  adoptEnabled = true
  adoptRunningServices()
  startAdoptWatchdog()
  startQueueWatchdog()
  return () => {
    adoptEnabled = false
    endpointCtx = null
    stopAdoptWatchdog()
    stopQueueWatchdog()
    for (const dispose of disposers) dispose()
    if (typeof offStream === 'function') offStream()
    if (typeof offTools === 'function') offTools()
    for (const id of [...idleTimers.keys()]) clearIdleTimer(id)
    launching.clear()
  }
}
