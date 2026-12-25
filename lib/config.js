/**
 * dsh-model-console — configuration loading and normalisation.
 *
 * Sources, highest priority first:
 *   1. inline object in the profile's cordis.patch.yml (`config: {...}`)
 *   2. a JSON file: `config.configPath`, else $DSH_HOME/model-console/config.json
 *   3. empty defaults: no services, no models
 *
 * Shape (every key is optional; see examples/config.example.json):
 *
 * {
 *   "idleUnloadMs": 900000,
 *   "adoptPollMs": 60000,
 *   "readyPollMs": 1500,
 *   "services": {
 *     "<id>": {
 *       "label": "My local model",
 *       "endpoint": "127.0.0.1:8080",
 *       "probe": "http://127.0.0.1:8080/health",
 *       "auto": true,
 *       "readyBudgetMs": 180000,
 *       "start": { "command": "wsl.exe", "args": ["-d", "Ubuntu", "bash", "-lc", "exec bash ~/start.sh"] },
 *       "stop":  { "command": "wsl.exe", "args": ["-d", "Ubuntu", "bash", "-lc", "pkill -f llama-server; true"] },
 *       "queue": { "url": "http://127.0.0.1:8188/queue", "pollMs": 30000 }
 *     }
 *   },
 *   "models": [
 *     { "id": "m1", "label": "Model", "service": "<id>", "kind": "process", "providers": ["provider-id"], "note": "..." },
 *     { "id": "m2", "label": "Image model", "service": "<queue-service>", "kind": "logical", "args": { "unet": "..." } }
 *   ]
 * }
 *
 * `start` / `stop` are either a command string or { command, args?, cwd?, shell?, hidden? }.
 * `queue` marks a service whose activity is judged by polling its queue endpoint
 * (ComfyUI and compatible queue servers). Queue services are always auto-managed:
 * they are woken by /model-console/ensure and unloaded when the queue stays empty.
 * A process-kind model's `providers` map DSH provider ids to that model's service.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_READY_BUDGET_MS = 180_000
const DEFAULT_QUEUE_POLL_MS = 30_000
const DEFAULT_IDLE_UNLOAD_MS = 900_000
const DEFAULT_ADOPT_POLL_MS = 60_000
const DEFAULT_READY_POLL_MS = 1_500

export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function posInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback
}

function normalizeCommand(raw, field, id) {
  if (typeof raw === 'string' && raw.trim()) return { command: raw.trim(), args: [], shell: false, hidden: true }
  if (!isObject(raw) || typeof raw.command !== 'string' || !raw.command.trim()) {
    throw new Error(`service "${id}": "${field}" must be a command string or { command, args?, cwd?, shell? }`)
  }
  return {
    command: raw.command.trim(),
    args: Array.isArray(raw.args) ? raw.args.map(String) : [],
    cwd: typeof raw.cwd === 'string' && raw.cwd ? raw.cwd : undefined,
    shell: raw.shell === true,
    hidden: raw.hidden !== false,
  }
}

function normalizeQueue(raw, id, probe) {
  if (raw === undefined || raw === null || raw === false) return null
  if (raw === true) return { url: new URL('/queue', probe).toString(), pollMs: DEFAULT_QUEUE_POLL_MS }
  if (typeof raw === 'string' && raw) return { url: raw, pollMs: DEFAULT_QUEUE_POLL_MS }
  if (isObject(raw) && typeof raw.url === 'string' && raw.url) {
    return { url: raw.url, pollMs: posInt(raw.pollMs, DEFAULT_QUEUE_POLL_MS) }
  }
  throw new Error(`service "${id}": "queue" must be a URL string or { url, pollMs? }`)
}

/**
 * Normalise a raw config object into the shape the plugin consumes.
 * Throws on a malformed entry: a typo in the config should be visible, not
 * silently turn into a service that never starts.
 */
