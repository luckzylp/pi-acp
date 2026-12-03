import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PiMcpServerEntry } from './mcp.js'

/** Env var the generated extension reads the server list from. */
export const MCP_CONFIG_ENV = 'PI_ACP_MCP_CONFIG'

export type McpBridge = {
  /** Temporary directory holding the extension and its config; remove it with the process. */
  dir: string
  extensionPath: string
  configFile: string
}

/**
 * Materialize the ACP -> pi MCP bridge for one pi process.
 *
 * pi has no CLI flag for MCP servers, but extensions can register them for the
 * session (`pi.registerMcpServer`). The adapter therefore writes a tiny
 * extension plus a JSON config into a temp dir and starts pi with
 * `--extension <file>`, passing the config path through the environment.
 */
export function createMcpBridge(servers: readonly PiMcpServerEntry[]): McpBridge | null {
  if (servers.length === 0) return null

  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-mcp-'))
  const configFile = join(dir, 'servers.json')
  writeFileSync(configFile, JSON.stringify(servers, null, 2), 'utf-8')

  const extensionPath = join(dir, 'mcp-bridge.js')
  writeFileSync(extensionPath, MCP_BRIDGE_SOURCE, 'utf-8')

  return { dir, extensionPath, configFile }
}

export function disposeMcpBridge(bridge: McpBridge | null | undefined): void {
  if (!bridge) return
  try {
    rmSync(bridge.dir, { recursive: true, force: true })
  } catch {
    // best effort; the directory lives in the OS temp dir
  }
}

/**
 * Generated extension source. Kept as a string because the published package
 * only ships `dist/`, and pi loads extensions from a file path.
 */
export const MCP_BRIDGE_SOURCE = `import { readFileSync } from "node:fs"

export default function registerAcpMcpServers(pi) {
  const configPath = process.env.${MCP_CONFIG_ENV}
  if (!configPath) return

  if (typeof pi.registerMcpServer !== "function") {
    console.error("pi-acp: this pi version cannot register MCP servers; ACP mcpServers were ignored")
    return
  }

  let entries
  try {
    entries = JSON.parse(readFileSync(configPath, "utf8"))
  } catch (error) {
    console.error("pi-acp: could not read MCP bridge config: " + (error?.message ?? error))
    return
  }

  if (!Array.isArray(entries)) return

  for (const entry of entries) {
    try {
      pi.registerMcpServer(entry.name, entry.config)
    } catch (error) {
      console.error('pi-acp: failed to register MCP server "' + entry.name + '": ' + (error?.message ?? error))
    }
  }
}
`
