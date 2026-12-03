import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type PlanBridge = {
  dir: string
  extensionPath: string
}

export function isPlanToolEnabled(): boolean {
  const raw = process.env.PI_ACP_PLAN_TOOL
  if (raw === undefined) return true
  return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase())
}

/**
 * pi has no built-in todo/plan tool, so ACP `plan` updates would never fire.
 * This bridge adds a small `todo` tool; the adapter translates its arguments
 * into ACP plan updates (see `planFromTodoArgs`).
 */
export function createPlanBridge(): PlanBridge | null {
  if (!isPlanToolEnabled()) return null

  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-plan-'))
  const extensionPath = join(dir, 'plan-tool.js')
  writeFileSync(extensionPath, PLAN_TOOL_SOURCE, 'utf-8')
  return { dir, extensionPath }
}

export function disposePlanBridge(bridge: PlanBridge | null | undefined): void {
  if (!bridge) return
  try {
    rmSync(bridge.dir, { recursive: true, force: true })
  } catch {
    // best effort; the directory lives in the OS temp dir
  }
}

export const PLAN_TOOL_SOURCE = `const todoParameters = {
  type: "object",
  properties: {
    todos: {
      type: "array",
      description: "The complete todo list, in order. Always send every item, not a delta.",
      items: {
        type: "object",
        properties: {
          content: { type: "string", description: "What needs to be done" },
          status: { type: "string", enum: ["pending", "in_progress", "completed"] },
          priority: { type: "string", enum: ["high", "medium", "low"] }
        },
        required: ["content", "status"],
        additionalProperties: false
      }
    }
  },
  required: ["todos"],
  additionalProperties: false
}

export default function registerPlanTool(pi) {
  pi.registerTool({
    name: "todo",
    label: "Todo",
    description:
      "Record or update the task plan for the current session. Call it before starting a multi-step task and after finishing each step. Always send the complete list.",
    parameters: todoParameters,
    async execute(_toolCallId, params) {
      const todos = Array.isArray(params?.todos) ? params.todos : []
      const done = todos.filter(todo => todo?.status === "completed").length
      return {
        content: [{ type: "text", text: "Plan updated: " + done + "/" + todos.length + " completed." }],
        details: { todos }
      }
    }
  })
}
`
