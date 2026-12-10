'use strict'
/**
 * dsh-local-llm — démarre llama.cpp (llama-server) au boot de DSH,
 * en mode détaché et idempotent, et expose une petite GUI (panneau HTML + API HTTP)
 * pour régler le contexte, la quantification du cache KV, la vision et relancer le
 * serveur sans éditer les fichiers à la main.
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

const CTX_CHOICES = [65536, 131072, 262144, 524288, 1048576]
const KV_CHOICES = ['q8_0', 'q6_K', 'q5_0', 'q4_0', 'q3_K', 'q2_K']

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

/** Résout un chemin relatif contre `base` ; chaîne vide conservée telle quelle. */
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

  // ── État mutable : la GUI peut changer le bloc modèle à chaud ──────────────
  const state = {
    modelPath: resolvePath(cfg(c.modelPath, ''), join(__dirname, '..')),
    alias: String(cfg(c.alias, 'qwen4-35b-a3b')),
    ctxSize: num(cfg(c.ctxSize, 524288), 524288),
    cacheTypeK: String(cfg(c.cacheTypeK, 'q4_0')),
    cacheTypeV: String(cfg(c.cacheTypeV, 'q4_0')),
    fullMmproj: resolvePath(cfg(c.mmprojPath, ''), join(__dirname, '..')),
    extraArgs: Array.isArray(c.extraArgs) ? c.extraArgs.map(String) : [],
    mtp: cfg(c.mtp, false) === true,
    child: null,
    disposed: false,
    inFlight: false
  }
  state.vision = state.fullMmproj !== '' && existsSync(state.fullMmproj)

  async function isRunning () {
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), checkTimeoutMs)
    try { return (await fetch(checkUrl, { signal: ac.signal })).ok } catch { return false } finally { clearTimeout(t) }
  }

  function buildArgs () {
    const args = [
      '--model', state.modelPath,
      '--device', 'Vulkan0',
      '--gpu-layers', '999',
      '--ctx-size', String(state.ctxSize),
      '--cache-type-k', state.cacheTypeK,
      '--cache-type-v', state.cacheTypeV,
      '--flash-attn', 'auto',
      '--jinja',
      '--alias', state.alias,
      '--host', '127.0.0.1',
      '--port', '8080',
      '--parallel', '1'
    ]
    if (state.vision && state.fullMmproj && existsSync(state.fullMmproj)) args.push('--mmproj', state.fullMmproj)
    if (state.mtp) args.push('--spec-type', 'draft-mtp', '--spec-draft-n-max', '2')
    for (const a of state.extraArgs) args.push(a)
    return args
  }

  function startServer () {
    if (state.child) return
    if (!existsSync(exe)) { log('ERREUR : llama-server.exe introuvable : ' + exe); return false }
    if (!state.modelPath || !existsSync(state.modelPath)) { log('ERREUR : modèle introuvable : ' + state.modelPath); return false }

    const outFd = openSync(join(__dirname, 'llama-server.log'), 'a')
    const args = buildArgs()
    log('lancement : ' + exe + ' ' + args.join(' '))
    try {
      state.child = spawn(exe, args, {
        cwd: join(__dirname, '..'),
        detached: true,          // survit à l'arrêt de DSH
        windowsHide: true,       // pas de fenêtre
        stdio: ['ignore', outFd, outFd]  // descripteur de fichier, JAMAIS un pipe
      })
    } finally { closeSync(outFd) }
    state.child.on('error', (e) => log('spawn erreur : ' + e.message))
    state.child.on('exit', (code) => { log('serveur terminé (code ' + code + ')'); state.child = null })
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

  async function startIfNeeded () {   // idempotent : deux instances se disputeraient le port
    if (state.inFlight) return
    state.inFlight = true
    try {
      if (await isRunning()) { log('serveur déjà en marche — rien à faire'); return }
      startServer()
      await waitReady()
    } finally { state.inFlight = false }
  }

  /** Arrête le serveur, qu'il soit notre enfant ou un orphelin d'une session DSH précédente. */
  function stopServer () {
    const child = state.child
    state.child = null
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
    log('ATTENTION : le port 8080 ne s\'est pas libéré après arrêt')
    return false
  }

  /** Réécrit le bloc modèle (entre les marqueurs) dans cordis.patch.yml. */
  function writeModelBlock () {
    let text
    try { text = readFileSync(PATCH, 'utf8') } catch (e) { log('ERREUR lecture ' + PATCH + ' : ' + e.message); return false }
    const debut = '# >>> BLOC MODELE'
    const fin = '# <<< BLOC MODELE'
    const i1 = text.indexOf(debut)
    const i2 = text.indexOf(fin)
    if (i1 < 0 || i2 < 0 || i2 < i1) { log('ERREUR : marqueurs ' + debut + ' / ' + fin + ' absents de ' + PATCH); return false }

    const indent = '        '
    const extra = state.extraArgs.map((a) => "'" + a + "'").join(', ')
    const bloc = [
      indent + "modelPath: '" + state.modelPath + "'",
      indent + "alias: '" + state.alias + "'",
      indent + 'ctxSize: ' + state.ctxSize,
      indent + "cacheTypeK: '" + state.cacheTypeK + "'",
      indent + "cacheTypeV: '" + state.cacheTypeV + "'",
      indent + "mmprojPath: '" + (state.vision ? state.fullMmproj : '') + "'",
      indent + 'mtp: ' + (state.mtp ? 'true' : 'false'),
      indent + 'extraArgs: [' + extra + ']'
    ].join('\n')

    try {
      writeFileSync(PATCH, text.slice(0, i1) + debut + '\n' + bloc + '\n' + indent + text.slice(i2), 'utf8')
      log('bloc modèle réécrit dans cordis.patch.yml')
      return true
    } catch (e) { log('ERREUR écriture ' + PATCH + ' : ' + e.message); return false }
  }

  /** Applique une surcharge de config (validée), réécrit le fichier, redémarre. */
  async function restartWith (next) {
    if (next) {
      if (CTX_CHOICES.includes(Number(next.ctxSize))) state.ctxSize = Number(next.ctxSize)
      if (KV_CHOICES.includes(String(next.cacheTypeK))) state.cacheTypeK = String(next.cacheTypeK)
      if (KV_CHOICES.includes(String(next.cacheTypeV))) state.cacheTypeV = String(next.cacheTypeV)
      if (typeof next.vision === 'boolean') state.vision = next.vision
      if (typeof next.mtp === 'boolean') state.mtp = next.mtp
      if (typeof next.alias === 'string' && next.alias.trim()) state.alias = next.alias.trim()
      if (Array.isArray(next.extraArgs)) state.extraArgs = next.extraArgs.map(String)
      if (!writeModelBlock()) return { ok: false, error: 'écriture de cordis.patch.yml impossible' }
    }
    stopServer()
    await waitPortFree()
    state.disposed = false
    state.inFlight = false
    if (!startServer()) return { ok: false, error: 'lancement impossible (voir auto-start.log)' }
    const ready = await waitReady()
    return { ok: true, running: true, ready, pid: state.child ? state.child.pid : null, config: publicConfig() }
  }

  function publicConfig () {
    return {
      alias: state.alias,
      ctxSize: state.ctxSize,
      cacheTypeK: state.cacheTypeK,
      cacheTypeV: state.cacheTypeV,
      vision: state.vision,
      mtp: state.mtp,
      extraArgs: state.extraArgs.slice()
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

  // ── API HTTP (servie par le serveur web de DSH) ────────────────────────────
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
    let model = state.alias
    if (running) {
      try {
        const r = await fetch(checkUrl, { signal: AbortSignal.timeout(checkTimeoutMs) })
        const j = await r.json()
        model = (j.data && j.data[0] && j.data[0].id) || state.alias
      } catch {}
    }
    json(res, 200, { running, model, pid: state.child ? state.child.pid : null, config: publicConfig() })
  }

  async function configHandler (req, res) {
    if (req.method !== 'POST') { json(res, 405, { error: 'method not allowed' }); return }
    const body = await readJsonBody(req)
    if (body.ctxSize !== undefined && !CTX_CHOICES.includes(Number(body.ctxSize))) { json(res, 400, { error: 'ctxSize invalide (puissances de 2 de 65536 à 1048576)' }); return }
    if (body.cacheTypeK !== undefined && !KV_CHOICES.includes(String(body.cacheTypeK))) { json(res, 400, { error: 'cacheTypeK invalide' }); return }
    if (body.cacheTypeV !== undefined && !KV_CHOICES.includes(String(body.cacheTypeV))) { json(res, 400, { error: 'cacheTypeV invalide' }); return }
    const result = await restartWith({
      ctxSize: body.ctxSize,
      cacheTypeK: body.cacheTypeK,
      cacheTypeV: body.cacheTypeV,
      vision: body.vision,
      alias: body.alias,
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
    } catch (e) {
      res.writeHead(404); res.end()
    }
  }

  // ── Panneau + API HTTP : serveur dédié sur un port fixe (localhost) ────────
  // Le port est FIXE pour que le bouton client ouvre une URL http(s) stable.
  // `ctx.webServer` sert sur un port dynamique et `window.location.origin` vaut
  // `dsh-app://app` dans le renderer de bureau — inutilisable pour l'onglet « browser ».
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
