// A tiny OpenAI-compatible model service so Sim's agent blocks can run without
// any API key or network access. Sim's vLLM provider points at it through
// VLLM_BASE_URL, which is why /v1/models and /v1/chat/completions are enough.
import { createServer } from 'node:http'

const port = Number(process.env.MOCK_LLM_PORT || 11434)
const model = process.env.MOCK_LLM_MODEL || 'sim-mock'

const log = (...args) => console.log('[sim-mock-llm]', ...args)

function replyFor(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const lastUser = [...messages].reverse().find((m) => m?.role === 'user')
  const prompt =
    typeof lastUser?.content === 'string'
      ? lastUser.content
      : Array.isArray(lastUser?.content)
        ? lastUser.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join(' ')
        : ''
  const trimmed = prompt.trim().replace(/\s+/g, ' ')
  const preview = trimmed.length > 400 ? `${trimmed.slice(0, 400)}…` : trimmed
  return [
    `Sim mock model (${model}) is running locally.`,
    preview ? `It received: "${preview}"` : 'It received no prompt.',
    'This reply comes from the bundled offline model service, so agent steps work without an API key.',
  ].join('\n')
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        resolve({})
      }
    })
  })
}

function json(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${port}`)

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': '*',
    })
    return res.end()
  }

  if (url.pathname === '/health') return json(res, 200, { ok: true, model })

  if (url.pathname === '/v1/models' && req.method === 'GET') {
    return json(res, 200, {
      object: 'list',
      data: [{ id: model, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'sim' }],
    })
  }

  if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
    const body = await readBody(req)
    const content = replyFor(body)
    const id = `chatcmpl-${Date.now().toString(36)}`
    const created = Math.floor(Date.now() / 1000)
    const usage = {
      prompt_tokens: 32,
      completion_tokens: 48,
      total_tokens: 80,
    }

    if (body?.stream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'access-control-allow-origin': '*',
      })
      const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`)
      send({
        id,
        object: 'chat.completion.chunk',
        created,
        model: body?.model || model,
        choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
      })
      for (const piece of content.match(/[^\n]*\n?|[^\n]+$/g) || [content]) {
        if (!piece) continue
        send({
          id,
          object: 'chat.completion.chunk',
          created,
          model: body?.model || model,
          choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
        })
      }
      send({
        id,
        object: 'chat.completion.chunk',
        created,
        model: body?.model || model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage,
      })
      res.write('data: [DONE]\n\n')
      return res.end()
    }

    return json(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model: body?.model || model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          logprobs: null,
          finish_reason: 'stop',
        },
      ],
      usage,
    })
  }

  return json(res, 404, { error: { message: `no route ${req.method} ${url.pathname}` } })
})

server.listen(port, '127.0.0.1', () => log(`listening on 127.0.0.1:${port} as ${model}`))

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)))
}
