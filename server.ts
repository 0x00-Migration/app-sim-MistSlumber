/**
 * Sim for Dopame OS — backend entry.
 *
 * Sim is a Next.js app plus a Socket.IO collaboration server. This entry is the
 * process the runtime starts. It exports the `fetch` form of a backend — the
 * runtime owns the HTTP server of the app and hands every request here — and
 * brings up what Sim needs around the Next app:
 *
 *   PGlite  — PostgreSQL 17 + pgvector compiled to WebAssembly, on loopback over
 *             the PostgreSQL wire protocol, with Sim's 116 migrations applied on
 *             first start. Data lives in ACDE_APP_DATA.
 *   mock    — an OpenAI-compatible model endpoint, so agent steps run offline.
 *   socket  — Sim's Socket.IO server, which the page reaches as
 *             ws://localhost:3002 (the runtime maps that to this app alone).
 *   next    — Sim's `next build` standalone server on a loopback port; every
 *             request for the app is passed through to it.
 *
 * The first request of a cold start arrives while the database is still
 * initialising, so it is held until Next answers and then passed through. That
 * is why the first window shows the app instead of an empty page or an error.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { connect } from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const HERE =
  (import.meta as any).dir ??
  (import.meta as any).dirname ??
  path.dirname(path.resolve(process.argv[1] ?? '.'))

const DATA_DIR = process.env.ACDE_APP_DATA || process.cwd()
const RUN_DIR = path.join(DATA_DIR, 'sim')
const APP_ROOT = path.join(RUN_DIR, 'app')
const SECRETS_FILE = path.join(RUN_DIR, 'secrets.json')
const REALTIME_PORT = 3002

// Internal ports come from ranges no common service uses by default: the app
// ships its own PostgreSQL and model server, and must not collide with a real
// one already running on the machine.
const PG_PORT_BASE = 15_800
const MOCK_PORT_BASE = 15_900
const NEXT_PORT_BASE = 3110

// The window's page registers handlers for these (components/dopame/bridge);
// naming them here too keeps the package's code and the declared actions in step.
const ACTIONS = ['create_workflow', 'run_workflow', 'list_workflows']

const log = (...args: unknown[]) => console.log('[sim]', ...args)

mkdirSync(RUN_DIR, { recursive: true })

type Secrets = { authSecret: string; encryptionKey: string; internalApiSecret: string }

function loadSecrets(): Secrets {
  try {
    const parsed = JSON.parse(readFileSync(SECRETS_FILE, 'utf8')) as Partial<Secrets>
    if (parsed.authSecret && parsed.encryptionKey && parsed.internalApiSecret) {
      return parsed as Secrets
    }
  } catch {}
  const secrets: Secrets = {
    authSecret: randomBytes(32).toString('hex'),
    encryptionKey: randomBytes(32).toString('hex'),
    internalApiSecret: randomBytes(32).toString('hex'),
  }
  writeFileSync(SECRETS_FILE, JSON.stringify(secrets, null, 2), { mode: 0o600 })
  return secrets
}

const secrets = loadSecrets()

/**
 * Finds a port nothing listens on. Probing by connecting rather than by binding
 * matters here: a bind inside this process is rewritten by the runtime into a
 * socket file, which would announce the port as if the app served it.
 */
function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => {
      socket.destroy()
      resolve(false)
    })
  })
}

async function freePort(start: number, tries = 200): Promise<number> {
  for (let port = start; port < start + tries; port++) {
    if (!(await portInUse(port))) return port
  }
  throw new Error(`no free port from ${start}`)
}

/** The helpers listen on plain loopback TCP, so readiness is a TCP connect. */
function waitForPort(port: number, timeoutMs = 240_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = connect({ port, host: '127.0.0.1' })
      socket.once('connect', () => {
        socket.destroy()
        resolve()
      })
      socket.once('error', () => {
        socket.destroy()
        if (Date.now() > deadline) reject(new Error(`port ${port} did not open in time`))
        else setTimeout(attempt, 250)
      })
    }
    attempt()
  })
}

