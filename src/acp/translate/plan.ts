import type { PlanEntry, PlanEntryPriority, PlanEntryStatus, SessionUpdate } from '@agentclientprotocol/sdk/unstable'

/**
 * Translate the `todo` tool arguments from the plan bridge into an ACP plan
 * update. Returns null when the arguments do not describe a usable plan.
 */
export function planFromTodoArgs(args: unknown): SessionUpdate | null {
  const todos = (args as { todos?: unknown } | null | undefined)?.todos
  if (!Array.isArray(todos)) return null

  const entries: PlanEntry[] = []
  for (const todo of todos) {
    if (!todo || typeof todo !== 'object') continue
    const record = todo as { content?: unknown; status?: unknown; priority?: unknown }
    const content = typeof record.content === 'string' ? record.content.trim() : ''
    if (!content) continue

    entries.push({
      content,
      status: toStatus(record.status),
      priority: toPriority(record.priority)
    })
  }

  if (entries.length === 0) return null

  return { sessionUpdate: 'plan', entries }
}

function toStatus(value: unknown): PlanEntryStatus {
  return value === 'in_progress' || value === 'completed' ? value : 'pending'
}

function toPriority(value: unknown): PlanEntryPriority {
  return value === 'high' || value === 'low' ? value : 'medium'
}
