// A PostgreSQL wire-protocol front end for Sim's bundled PGlite.
//
// Why not @electric-sql/pglite-socket as-is: PGlite holds a single unnamed
// prepared statement for the whole instance, because there is one Postgres
// session behind every socket. postgres.js (which Sim uses with prepare: false)
// sends a parameterised query in two steps: Parse + Describe + Flush, wait for
// the parameter types, then Bind + Execute + Sync, where the Bind names the
// unnamed statement the Parse created. Another connection running in that gap
// replaces the statement, and the Bind then fails with 08P01 in
// exec_bind_message ("bind message supplies 2 parameters, but prepared
// statement requires 0"). A page load fires a dozen API calls at once, so
// single-row lookups failed at random.
//
// This server gives each connection the engine for a whole request: it holds
// PGlite until the batch that ends the request (Sync, a simple Query, or
// Terminate), so no other connection can slip its Parse into the gap. Requests
// still take turns, which costs nothing - PGlite executes one statement at a
// time anyway - and a connection inside a transaction keeps the engine until it
// commits or rolls back.
import { createServer } from 'node:net'
import { Buffer } from 'node:buffer'

const MSG_SYNC = 0x53 // 'S'
const MSG_QUERY = 0x51 // 'Q' - simple query, a request on its own
const MSG_FLUSH = 0x48 // 'H' - wants the answer now; the request is not over
const MSG_TERMINATE = 0x58 // 'X'
const MSG_COPY_DONE = 0x63 // 'c'
const MSG_COPY_FAIL = 0x66 // 'f'
const MSG_PASSWORD = 0x70 // 'p' - sent during startup
const MAX_BATCH_BYTES = 8 * 1024 * 1024
const HOLD_LIMIT_MS = 30_000

const SSL_REQUEST = 80877103
const CANCEL_REQUEST = 80877102
const PROTOCOL_3 = 196608

const log = (...args) => console.log('[sim-postgres]', ...args)

// Readable dump of the message types in one batch, for SIM_PG_DEBUG=1.
function batchTypes(bytes) {
  if (bytes.length >= 8 && bytes.readInt32BE(4) === PROTOCOL_3) return 'Startup'
  const types = []
  let at = 0
  while (at + 5 <= bytes.length) {
    const length = bytes.readInt32BE(at + 1)
    if (length < 4 || at + 1 + length > bytes.length) break
    types.push(String.fromCharCode(bytes[at]))
    at += 1 + length
  }
  return types.join('') || '?'
}