const children: { name: string; proc: ReturnType<typeof spawn> }[] = []
const relaunches = new Map<string, number>()
const launchSpecs = new Map<string, { script: string; options: any }>()
let shuttingDown = false

function launch(
  name: string,
  script: string,
  options: { env?: Record<string, string>; port?: number; preload?: boolean } = {}
) {
  launchSpecs.set(name, { script, options })
  const runtime = process.execPath
  const isBun = /bun(\.exe)?$/i.test(path.basename(runtime))
  const preloadPath = path.join(HERE, 'acde-listen.js')
  const args: string[] = []

  if (options.preload !== false && existsSync(preloadPath)) {
    const preload = isBun ? preloadPath : pathToFileURL(preloadPath).href
    args.push(isBun ? '--preload' : '--import', preload)
  }
  args.push(script)

  const env: Record<string, string | undefined> = { ...process.env, ...options.env }
  if (options.port) env.PORT = String(options.port)

  const proc = spawn(runtime, args, {
    cwd: RUN_DIR,
    env: env as NodeJS.ProcessEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  proc.stdout?.on('data', (chunk) => process.stdout.write(`[${name}] ${chunk}`))
  proc.stderr?.on('data', (chunk) => process.stderr.write(`[${name}] ${chunk}`))
  proc.on('exit', (code, signal) => {
    log(`${name} exited (code=${code}, signal=${signal})`)
    if (shuttingDown) return
    // A helper that dies takes one part of the app with it; give it a single
    // second chance instead of dragging the whole app into a restart loop.
    const attempts = relaunches.get(name) || 0
    if (attempts < 1) {
      relaunches.set(name, attempts + 1)
      const spec = launchSpecs.get(name)
      if (spec) {
        log(`starting ${name} again`)
        setTimeout(() => launch(name, spec.script, spec.options), 1000)
        return
      }
    }
    log(`${name} is gone; the rest of the app keeps running`)
  })

  children.push({ name, proc })
  return proc
}

function shutdown(reason: string, code = 0): void {
  if (shuttingDown) return
  shuttingDown = true
  log(`shutting down (${reason})`)
  for (const { proc } of children) {
    try {
      proc.kill('SIGTERM')
    } catch {}
  }
  setTimeout(() => {
    for (const { proc } of children) {
      try {
        proc.kill('SIGKILL')
      } catch {}
    }
    process.exit(code)
  }, 2500).unref()
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('uncaughtException', (error) => log('uncaughtException', error))
process.on('unhandledRejection', (error) => log('unhandledRejection', String(error)))

let nextPort = 0
let nextReady = false
let bootError: string | null = null
let ready: Promise<void> | null = null

/** Passes one request to Next and returns its answer as it is. */
async function proxy(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const headers = new Headers(request.headers)
  headers.set('host', `localhost:${nextPort}`)
  headers.set('x-forwarded-host', request.headers.get('host') || 'acde.local')
  headers.set('x-forwarded-proto', 'http')

  const init: RequestInit & { duplex?: string } = {
    method: request.method,
    headers,
    redirect: 'manual',
  }
  if (request.method !== 'GET' && request.method !== 'HEAD' && request.body) {
    init.body = request.body
    init.duplex = 'half'
  }

  const upstream = await fetch(`http://localhost:${nextPort}${url.pathname}${url.search}`, init)

  const outHeaders = new Headers()
  upstream.headers.forEach((value, key) => {
    const name = key.toLowerCase()
    // fetch() has already decoded the body, and the length and framing headers
    // of the upstream response no longer describe what is sent on.
    if (
      name === 'set-cookie' ||
      name === 'content-encoding' ||
      name === 'content-length' ||
      name === 'transfer-encoding' ||
      name === 'connection'
    ) {
      return
    }
    outHeaders.set(key, value)
  })
  const cookies =
    typeof (upstream.headers as any).getSetCookie === 'function'
      ? (upstream.headers as any).getSetCookie()
      : []
  for (const cookie of cookies) outHeaders.append('set-cookie', cookie)

  // Next builds absolute redirects from the host it thinks it is; the window
  // must be sent to the app's own origin instead of the internal port.
  const location = outHeaders.get('location')
  if (location) {
    for (const origin of [`http://localhost:${nextPort}`, `http://127.0.0.1:${nextPort}`]) {
      if (location.startsWith(origin)) {
        outHeaders.set('location', location.slice(origin.length) || '/')
        break
      }
    }
  }

  const type = (outHeaders.get('content-type') || '').toLowerCase()
  if (!type.includes('text/event-stream')) {
    // Everything but a stream is handed over as one buffer: the response then
    // has a length, and the runtime's client is happy with a plain body.
    const body = await upstream.arrayBuffer()
    return new Response(body, { status: upstream.status, headers: outHeaders })
  }

  return new Response(upstream.body, { status: upstream.status, headers: outHeaders })
}

/**
 * Next's standalone server chdir()s into its own directory and writes caches
 * there, so the copy that runs lives in the app's data directory. Files are
 * hard-linked instead of copied: the tree is 230 MB and this runs while the
 * first window is already waiting for the page.
 */
function syncApp(packageNext: string): string {
  const rel = existsSync(path.join(packageNext, 'apps', 'sim', 'server.js')) ? 'apps/sim' : ''
  const pkgBuildId = path.join(packageNext, rel, '.next', 'BUILD_ID')
  const localBuildId = path.join(APP_ROOT, rel, '.next', 'BUILD_ID')
  const same =
    existsSync(pkgBuildId) &&
    existsSync(localBuildId) &&
    readFileSync(pkgBuildId, 'utf8') === readFileSync(localBuildId, 'utf8')

  if (!same) {
    log('installing the web app into the data directory')
    rmSync(APP_ROOT, { recursive: true, force: true })
    cloneTree(packageNext, APP_ROOT)
  }
  return path.join(APP_ROOT, rel, 'server.js')
}

/** Copies a directory tree, hard-linking files where the filesystem allows it. */
function cloneTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name)
    const target = path.join(to, entry.name)

    if (entry.isDirectory()) {
      cloneTree(source, target)
      continue
    }
    if (entry.isSymbolicLink()) {
      try {
        const link = readlinkSync(source)
        try {
          symlinkSync(link, target)
        } catch {
          cpSync(source, target, { recursive: true, verbatimSymlinks: true })
        }
      } catch {
        cpSync(source, target, { recursive: true })
      }
      continue
    }
    try {
      linkSync(source, target)
    } catch {
      copyFileSync(source, target)
    }
  }
}

