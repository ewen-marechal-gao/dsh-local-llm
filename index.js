'use strict'
/**
 * dsh-local-llm — démarre un LLM local (llama.cpp / llama-server) au boot de DSH,
 * en mode détaché et idempotent, et expose un panneau de configuration (GUI + API HTTP)
 * pour choisir le modèle, régler le contexte, la quantification du cache KV, la vision,
 * le MTP et relancer le serveur. Le contexte est synchronisé avec la config du modèle
 * dans le profil DSH (ligne `llm-pi-ai`).
 *
 * Plugin EXTERNE : aucun import `@deepseek-ai/*`, aucune lecture par pipe
 * (stdio redirigé vers un descripteur de fichier), journal avant tout require.
 */
const { spawn } = require('node:child_process')
const http = require('node:http')
const { appendFileSync, existsSync, openSync, closeSync, statSync, writeFileSync, readFileSync } = require('node:fs')
const { join, isAbsolute, resolve } = require('node:path')

const LOG = join(__dirname, 'auto-start.log')
const PATCH = join(__dirname, 'cordis.patch.yml')
const PANEL = join(__dirname, 'panel.html')
const MAX_LOG = 512 * 1024

function log (message) {
  try {
    try { if (statSync(LOG).size > MAX_LOG) writeFileSync(LOG, `[${new Date().toISOString()}] log tronqué (512 Ko)\n`) } catch {}
    appendFileSync(LOG, `[${new Date().toISOString()}] ${message}\n`)
  } catch { /* un journal en échec ne doit jamais empêcher DSH de démarrer */ }
}

log('=== chargement du module ===')

exports.name = 'local-llm'

// ── Arrêt du serveur à la fermeture de DSH ──────────────────────────────────
// Le serveur est lancé détaché (il survit au rechargement du plugin). Pour qu'il
// s'arrête à la fermeture de DSH, on tue l'enfant actif sur `exit` / SIGINT /
// SIGTERM. Le disposer de l'effet, lui, ne doit PAS le faire : il s'exécute aussi
// lors des rechargements (HMR) — on éviterait un double (re)lancement à chaque
// « Appliquer ».
let activeChild = null
let exitHookInstalled = false

function installExitHook () {
  if (exitHookInstalled) return
  exitHookInstalled = true
  const kill = () => {
    try { if (activeChild && activeChild.pid) activeChild.kill() } catch {}
  }
  process.on('exit', kill)
  process.on('SIGINT', () => { kill(); process.exit(0) })
  process.on('SIGTERM', () => { kill(); process.exit(0) })
}

installExitHook()

const CTX_CHOICES = [65536, 131072, 262144, 524288, 1048576]
const KV_CHOICES = ['q8_0', 'q6_K', 'q5_0', 'q4_0', 'q3_K', 'q2_K']
const MAX_TOKENS_CHOICES = [4096, 8192, 16384, 32768, 65536, 131072]

/** Lecture défensive : valeur brute ou référence `.get()` (pas de schéma Schemastery). */
function cfg (value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'object' && typeof value.get === 'function') {
    try { const v = value.get(); return v === undefined || v === null ? fallback : v } catch { return fallback }
  }
  return value
}