export function normalizeConfig(raw) {
  const input = isObject(raw) ? raw : {}

  const services = {}
  const rawServices = isObject(input.services) ? input.services : {}
  for (const [id, def] of Object.entries(rawServices)) {
    if (!isObject(def)) throw new Error(`service "${id}" must be an object`)
    const probe = def.probe
    if (typeof probe !== 'string' || !/^https?:\/\//.test(probe)) {
      throw new Error(`service "${id}": "probe" must be an http(s) URL`)
    }
    services[id] = {
      id,
      label: typeof def.label === 'string' && def.label ? def.label : id,
      endpoint: typeof def.endpoint === 'string' ? def.endpoint : new URL(probe).host,
      probe,
      auto: typeof def.auto === 'boolean' ? def.auto : undefined,
      readyBudgetMs: posInt(def.readyBudgetMs, DEFAULT_READY_BUDGET_MS),
      queue: normalizeQueue(def.queue, id, probe),
      startCmd: normalizeCommand(def.start, 'start', id),
      stopCmd: normalizeCommand(def.stop, 'stop', id),
    }
  }

  const models = []
  const seen = new Set()
  for (const def of Array.isArray(input.models) ? input.models : []) {
    if (!isObject(def) || typeof def.id !== 'string' || !def.id) throw new Error('every model needs a string "id"')
    if (seen.has(def.id)) throw new Error(`duplicate model id "${def.id}"`)
    seen.add(def.id)
    const kind = def.kind === 'process' ? 'process' : 'logical'
    if (typeof def.service !== 'string' || !services[def.service]) {
      throw new Error(`model "${def.id}": unknown service "${def.service}"`)
    }
    models.push({
      id: def.id,
      label: typeof def.label === 'string' && def.label ? def.label : def.id,
      service: def.service,
      kind,
      note: typeof def.note === 'string' ? def.note : '',
      providers: Array.isArray(def.providers)
        ? def.providers.map(String)
        : (typeof def.providers === 'string' && def.providers ? [def.providers] : []),
      args: kind === 'logical' ? (isObject(def.args) ? def.args : null) : null,
    })
  }

  // Provider id → service: explicit providerServices, then process-model providers.
  const providerServices = {}
  if (isObject(input.providerServices)) {
    for (const [provider, serviceId] of Object.entries(input.providerServices)) {
      if (typeof serviceId === 'string' && services[serviceId]) providerServices[provider] = serviceId
    }
  }
  for (const model of models) {
    if (model.kind !== 'process') continue
    for (const provider of model.providers) {
      if (provider && !(provider in providerServices)) providerServices[provider] = model.service
    }
  }

  // Queue services are always auto-managed; a service used by a process-kind
  // model is auto-managed unless the config says otherwise.
  const referenced = new Set(models.filter((m) => m.kind === 'process').map((m) => m.service))
  for (const [id, svc] of Object.entries(services)) {
    if (svc.queue) svc.auto = true
    if (svc.auto === undefined) svc.auto = referenced.has(id)
  }

  return {
    services,
    models,
    providerServices,
    idleUnloadMs: posInt(input.idleUnloadMs, DEFAULT_IDLE_UNLOAD_MS),
    adoptPollMs: posInt(input.adoptPollMs, DEFAULT_ADOPT_POLL_MS),
    readyPollMs: posInt(input.readyPollMs, DEFAULT_READY_POLL_MS),
  }
}

/** Read inline config + optional JSON file, then normalise. */
export function loadConfig(inline) {
  const inlineObj = isObject(inline) ? inline : {}
  const explicitPath = typeof inlineObj.configPath === 'string' && inlineObj.configPath
    ? inlineObj.configPath
    : join(dshHome(), 'model-console', 'config.json')
  let fileObj = {}
  if (existsSync(explicitPath)) {
    try {
      fileObj = JSON.parse(readFileSync(explicitPath, 'utf8').replace(/^\uFEFF/, ''))
    } catch (error) {
      throw new Error(`cannot parse config file ${explicitPath}: ${error.message}`)
    }
    if (!isObject(fileObj)) throw new Error(`config file ${explicitPath} must contain a JSON object`)
  }
  // Inline keys override file keys (services/models are replaced as a whole).
  const merged = { ...fileObj, ...inlineObj }
  delete merged.configPath
  return normalizeConfig(merged)
}