async function waitForNext(timeoutMs = 240_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://localhost:${nextPort}/login`, {
        headers: { accept: 'text/html' },
        redirect: 'manual',
      })
      await response.arrayBuffer().catch(() => null)
      if (response.status < 500) return
      lastError = new Error(`status ${response.status}`)
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  throw new Error(`next never answered: ${String(lastError)}`)
}

async function boot(): Promise<void> {
  const runtimeDir = path.join(HERE, 'runtime')
  const packageNext = path.join(HERE, 'next')
  const packaged = [
    path.join(packageNext, 'server.js'),
    path.join(packageNext, 'apps', 'sim', 'server.js'),
  ].find((candidate) => existsSync(candidate))

  if (!packaged) throw new Error('next/server.js is missing from the package')

  const nextEntry = syncApp(packageNext)

  const pgLock = path.join(RUN_DIR, 'pg', 'postmaster.pid')
  if (existsSync(pgLock)) {
    try {
      rmSync(pgLock, { force: true })
    } catch {}
  }

  const pgPort = await freePort(PG_PORT_BASE)
  const mockPort = await freePort(MOCK_PORT_BASE)
  nextPort = await freePort(NEXT_PORT_BASE)
  log('ports', { pg: pgPort, mock: mockPort, next: nextPort, realtime: REALTIME_PORT })

  launch('postgres', path.join(runtimeDir, 'pglite', 'server.mjs'), {
    preload: false,
    env: {
      PG_DATA_DIR: path.join(RUN_DIR, 'pg'),
      PG_PORT: String(pgPort),
      PG_MIGRATIONS_DIR: path.join(runtimeDir, 'pglite', 'migrations'),
      PG_MAX_CONNECTIONS: '40',
      NODE_ENV: 'production',
    },
  })
  await waitForPort(pgPort)

  launch('mock-llm', path.join(runtimeDir, 'mock-llm', 'server.mjs'), {
    preload: false,
    env: { MOCK_LLM_PORT: String(mockPort), MOCK_LLM_MODEL: 'sim-mock' },
  })
  await waitForPort(mockPort, 60_000)

  const sharedEnv = {
    NODE_ENV: 'production',
    DATABASE_URL: `postgresql://postgres:postgres@127.0.0.1:${pgPort}/postgres`,
    BETTER_AUTH_URL: 'http://acde.local',
    NEXT_PUBLIC_APP_URL: 'http://acde.local',
    BETTER_AUTH_SECRET: secrets.authSecret,
    ENCRYPTION_KEY: secrets.encryptionKey,
    INTERNAL_API_SECRET: secrets.internalApiSecret,
    NEXT_PUBLIC_SOCKET_URL: `http://localhost:${REALTIME_PORT}`,
    SOCKET_SERVER_URL: `http://localhost:${REALTIME_PORT}`,
    EMAIL_VERIFICATION_ENABLED: 'false',
    BILLING_ENABLED: 'false',
    VLLM_BASE_URL: `http://127.0.0.1:${mockPort}`,
    VLLM_API_KEY: 'sim-local',
    SIM_DATA_DIR: RUN_DIR,
    NEXT_TELEMETRY_DISABLED: '1',
  }

  launch('realtime', path.join(runtimeDir, 'realtime', 'index.mjs'), {
    port: REALTIME_PORT,
    env: sharedEnv,
  })

  launch('next', nextEntry, {
    port: nextPort,
    preload: false,
    env: { ...sharedEnv, HOSTNAME: '127.0.0.1' },
  })

  await waitForPort(nextPort)
  await waitForNext()
  nextReady = true
  log(`Sim is ready; actions: ${ACTIONS.join(', ')}`)
}

