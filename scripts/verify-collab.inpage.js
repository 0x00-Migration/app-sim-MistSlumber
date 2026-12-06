// Two collaborators on one canvas, run inside the app's own page context.
//
//   acdev eval sim "$(cat scripts/verify-collab.inpage.js)"
//
// Why in the page and not from a terminal: inside the Dopame runtime the
// realtime port is not a real TCP port. The log says so verbatim —
//   acdev: port 3002 is served through acde, not over TCP
// so `ws://localhost:3002` resolves only for the app's own pages. Here we are
// one of those pages, which is exactly where the two windows live too.
//
// What it does, in the same order a second window would:
//   1. ask /api/auth/socket-token for a one-time token (twice — two clients)
//   2. open two WebSockets to the Socket.IO server and finish the handshake
//   3. both send join-workflow for the same workflow
//   4. expect workflow-state (the canvas) and presence-update (two seats)
//   5. client A moves a block; expect A to get operation-confirmed and B to
//      receive the same workflow-operation
//
// Returns { ok, steps, ... } so `acdev eval` prints the evidence.

(async () => {
  const WORKFLOW = '__WORKFLOW__'
  const WS_URL = 'ws://localhost:3002/socket.io/?EIO=4&transport=websocket'
  const steps = []

  const done = (extra) => Object.assign({ ok: true, steps: steps }, extra || {})
  const stop = (at, detail) => ({ ok: false, failedAt: at, detail: String(detail), steps: steps })

  async function token() {
    const res = await fetch('/api/auth/socket-token', { method: 'POST' })
    const body = await res.json().catch(() => ({}))
    if (!res.ok || !body.token) throw new Error('socket-token -> ' + res.status)
    return body.token
  }

  // A very small Socket.IO v4 client: Engine.IO open, namespace connect, then
  // JSON event frames. Enough for join + operation broadcast, no library needed.
  function client(name, tok) {
    return new Promise((resolve, reject) => {
      const state = { name: name, events: [], ws: null }
      const ws = new WebSocket(WS_URL)
      state.ws = ws
      const timer = setTimeout(() => reject(new Error(name + ': handshake timeout')), 10000)

      ws.onerror = () => {
        clearTimeout(timer)
        reject(new Error(name + ': cannot open ' + WS_URL))
      }
      ws.onmessage = (ev) => {
        const frames = String(ev.data).split('\x1e')
        for (let i = 0; i < frames.length; i++) {
          const p = frames[i]
          if (p === '2') {
            ws.send('3')
            continue
          }
          if (p.indexOf('0') === 0) {
            ws.send('40' + JSON.stringify({ token: tok }))
            continue
          }
          if (p.indexOf('44') === 0) {
            clearTimeout(timer)
            reject(new Error(name + ': token refused ' + p.slice(2)))
            continue
          }
          if (p.indexOf('40') === 0) {
            clearTimeout(timer)
            state.send = (event, payload) => ws.send('42' + JSON.stringify([event, payload]))
            state.wait = (event, ms) =>
              new Promise((res, rej) => {
                const hit = state.events.filter((e) => e.event === event && !e.taken)[0]
                if (hit) {
                  hit.taken = true
                  return res(hit.payload)
                }
                const t = setTimeout(() => rej(new Error(name + ': no "' + event + '" within ' + ms + 'ms, saw ' + (state.events.map((e) => e.event).join(',') || 'nothing'))), ms)
                state.events.push({ event: event, payload: null, taken: true, timer: t, resolve: res })
              })
            resolve(state)
            continue
          }
          if (p.indexOf('42') === 0) {
            let parsed
            try {
              parsed = JSON.parse(p.slice(2))
            } catch (e) {
              continue
            }
            const event = parsed[0]
            const payload = parsed[1]
            const pending = state.events.filter((e) => e.event === event && e.timer)[0]
            if (pending) {
              clearTimeout(pending.timer)
              // Clear the timer before resolving: a resolved waiter must stop
              // matching the next event with the same name.
              pending.timer = null
              pending.taken = true
              pending.resolve(payload)
            } else {
              state.events.push({ event: event, payload: payload, taken: false })
            }
          }
        }
      }
    })
  }

  try {
    const ta = await token()
    const tb = await token()
    steps.push('socket-token: two one-time tokens issued (' + ta.length + ' and ' + tb.length + ' chars)')

    const a = await client('A', ta)
    const b = await client('B', tb)
    steps.push('websocket: both clients finished the Socket.IO handshake')

    a.send('join-workflow', { workflowId: WORKFLOW })
    b.send('join-workflow', { workflowId: WORKFLOW })

    const stateA = await a.wait('workflow-state', 12000)
    const stateB = await b.wait('workflow-state', 12000)
    // The payload is the workflow row with the canvas under `state` when the
    // normalized tables are empty; accept either shape.
    // The canvas may come back as an array or as an id -> block map, so
    // normalise before counting.
    const asList = (value) => (Array.isArray(value) ? value : Object.keys(value || {}).map((k) => value[k]))
    const canvasA = (stateA && (stateA.state || stateA)) || {}
    const canvasB = (stateB && (stateB.state || stateB)) || {}
    const blocks = asList(canvasA.blocks)
    const edges = asList(canvasA.edges)
    if (!blocks.length) return stop('workflow-state', 'no blocks in the state; keys=' + Object.keys(stateA || {}).join(','))
    if (blocks.length !== asList(canvasB.blocks).length) return stop('workflow-state', 'clients disagree on block count')
    steps.push('join-workflow: both clients received workflow-state with ' + blocks.length + ' blocks and ' + edges.length + ' edges')

    const presence = await b.wait('presence-update', 12000)
    if (!Array.isArray(presence) || presence.length < 2) return stop('presence-update', 'room reports ' + (presence && presence.length) + ' seat(s)')
    const names = []
    presence.forEach((p) => {
      if (names.indexOf(p.userName) === -1) names.push(p.userName)
    })
    steps.push('presence-update: room reports ' + presence.length + ' connected socket(s) from ' + names.length + ' distinct name(s): ' + names.join(', '))

    // Step 1 of a drag: broadcast only. The server relays this to the room and
    // deliberately does not answer the sender (no persistence, no confirmation),
    // so the evidence here is what the *other* client receives.
    const target = blocks[0]
    const position = { x: 777, y: 333 }
    a.send('workflow-operation', {
      operation: 'update-position',
      target: 'block',
      payload: { id: target.id, position: position },
      timestamp: Date.now(),
    })

    const relayed = await b.wait('workflow-operation', 15000)
    const moved = relayed && relayed.payload && relayed.payload.position
    if (!moved || moved.x !== position.x || moved.y !== position.y) {
      return stop('workflow-operation', 'client B received ' + JSON.stringify(relayed).slice(0, 140))
    }
    steps.push('workflow-operation: client B received client A move of block "' + (target.name || target.id) + '" to (' + moved.x + ', ' + moved.y + ')')

    // Step 2 of a drag: release, i.e. the same move with commit: true. Now the
    // server persists it and answers the sender with operation-confirmed.
    const operationId = 'verify-' + Date.now()
    a.send('workflow-operation', {
      operation: 'update-position',
      target: 'block',
      payload: { id: target.id, position: position, commit: true },
      timestamp: Date.now(),
      operationId: operationId,
    })
    const confirmed = await a.wait('operation-confirmed', 15000)
    if (!confirmed || confirmed.operationId !== operationId) {
      return stop('operation-confirmed', 'got ' + JSON.stringify(confirmed).slice(0, 140))
    }
    steps.push('operation-confirmed: client A committed the move and the server persisted it (operationId ' + confirmed.operationId + ')')

    // Put the block back where it was, so running this twice leaves the canvas
    // exactly as found.
    const original = target.position || { x: 0, y: 0 }
    const restoreId = 'restore-' + Date.now()
    a.send('workflow-operation', {
      operation: 'update-position',
      target: 'block',
      payload: { id: target.id, position: original, commit: true },
      timestamp: Date.now(),
      operationId: restoreId,
    })
    const restored = await a.wait('operation-confirmed', 15000)
    steps.push('restore: block "' + (target.name || target.id) + '" put back to (' + original.x + ', ' + original.y + '), ' + (restored && restored.operationId === restoreId ? 'persisted' : 'NOT persisted'))

    a.ws.close()
    b.ws.close()
    return done({ workflow: WORKFLOW, blocks: blocks.length, participants: presence.length })
  } catch (err) {
    return stop('exception', (err && err.message) || err)
  }
})()
