'use client'

import { useEffect } from 'react'

/**
 * Dopame OS integration for Sim.
 *
 * The window is Sim's own Next.js page, so this module talks to the system's
 * `acde:` modules the same way an app page does: they are imported dynamically
 * (through `new Function` so the Next bundler leaves the specifier alone).
 *
 *  - `acde:window`  gives the window a menu bar with "New Window" (the app sets
 *    `multiple: true` and its own id in `open`), so two windows can show the
 *    same canvas and the Socket.IO server syncs them.
 *  - `acde:actions` registers the three actions declared in acde.config.jsonc;
 *    Dopame OS's assistant can create, list and run workflows through them.
 */

type DynImport = (specifier: string) => Promise<any>
const dynImport: DynImport = (specifier) => new Function('s', 'return import(s)')(specifier) as Promise<any>

async function api(path: string, init?: RequestInit) {
  const response = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
    credentials: 'same-origin',
  })
  const text = await response.text()
  let body: any = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  if (!response.ok) {
    const message =
      (body && (body.error || body.message)) || `${response.status} ${response.statusText}`
    throw new Error(typeof message === 'string' ? message : JSON.stringify(message))
  }
  return body
}

async function firstWorkspaceId(): Promise<string> {
  const data = await api('/api/workspaces')
  const list = data?.workspaces || data?.data || []
  if (!list.length) throw new Error('no workspace for this account')
  return list[0].id
}

type Step = {
  blockId: string
  blockName: string
  success: boolean
  output: unknown
  durationMs?: number
}

/** Runs a workflow with the streaming endpoint and collects each block's output. */
async function runWorkflow(workflowId: string, signal?: AbortSignal) {
  const response = await fetch(`/api/workflows/${encodeURIComponent(workflowId)}/execute`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ triggerType: 'manual', stream: true, input: {} }),
    signal,
  })

  if (!response.ok || !response.body) {
    const text = await response.text()
    throw new Error(text || `execution failed with ${response.status}`)
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const steps: Step[] = []
  let success = false
  let duration = 0
  let error: string | null = null

  const handleEvent = (type: string, payload: any) => {
    const data = payload?.data ?? payload
    if (type === 'block:completed') {
      steps.push({
        blockId: data.blockId,
        blockName: data.blockName,
        success: true,
        output: data.output,
        durationMs: data.durationMs,
      })
    } else if (type === 'block:error') {
      steps.push({
        blockId: data.blockId,
        blockName: data.blockName,
        success: false,
        output: data.error,
        durationMs: data.durationMs,
      })
    } else if (type === 'execution:completed') {
      success = Boolean(data.success)
      duration = Number(data.duration) || 0
    } else if (type === 'execution:error') {
      success = false
      error = typeof data.error === 'string' ? data.error : JSON.stringify(data.error)
    }
  }

  const drain = (chunk: string, flush = false) => {
    buffer += chunk
    const blocks = buffer.split('\n\n')
    buffer = flush ? '' : blocks.pop() || ''
    for (const block of blocks) {
      let type = ''
      let dataLine = ''
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) type = line.slice(6).trim()
        else if (line.startsWith('data:')) dataLine += line.slice(5).trim()
      }
      if (!dataLine) continue
      try {
        const payload = JSON.parse(dataLine)
        // Sim writes `data: {"type":"block:completed",…}` (no `event:` line),
        // so the frame's own `type` field is the event name.
        handleEvent(type || payload?.type || 'message', payload)
      } catch {
        // ignore malformed frames
      }
    }
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    drain(decoder.decode(value, { stream: true }))
  }
  drain(decoder.decode(), true)

  return { success, duration, steps, error }
}

export function DopameBridge() {
  useEffect(() => {
    let cancelled = false

    const boot = async () => {
      try {
        const { window: self } = await dynImport('acde:window')
        const { open } = await dynImport('acde:open')
        if (cancelled) return

        self.setMenus([
          {
            name: 'File',
            items: [
              {
                id: 'new-window',
                label: 'New Window',
                shortcut: 'ctrl+n',
                onSelect: () => {
                  open('sim').catch(() => {})
                },
              },
              { type: 'separator' },
              { id: 'close', label: 'Close Window', onSelect: () => self.close() },
            ],
          },
        ])
      } catch {
        // Running in a plain browser (next dev outside Dopame): no menus.
      }

      try {
        const { actions } = await dynImport('acde:actions')
        if (cancelled) return

        actions.handle('list_workflows', async () => {
          const data = await api('/api/workflows')
          const workflows = (data?.data || data?.workflows || []).map((w: any) => ({
            id: w.id,
            name: w.name,
            workspaceId: w.workspaceId || '',
            updatedAt: w.updatedAt || '',
          }))
          return { ok: true, output: { workflows } }
        })

        actions.handle('create_workflow', async (args: any) => {
          const name = typeof args?.name === 'string' && args.name.trim() ? args.name.trim() : 'New Workflow'
          const withStarterBlocks = args?.withStarterBlocks !== false
          const workspaceId = typeof args?.workspaceId === 'string' && args.workspaceId
            ? args.workspaceId
            : await firstWorkspaceId()

          const created = await api('/api/dopame/workflows', {
            method: 'POST',
            body: JSON.stringify({ name, workspaceId, withStarterBlocks }),
          })

          return {
            ok: true,
            output: {
              workflowId: created.workflowId,
              url: created.url,
              blocks: created.blocks || [],
            },
          }
        })

        actions.handle('run_workflow', async (args: any, call: any) => {
          if (typeof args?.workflowId !== 'string' || !args.workflowId) {
            return { error: { code: 'bad_args', message: 'workflowId is required' } }
          }
          const result = await runWorkflow(args.workflowId, call?.signal)
          if (result.error && !result.steps.length) {
            return { error: { code: 'execution_failed', message: result.error } }
          }
          return { ok: true, output: result }
        })
      } catch {
        // No acde:actions outside Dopame OS.
      }
    }

    void boot()
    return () => {
      cancelled = true
    }
  }, [])

  return null
}