function num (value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function resolvePath (p, base) {
  if (typeof p !== 'string' || p.trim() === '') return ''
  return isAbsolute(p) ? p : resolve(base, p)
}

exports.apply = function apply (ctx, config) {
  const c = (config && typeof config === 'object') ? config : {}

  const exe = join(__dirname, '..', 'llama-server.exe')
  const checkUrl = String(cfg(c.checkUrl, 'http://127.0.0.1:8080/v1/models'))
  const checkTimeoutMs = num(cfg(c.checkTimeoutMs, 3000), 3000)
  const maxRetries = num(cfg(c.maxRetries, 60), 60)
  const retryDelayMs = num(cfg(c.retryDelayMs, 2000), 2000)
  const stopOnUnload = cfg(c.stopOnUnload, false) === true
  const panelPort = num(cfg(c.panelPort, 8792), 8792)
  const profileDir = String(cfg(c.profileDir, process.cwd()))

  // ── Modèles : config par modèle ────────────────────────────────────────────
  const rawModels = (c.models && typeof c.models === 'object') ? c.models : {}
  const models = {}
  for (const [id, m] of Object.entries(rawModels)) {
    const mm = (m && typeof m === 'object' && typeof m.get === 'function') ? (m.get() || {}) : (m || {})
    const fullMmproj = resolvePath(cfg(mm.mmprojPath, ''), join(__dirname, '..'))
    models[id] = {
      modelPath: resolvePath(cfg(mm.modelPath, ''), join(__dirname, '..')),
      ctxSize: num(cfg(mm.ctxSize, 524288), 524288),
      maxTokens: num(cfg(mm.maxTokens, 16384), 16384),
      cacheTypeK: String(cfg(mm.cacheTypeK, 'q4_0')),
      cacheTypeV: String(cfg(mm.cacheTypeV, 'q4_0')),
      fullMmproj,
      vision: fullMmproj !== '' && existsSync(fullMmproj),
      mtp: cfg(mm.mtp, false) === true,
      extraArgs: Array.isArray(mm.extraArgs) ? mm.extraArgs.map(String) : []
    }
  }

  const state = {
    models,
    currentId: String(cfg(c.currentModel, Object.keys(models)[0] || '')),
    child: null,
    disposed: false,
    inFlight: false
  }

  /** La config du modèle actif (retombe sur le premier modèle si l'id est inconnu). */
  function cur () {
    return state.models[state.currentId] || Object.values(state.models)[0] || null
  }

  async function isRunning () {
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), checkTimeoutMs)
    try { return (await fetch(checkUrl, { signal: ac.signal })).ok } catch { return false } finally { clearTimeout(t) }
  }

  function buildArgs () {
    const m = cur()
    if (!m) return []
    const args = [
      '--model', m.modelPath,
      '--device', 'Vulkan0',
      '--gpu-layers', '999',
      '--ctx-size', String(m.ctxSize),
      '--cache-type-k', m.cacheTypeK,
      '--cache-type-v', m.cacheTypeV,
      '--flash-attn', 'auto',
      '--jinja',
      '--alias', state.currentId,
      '--host', '127.0.0.1',
      '--port', '8080',
      '--parallel', '1'
    ]
    if (m.vision && m.fullMmproj && existsSync(m.fullMmproj)) args.push('--mmproj', m.fullMmproj)
    if (m.mtp) args.push('--spec-type', 'draft-mtp', '--spec-draft-n-max', '2')
    for (const a of m.extraArgs) args.push(a)
    return args
  }

  function startServer () {
    if (state.child) return false
    if (!existsSync(exe)) { log('ERREUR : llama-server.exe introuvable : ' + exe); return false }
    const m = cur()
    if (!m || !m.modelPath || !existsSync(m.modelPath)) { log('ERREUR : modèle introuvable : ' + (m && m.modelPath)); return false }

    const outFd = openSync(join(__dirname, 'llama-server.log'), 'a')
    const args = buildArgs()
    log('lancement : ' + exe + ' ' + args.join(' '))
    try {
      state.child = spawn(exe, args, {
        cwd: join(__dirname, '..'),
        detached: true,
        windowsHide: true,
        stdio: ['ignore', outFd, outFd]
      })
      activeChild = state.child
    } finally { closeSync(outFd) }
    state.child.on('error', (e) => log('spawn erreur : ' + e.message))
    state.child.on('exit', (code) => { log('serveur terminé (code ' + code + ')'); state.child = null; activeChild = null })
    state.child.unref()
    return true
  }

  async function waitReady () {
    for (let i = 1; i <= maxRetries; i++) {
      if (state.disposed) return false
      if (await isRunning()) { log('serveur prêt après ' + i + ' tentative(s)'); return true }
      await new Promise((r) => setTimeout(r, retryDelayMs))
    }
    log('DÉLAI DÉPASSÉ (' + maxRetries + ' tentatives) — voir llama-server.log')
    return false
  }

  async function startIfNeeded () {
    if (state.inFlight) return
    state.inFlight = true
    try {
      if (await isRunning()) { log('serveur déjà en marche — rien à faire'); return }
      startServer()
      await waitReady()
    } finally { state.inFlight = false }
  }

  function stopServer () {
    const child = state.child
    state.child = null
    activeChild = null
    if (child) { try { child.kill() } catch {} }
    if (process.platform === 'win32') {
      const tk = spawn('taskkill', ['/IM', 'llama-server.exe', '/F'], { stdio: 'ignore' })
      tk.on('error', () => {})
    }
    log('arrêt du serveur demandé')
  }

  async function waitPortFree (timeoutMs = 15000) {
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      if (!(await isRunning())) return true
      await new Promise((r) => setTimeout(r, 500))
    }
    log("ATTENTION : le port 8080 ne s'est pas libéré après arrêt")
    return false
  }

  // ── Lecture/écriture du profil DSH (ligne `llm-pi-ai`) ─────────────────────
  /** Liste des modèles déclarés dans le profil (`llm-pi-ai.providers.*.models`). */
  function readProfileModels () {
    let text
    try { text = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8') } catch { return [] }
    const lines = text.split(/\r?\n/)
    const start = lines.findIndex((l) => /^- id: llm-pi-ai\s*$/.test(l))
    if (start === -1) return []
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) { if (/^(- id:|- insert:)/.test(lines[i])) { end = i; break } }

    const out = []
    let inModels = false
    let modelIndent = -1
    for (let i = start; i < end; i++) {
      const line = lines[i]
      if (/^\s*models:\s*$/.test(line)) { inModels = true; continue }
      if (!inModels) continue
      const m = line.match(/^(\s*)- id:\s*([^\s'"]+)\s*$/)
      if (m) {
        modelIndent = m[1].length
        const entry = { id: m[2] }
        for (let j = i + 1; j < end; j++) {
          const l2 = lines[j]
          const mi = l2.match(/^(\s*)- id:/)
          if (mi && mi[1].length === modelIndent) break
          const nm = l2.match(/^\s*name:\s*(.+?)\s*$/)
          if (nm && entry.name === undefined) entry.name = nm[1].replace(/^['"]|['"]$/g, '')
          const cw = l2.match(/^\s*contextWindow:\s*(\d+)\s*$/)
          if (cw) entry.contextWindow = Number(cw[1])
          const mt = l2.match(/^\s*maxTokens:\s*(\d+)\s*$/)
          if (mt) entry.maxTokens = Number(mt[1])
        }
        out.push(entry)
      }
    }
    return out
  }

  /** Synchronise un champ numérique (`contextWindow`, `maxTokens`, …) d'un modèle dans le profil DSH. */
  function writeProfileField (id, field, value) {
    let text
    try { text = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8') } catch { return false }
    const lines = text.split(/\r?\n/)
    const start = lines.findIndex((l) => /^- id: llm-pi-ai\s*$/.test(l))
    if (start === -1) return false
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) { if (/^(- id:|- insert:)/.test(lines[i])) { end = i; break } }
    const idRe = new RegExp('^\\s*- id: ' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$')
    const fieldRe = new RegExp('^(\\s*)' + field + ':\\s*\\d+\\s*$')

    for (let i = start; i < end; i++) {
      if (!idRe.test(lines[i])) continue
      const indent = (lines[i].match(/^\s*/) || [''])[0]
      // 1. remplacer un champ existant
      for (let j = i + 1; j < end; j++) {
        if (lines[j].startsWith(indent + '- id:')) break
        const m = lines[j].match(fieldRe)
        if (m) {
          lines[j] = m[1] + field + ': ' + value
          try { writeFileSync(join(profileDir, 'cordis.patch.yml'), lines.join('\n'), 'utf8'); log('profil : ' + field + ' ' + id + ' -> ' + value); return true } catch (e) { log('ERREUR écriture profil : ' + e.message); return false }
        }
      }
      // 2. sinon l'insérer après la ligne `name:` (ou après l'id)
      let insertAt = i
      for (let j = i + 1; j < end; j++) {
        if (lines[j].startsWith(indent + '- id:')) break
        if (/^\s*name:/.test(lines[j])) { insertAt = j; break }
      }
      lines.splice(insertAt + 1, 0, indent + '  ' + field + ': ' + value)
      try { writeFileSync(join(profileDir, 'cordis.patch.yml'), lines.join('\n'), 'utf8'); log('profil : ' + field + ' ' + id + ' inséré -> ' + value); return true } catch (e) { log('ERREUR écriture profil : ' + e.message); return false }
    }
    return false
  }

  /** Réécrit le bloc modèles (`currentModel` + `models`) dans cordis.patch.yml. */
  function writeModelBlock () {
    let text
    try { text = readFileSync(PATCH, 'utf8') } catch { return false }
    const debut = '# >>> BLOC MODELES'
    const fin = '# <<< BLOC MODELES'
    const i1 = text.indexOf(debut)
    const i2 = text.indexOf(fin)
    if (i1 < 0 || i2 < 0 || i2 < i1) { log('ERREUR : marqueurs modèles absents'); return false }

    const indent = '        '
    const out = []
    out.push(indent + "currentModel: '" + state.currentId + "'")
    out.push(indent + 'models:')
    for (const [id, m] of Object.entries(state.models)) {
      out.push(indent + '  ' + id + ':')
      out.push(indent + "    modelPath: '" + m.modelPath + "'")
      out.push(indent + '    ctxSize: ' + m.ctxSize)
      out.push(indent + '    maxTokens: ' + m.maxTokens)
      out.push(indent + "    cacheTypeK: '" + m.cacheTypeK + "'")
      out.push(indent + "    cacheTypeV: '" + m.cacheTypeV + "'")
      out.push(indent + "    mmprojPath: '" + (m.vision ? m.fullMmproj : '') + "'")
      out.push(indent + '    mtp: ' + (m.mtp ? 'true' : 'false'))
      out.push(indent + '    extraArgs: [' + m.extraArgs.map((a) => "'" + a + "'").join(', ') + ']')
    }

    try {
      writeFileSync(PATCH, text.slice(0, i1) + debut + '\n' + out.join('\n') + '\n' + indent + text.slice(i2), 'utf8')
      log('bloc modèles réécrit dans cordis.patch.yml')
      return true
    } catch (e) { log('ERREUR écriture ' + PATCH + ' : ' + e.message); return false }
  }

  /** Applique une surcharge de config (validée), réécrit les fichiers, redémarre. */
  async function restartWith (next) {
    if (next) {
      if (typeof next.modelId === 'string' && state.models[next.modelId]) state.currentId = next.modelId
      const m = cur()
      if (m) {
        if (CTX_CHOICES.includes(Number(next.ctxSize))) m.ctxSize = Number(next.ctxSize)
        if (MAX_TOKENS_CHOICES.includes(Number(next.maxTokens))) m.maxTokens = Number(next.maxTokens)
        if (KV_CHOICES.includes(String(next.cacheTypeK))) m.cacheTypeK = String(next.cacheTypeK)
        if (KV_CHOICES.includes(String(next.cacheTypeV))) m.cacheTypeV = String(next.cacheTypeV)
        if (typeof next.vision === 'boolean') m.vision = next.vision
        if (typeof next.mtp === 'boolean') m.mtp = next.mtp
        if (Array.isArray(next.extraArgs)) m.extraArgs = next.extraArgs.map(String)
      }
    }
    stopServer()
    await waitPortFree()
    state.disposed = false
    state.inFlight = false
    if (!startServer()) return { ok: false, error: 'lancement impossible (voir auto-start.log)' }
    const ready = await waitReady()
    // Persister + synchroniser SEULEMENT après un redémarrage réussi : écrire
    // AVANT déclenche un rechargement du plugin (le patch de bundle change), qui
    // relance un second llama-server pendant que le premier charge encore → deux
    // poids en VRAM → ErrorOutOfDeviceMemory. L'écriture APRÈS évite la course.
    if (ready) {
      const m = cur()
      if (m) {
        writeProfileField(state.currentId, 'contextWindow', m.ctxSize)
        writeProfileField(state.currentId, 'maxTokens', m.maxTokens)
      }
      writeModelBlock()
    }
    return { ok: true, running: true, ready, pid: state.child ? state.child.pid : null, config: publicConfig() }
  }

  function publicConfig (id) {
    const m = id ? state.models[id] : cur()
    if (!m) return null
    return {
      modelId: id || state.currentId,
      ctxSize: m.ctxSize,
      maxTokens: m.maxTokens,
      cacheTypeK: m.cacheTypeK,
      cacheTypeV: m.cacheTypeV,
      vision: m.vision,
      mtp: m.mtp,
      extraArgs: (m.extraArgs || []).slice()
    }
  }

  // ── Effet de boot : démarrage automatique, sans bloquer DSH ────────────────
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      void startIfNeeded()
      return () => {
        state.disposed = true
        if (stopOnUnload) { stopServer() } else { log('disposer : le serveur reste en marche (détaché)') }
      }
    }, 'local-llm')
  } else {
    void startIfNeeded()
  }

  // ── API HTTP (serveur dédié sur port fixe localhost) ───────────────────────
  function json (res, code, obj) {
    const body = JSON.stringify(obj)
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  }

  async function readJsonBody (req) {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return {} }
  }

  async function stateHandler (req, res) {
    if (req.method !== 'GET') { json(res, 405, { error: 'method not allowed' }); return }
    const running = await isRunning()
    let model = state.currentId
    if (running) {
      try {
        const r = await fetch(checkUrl, { signal: AbortSignal.timeout(checkTimeoutMs) })
        const j = await r.json()
        model = (j.data && j.data[0] && j.data[0].id) || state.currentId
      } catch {}
    }
    const configs = {}
    for (const id of Object.keys(state.models)) configs[id] = publicConfig(id)
    json(res, 200, {
      running,
      model,
      pid: state.child ? state.child.pid : null,
      currentModel: state.currentId,
      models: Object.keys(state.models),
      configs,
      profileModels: readProfileModels()
    })
  }

  async function configHandler (req, res) {
    if (req.method !== 'POST') { json(res, 405, { error: 'method not allowed' }); return }
    const body = await readJsonBody(req)
    if (body.ctxSize !== undefined && !CTX_CHOICES.includes(Number(body.ctxSize))) { json(res, 400, { error: 'ctxSize invalide (puissances de 2 de 65536 à 1048576)' }); return }
    if (body.maxTokens !== undefined && !MAX_TOKENS_CHOICES.includes(Number(body.maxTokens))) { json(res, 400, { error: 'maxTokens invalide' }); return }
    if (body.cacheTypeK !== undefined && !KV_CHOICES.includes(String(body.cacheTypeK))) { json(res, 400, { error: 'cacheTypeK invalide' }); return }
    if (body.cacheTypeV !== undefined && !KV_CHOICES.includes(String(body.cacheTypeV))) { json(res, 400, { error: 'cacheTypeV invalide' }); return }
    if (body.modelId !== undefined && typeof body.modelId !== 'string') { json(res, 400, { error: 'modelId invalide' }); return }
    const result = await restartWith({
      modelId: body.modelId,
      ctxSize: body.ctxSize,
      maxTokens: body.maxTokens,
      cacheTypeK: body.cacheTypeK,
      cacheTypeV: body.cacheTypeV,
      vision: body.vision,
      mtp: body.mtp,
      extraArgs: body.extraArgs
    })
    if (!result.ok) { json(res, 500, result); return }
    json(res, 200, { ok: true, message: 'configuration appliquée, serveur redémarré', running: result.running, ready: result.ready, pid: result.pid, config: result.config })
  }

  async function restartHandler (req, res) {
    if (req.method !== 'POST') { json(res, 405, { error: 'method not allowed' }); return }
    const result = await restartWith(null)
    if (!result.ok) { json(res, 500, result); return }
    json(res, 200, { ok: true, message: 'serveur redémarré', running: result.running, ready: result.ready, pid: result.pid, config: result.config })
  }

  function panelHandler (req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { json(res, 405, { error: 'method not allowed' }); return }
    try {
      const html = readFileSync(PANEL, 'utf8')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(req.method === 'HEAD' ? undefined : html)
    } catch (e) { res.writeHead(404); res.end() }
  }

  const routes = new Map([
    ['/dsh-local-llm/panel', panelHandler],
    ['/dsh-local-llm/api/state', stateHandler],
    ['/dsh-local-llm/api/config', configHandler],
    ['/dsh-local-llm/api/restart', restartHandler]
  ])

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      const server = http.createServer((req, res) => {
        const pathname = (req.url || '/').split('?')[0]
        const handler = routes.get(pathname)
        if (handler) {
          Promise.resolve(handler(req, res)).catch((e) => {
            try { json(res, 500, { error: String((e && e.message) || e) }) } catch {}
          })
        } else {
          json(res, 404, { error: 'not found' })
        }
      })
      server.on('error', (e) => log('panneau HTTP : ' + e.message))
      server.listen(panelPort, '127.0.0.1', () => {
        log('panneau HTTP sur http://127.0.0.1:' + panelPort + '/dsh-local-llm/panel')
      })
      return () => { try { server.close() } catch {} }
    }, 'local-llm: panel server')
  }
}
