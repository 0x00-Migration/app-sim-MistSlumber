// Sim's bundled PostgreSQL: PGlite (PostgreSQL compiled to WebAssembly) exposed
// over the PostgreSQL wire protocol on 127.0.0.1 so that Sim's existing
// postgres.js / drizzle code talks to it unchanged, plus the schema migrations
// that ship with the upstream project applied on first start.
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { vector } from '@electric-sql/pglite-pgvector'
import { createPgServer } from './socket.mjs'

const dataDir = process.env.PG_DATA_DIR || path.join(process.cwd(), 'pgdata')
const port = Number(process.env.PG_PORT || 5432)
const migrationsDir = process.env.PG_MIGRATIONS_DIR || path.join(import.meta.dirname, 'migrations')
const maxConnections = Number(process.env.PG_MAX_CONNECTIONS || 24)

const log = (...args) => console.log('[sim-postgres]', ...args)

async function applyMigrations(db) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS __sim_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `)

  let files = []
  try {
    files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort()
  } catch (error) {
    log('no migrations directory:', migrationsDir, String(error))
    return
  }

  const applied = new Set((await db.query('SELECT name FROM __sim_migrations')).rows.map((r) => r.name))
  let count = 0
  for (const file of files) {
    if (applied.has(file)) continue
    const sql = await readFile(path.join(migrationsDir, file), 'utf8')
    log('applying migration', file)
    await db.exec(sql)
    await db.query('INSERT INTO __sim_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING', [file])
    count += 1
  }
  log(`migrations up to date (${count} applied, ${files.length} total)`)
}

const db = await PGlite.create({ dataDir, extensions: { vector } })
await applyMigrations(db)

const server = createPgServer({ db, port, host: '127.0.0.1', maxConnections })

await server.start()
log(`listening on 127.0.0.1:${port}, data ${dataDir}`)

let stopping = false
async function shutdown(signal) {
  if (stopping) return
  stopping = true
  log(`received ${signal}, shutting down`)
  try {
    await server.stop()
  } catch {}
  try {
    await db.close()
  } catch {}
  process.exit(0)
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('uncaughtException', (error) => log('uncaught exception', error))
process.on('unhandledRejection', (error) => log('unhandled rejection', String(error)))