ready = boot().catch((error) => {
  bootError = String((error as Error)?.message || error)
  log('failed to start:', bootError)
})

/**
 * Shown only when the cold start outruns the runtime's ten-second patience. It
 * asks the backend when it is ready and then opens the page that was asked for.
 */
function startingPage(request: Request): Response {
  const url = new URL(request.url)
  const target = JSON.stringify(url.pathname + url.search)
  const stage = bootError ? `启动失败：${bootError.replace(/</g, '&lt;')}` : '正在初始化数据库…'
  const html = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>Sim 正在启动</title>
<style>
  body { margin:0; min-height:100vh; display:grid; place-items:center; font:15px/1.6 system-ui,sans-serif; background:#faf9fc; color:#1f1d26 }
  main { text-align:center; max-width:460px; padding:24px }
  h1 { font-size:18px; margin:0 0 8px } p { margin:0; opacity:.75 }
</style></head>
<body><main><h1>Sim 正在启动…</h1><p id="stage">${stage}</p></main>
<script>
(function poll() {
  fetch('/__sim/status', { cache: 'no-store' })
    .then(function (r) { return r.json() })
    .then(function (s) {
      if (s.ready) { location.replace(${target}); return }
      if (s.error) { document.getElementById('stage').textContent = '启动失败：' + s.error }
      setTimeout(poll, 700)
    })
    .catch(function () { setTimeout(poll, 900) })
})()
</script></body></html>`
  return new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  })
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === '/__sim/status') {
      return Response.json({ ready: nextReady, error: bootError })
    }

    if (!nextReady) {
      // A cold start takes a few seconds, and holding the request is what makes
      // the first window show Sim itself. The runtime's own client gives up 10
      // seconds after asking, so a slower start falls back to a page that keeps
      // asking until the app can be served.
      await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 8_000))])
      if (!nextReady) return startingPage(request)
    }

    try {
      return await proxy(request)
    } catch (error) {
      return new Response(`Sim 后端暂时不可用：${String((error as Error)?.message || error)}`, {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      })
    }
  },
}