export function createPgServer({ db, port, host = '127.0.0.1', maxConnections = 24 }) {
  let engineQueue = Promise.resolve()
  let owner = null // the connection holding the engine, or null
  let connections = 0
  let nextId = 1

  // One batch at a time: PGlite is a single Postgres instance in one thread.
  function withEngine(fn) {
    const run = engineQueue.then(fn, fn)
    engineQueue = run.then(
      () => {},
      () => {}
    )
    return run
  }

  function errorResponse(message) {
    const body = Buffer.concat([
      Buffer.from([0x45]), // ErrorResponse
      Buffer.alloc(4),
      Buffer.from('SFATAL\0', 'utf8'),
      Buffer.from('C08P01\0', 'utf8'),
      Buffer.from(`M${message}\0`, 'utf8'),
      Buffer.from([0x00]),
    ])
    body.writeInt32BE(body.length - 1, 1)
    return body
  }

  function handleConnection(socket) {
    const id = nextId++
    let buffer = Buffer.alloc(0)
    let batch = Buffer.alloc(0)
    let started = false
    let closed = false
    let chain = Promise.resolve()

    connections += 1
    socket.setNoDelay(true)
    socket.setKeepAlive(true, 30_000)

    const finish = () => {
      if (closed) return
      closed = true
      connections -= 1
      if (owner === id) {
        owner = null
        void withEngine(async () => {
          try {
            if (db.isInTransaction()) await db.exec('ROLLBACK')
          } catch {}
        })
      }
    }

    async function runBatch(bytes, endsRequest, bypassOwner = false) {
      const deadline = Date.now() + HOLD_LIMIT_MS
      while (!bypassOwner && !closed && owner !== null && owner !== id) {
        if (Date.now() > deadline) {
          log(`connection #${id}: engine held too long, taking it back`)
          owner = null
          await withEngine(async () => {
            try {
              if (db.isInTransaction()) await db.exec('ROLLBACK')
            } catch {}
          })
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
      if (closed) return

      await withEngine(async () => {
        if (!bypassOwner && owner !== null && owner !== id) return
        if (process.env.SIM_PG_DEBUG === '1') {
          log(`#${id} batch ${batchTypes(bytes)} (${bytes.length}B) tx=${db.isInTransaction()}`)
        }
        try {
          await db.execProtocolRawStream(bytes, {
            onRawData: (chunk) => {
              const out = Buffer.from(chunk)
              if (out.length > 0 && !closed && socket.writable) socket.write(out)
            },
          })
        } finally {
          if (bypassOwner) return
          if (owner === null || owner === id) {
            owner = db.isInTransaction() || !endsRequest ? id : null
          }
        }
      })
    }

    async function pump() {
      while (!closed) {
        // The startup packet has no type byte: int32 length, then the version.
        if (!started) {
          if (buffer.length < 8) return
          const length = buffer.readInt32BE(0)
          const code = buffer.readInt32BE(4)
          if (code === SSL_REQUEST) {
            buffer = buffer.subarray(8)
            socket.write(Buffer.from('N'))
            continue
          }
          if (code === CANCEL_REQUEST) {
            socket.end()
            return
          }
          if (code !== PROTOCOL_3) {
            socket.write(errorResponse('unsupported protocol version'))
            socket.end()
            return
          }
          if (buffer.length < length) return
          const startup = Buffer.from(buffer.subarray(0, length))
          buffer = buffer.subarray(length)
          started = true
          await runBatch(startup, true)
          continue
        }

        if (buffer.length < 5) return
        const type = buffer[0]
        const total = 1 + buffer.readInt32BE(1)
        if (total < 5) {
          socket.destroy()
          return
        }
        if (buffer.length < total) return

        const message = Buffer.from(buffer.subarray(0, total))
        buffer = buffer.subarray(total)

        if (type === MSG_PASSWORD) {
          // No password is configured; let PGlite answer what was asked.
          await runBatch(message, true)
          continue
        }

        batch = batch.length === 0 ? message : Buffer.concat([batch, message])

        const endsRequest =
          type === MSG_SYNC ||
          type === MSG_QUERY ||
          type === MSG_TERMINATE ||
          type === MSG_COPY_DONE ||
          type === MSG_COPY_FAIL ||
          batch.length >= MAX_BATCH_BYTES
        const flushOnly = type === MSG_FLUSH
        if (!endsRequest && !flushOnly) continue

        const toRun = batch
        batch = Buffer.alloc(0)
        await runBatch(toRun, endsRequest)
        if (type === MSG_TERMINATE) {
          socket.end()
          return
        }
      }
    }

    const schedule = () => {
      chain = chain.then(pump).catch((error) => {
        log(`connection #${id} failed: ${String(error?.message || error)}`)
        try {
          socket.write(errorResponse('internal protocol error'))
        } catch {}
        socket.destroy()
        finish()
      })
    }

    socket.on('data', (chunk) => {
      if (closed) return
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      schedule()
    })
    socket.on('error', () => finish())
    socket.on('close', () => finish())
  }

  const server = createServer((socket) => {
    if (connections >= maxConnections) {
      socket.destroy()
      return
    }
    handleConnection(socket)
  })

  return {
    server,
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.off('error', reject)
          resolve()
        })
      })
      log(`listening on ${host}:${port}`)
    },
    async stop() {
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
