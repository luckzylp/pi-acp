import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import type { SessionConfigOption, SessionUpdate, ToolCallContent } from '@agentclientprotocol/sdk/unstable'

/**
 * Translate a v1 `session/update` payload into the v2 shape.
 *
 * The session core emits v1 updates; serving v2 reuses it and rewrites the wire
 * format here. Updates with no v2 equivalent return null and are dropped.
 */
export function toV2SessionUpdate(update: SessionUpdate, fallbackMessageId: string): v2.SessionUpdate | null {
  // v2-only updates emitted by the session core (state transitions).
  if ((update as { sessionUpdate: string }).sessionUpdate === 'state_update') {
    return update as unknown as v2.SessionUpdate
  }

  switch (update.sessionUpdate) {
    case 'user_message_chunk':
    case 'agent_message_chunk':
    case 'agent_thought_chunk':
      return {
        sessionUpdate: update.sessionUpdate,
        messageId: (update as { messageId?: string | null }).messageId ?? fallbackMessageId,
        content: update.content as unknown as v2.ContentBlock
      } as v2.SessionUpdate

    case 'tool_call':
    case 'tool_call_update':
      return {
        sessionUpdate: 'tool_call_update',
        toolCallId: update.toolCallId,
        ...(update.title !== undefined ? { title: update.title } : {}),
        ...(update.kind !== undefined ? { kind: update.kind } : {}),
        ...(update.status !== undefined ? { status: update.status } : {}),
        ...(update.content !== undefined ? { content: toV2ToolCallContent(update.content) } : {}),
        ...(update.locations !== undefined ? { locations: update.locations } : {}),
        ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
        ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {})
      } as v2.SessionUpdate

    case 'plan':
      return {
        sessionUpdate: 'plan_update',
        plan: { type: 'items', planId: 'session-plan', entries: update.entries }
      } as v2.SessionUpdate

    case 'usage_update':
      return {
        sessionUpdate: 'usage_update',
        used: update.used,
        size: update.size,
        ...(update.cost !== undefined ? { cost: update.cost } : {})
      } as v2.SessionUpdate

    case 'session_info_update':
      // A placeholder (no title, no timestamp) carries no information in v2.
      if (!update.title && !(update as { updatedAt?: string | null }).updatedAt) return null
      return {
        sessionUpdate: 'session_info_update',
        title: update.title ?? null,
        updatedAt: (update as { updatedAt?: string | null }).updatedAt ?? null
      } as v2.SessionUpdate

    case 'available_commands_update':
      return {
        sessionUpdate: 'available_commands_update',
        availableCommands: update.availableCommands.map(command => ({
          type: 'command',
          name: command.name,
          description: command.description,
          ...(command.input?.hint ? { input: { type: 'text', hint: command.input.hint } } : {})
        }))
      } as v2.SessionUpdate

    case 'config_option_update':
      return {
        sessionUpdate: 'config_option_update',
        configOptions: toV2ConfigOptions(update.configOptions)
      } as v2.SessionUpdate

    // v1-only: v2 has no session modes.
    case 'current_mode_update':
      return null

    default:
      return null
  }
}

/**
 * v2 renamed a select group's id from `group` to `groupId`; the session core emits the v1 shape.
 */
function toV2SelectOptions(options: unknown): unknown {
  if (!Array.isArray(options)) return options

  return options.map(entry => {
    if (!entry || typeof entry !== 'object') return entry
    const record = entry as Record<string, unknown>
    if (!('group' in record) || !Array.isArray(record.options)) return entry
    const { group, ...rest } = record
    return { ...rest, groupId: group }
  })
}

export function toV2ConfigOptions(options: readonly SessionConfigOption[]): v2.SessionConfigOption[] {
  return options.map(option => {
    const { id, ...rest } = option as SessionConfigOption & Record<string, unknown>
    const translated = rest.type === 'select' ? { ...rest, options: toV2SelectOptions(rest.options) } : rest
    return { ...translated, configId: id } as unknown as v2.SessionConfigOption
  })
}

function toV2ToolCallContent(content: readonly ToolCallContent[] | null): v2.ToolCallContent[] | null {
  if (!content) return null

  return content.map(item => {
    if (item.type === 'diff') {
      return {
        type: 'diff',
        changes: [
          {
            operation: item.oldText === null ? 'add' : 'modify',
            path: item.path,
            ...(item.oldText !== null ? { oldText: item.oldText } : {}),
            newText: item.newText
          }
        ],
        patch: null
      } as unknown as v2.ToolCallContent
    }

    return item as unknown as v2.ToolCallContent
  })
}
