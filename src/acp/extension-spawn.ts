import { MCP_CONFIG_ENV, type McpBridge } from './mcp-bridge.js'
import type { PlanBridge } from './plan-bridge.js'

export type ExtensionSpawnParams = {
  extensionPaths?: string[]
  env?: Record<string, string>
  cleanupDirs?: string[]
}

/**
 * Compose the spawn parameters for the extensions pi-acp loads into a session.
 * Returns an empty object when there is nothing to load, so callers keep their
 * spawn params unchanged (and tests can assert on the exact shape).
 */
export function buildExtensionSpawnParams(
  mcpBridge: McpBridge | null | undefined,
  planBridge: PlanBridge | null | undefined
): ExtensionSpawnParams {
  const extensionPaths: string[] = []
  const cleanupDirs: string[] = []

  if (mcpBridge) {
    extensionPaths.push(mcpBridge.extensionPath)
    cleanupDirs.push(mcpBridge.dir)
  }

  if (planBridge) {
    extensionPaths.push(planBridge.extensionPath)
    cleanupDirs.push(planBridge.dir)
  }

  if (extensionPaths.length === 0) return {}

  return {
    extensionPaths,
    cleanupDirs,
    ...(mcpBridge ? { env: { [MCP_CONFIG_ENV]: mcpBridge.configFile } } : {})
  }
}
