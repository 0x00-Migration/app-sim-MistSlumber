import { db } from '@sim/db'
import { workflow } from '@sim/db/schema'
import { type NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getBlock } from '@/blocks'
import type { SubBlockConfig } from '@/blocks/types'
import { getSession } from '@/lib/auth'
import { createLogger } from '@/lib/logs/console/logger'
import { getUserEntityPermissions } from '@/lib/permissions/utils'
import { getBlockOutputs } from '@/lib/workflows/block-outputs'
import { saveWorkflowToNormalizedTables } from '@/lib/workflows/db-helpers'

/**
 * Dopame OS addition: create a workflow, optionally with the three blocks the
 * competition's core list asks for (trigger → agent → function) already placed
 * and wired. Used by the declared `create_workflow` action; it is a normal
 * authenticated API route, so it obeys the same workspace permissions as the
 * rest of the app.
 */

const logger = createLogger('DopameWorkflowCreate')

const BodySchema = z.object({
  name: z.string().min(1).max(200).optional().default('New Workflow'),
  workspaceId: z.string().min(1),
  withStarterBlocks: z.boolean().optional().default(true),
})

type BlockStateLike = {
  id: string
  type: string
  name: string
  position: { x: number; y: number }
  subBlocks: Record<string, { id: string; type: string; value: unknown }>
  outputs: Record<string, any>
  enabled: boolean
  horizontalHandles: boolean
  advancedMode: boolean
  triggerMode: boolean
  height: number
  layout: Record<string, unknown>
  data: Record<string, unknown>
}

function initialValue(config: SubBlockConfig): unknown {
  if (config.defaultValue !== undefined) return config.defaultValue
  if (config.type === 'input-format') {
    return [{ id: crypto.randomUUID(), name: '', type: 'string', value: '', collapsed: false }]
  }
  if (config.type === 'table') return []
  return null
}

function makeBlock(
  type: string,
  name: string,
  position: { x: number; y: number },
  overrides: Record<string, unknown> = {},
  triggerMode = false
): BlockStateLike {
  const config = getBlock(type)
  if (!config) throw new Error(`unknown block type ${type}`)

  const subBlocks: BlockStateLike['subBlocks'] = {}
  for (const subBlock of config.subBlocks) {
    subBlocks[subBlock.id] = {
      id: subBlock.id,
      type: subBlock.type,
      value: (subBlock.id in overrides ? overrides[subBlock.id] : initialValue(subBlock)) as any,
    }
  }

  return {
    id: crypto.randomUUID(),
    type,
    name,
    position,
    subBlocks,
    outputs: getBlockOutputs(type, subBlocks as any, triggerMode) as any,
    enabled: true,
    horizontalHandles: true,
    advancedMode: false,
    triggerMode,
    height: 0,
    layout: {},
    data: {},
  }
}

export async function POST(request: NextRequest) {
  const session = await getSession()
  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const parsed = BodySchema.safeParse(await request.json().catch(() => ({})))
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid request', details: parsed.error.errors }, { status: 400 })
  }
  const { name, workspaceId, withStarterBlocks } = parsed.data

  const permission = await getUserEntityPermissions(session.user.id, 'workspace', workspaceId)
  if (!permission || permission === 'read') {
    return NextResponse.json({ error: 'Write access to the workspace is required' }, { status: 403 })
  }

  const workflowId = crypto.randomUUID()
  const now = new Date()

  await db.insert(workflow).values({
    id: workflowId,
    userId: session.user.id,
    workspaceId,
    folderId: null,
    name,
    description: '',
    color: '#3972F6',
    lastSynced: now,
    createdAt: now,
    updatedAt: now,
    isDeployed: false,
    runCount: 0,
    variables: {},
  })

  let blocks: string[] = []

  if (withStarterBlocks) {
    const trigger = makeBlock('start_trigger', 'Start', { x: 80, y: 160 }, {}, true)
    const agent = makeBlock('agent', 'Agent', { x: 470, y: 120 }, {
      messages: [{ role: 'user', content: 'Say hello to the user in one short sentence.' }],
      model: 'vllm/sim-mock',
    })
    const fn = makeBlock('function', 'Function', { x: 880, y: 160 }, {
      language: 'javascript',
      code: 'return { ok: true, message: "function block ran" }',
    })

    const edge = (source: string, target: string) => ({
      id: crypto.randomUUID(),
      source,
      target,
      sourceHandle: 'source',
      targetHandle: 'target',
      type: 'default',
      data: {},
    })

    const saved = await saveWorkflowToNormalizedTables(workflowId, {
      blocks: {
        [trigger.id]: trigger,
        [agent.id]: agent,
        [fn.id]: fn,
      },
      edges: [edge(trigger.id, agent.id), edge(agent.id, fn.id)],
      loops: {},
      parallels: {},
    } as any)

    if (!saved.success) {
      logger.error('Failed to save starter blocks', { workflowId, error: saved.error })
      return NextResponse.json({ error: saved.error || 'Failed to save blocks' }, { status: 500 })
    }
    blocks = [trigger.id, agent.id, fn.id]
  }

  return NextResponse.json({
    workflowId,
    url: `/workspace/${workspaceId}/w/${workflowId}`,
    blocks,
  })
}
