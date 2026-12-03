import type { McpServer } from '@agentclientprotocol/sdk/unstable'

/** Shape of a server entry accepted by pi's `registerMcpServer` / `mcp.json`. */
export type PiMcpServerConfig = {
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
}

export type PiMcpServerEntry = {
  name: string
  config: PiMcpServerConfig
}

export type SkippedMcpServer = {
  name: string
  reason: string
}

export type PiMcpServerPlan = {
  servers: PiMcpServerEntry[]
  skipped: SkippedMcpServer[]
}

/** pi rejects anything outside this set (see pi docs: MCP Servers). */
const VALID_SERVER_NAME = /^[A-Za-z0-9_-]+$/

/**
 * Translate ACP `mcpServers` into pi MCP server registrations.
 *
 * Unsupported transports and names pi would reject are reported instead of
 * failing the whole session: one bad entry from the client must not make the
 * session unusable.
 */
export function planPiMcpServers(servers: readonly McpServer[] | null | undefined): PiMcpServerPlan {
  const plan: PiMcpServerPlan = { servers: [], skipped: [] }
  const seen = new Set<string>()

  for (const server of servers ?? []) {
    const name = typeof server?.name === 'string' ? server.name.trim() : ''

    if (!name) {
      plan.skipped.push({ name: '(unnamed)', reason: 'missing name' })
      continue
    }

    if (!VALID_SERVER_NAME.test(name)) {
      plan.skipped.push({ name, reason: 'pi allows only letters, digits, "-" and "_" in server names' })
      continue
    }

    // pi treats names that differ only in "-" vs "_" as the same server.
    const key = name.replace(/-/gu, '_')
    if (seen.has(key)) {
      plan.skipped.push({ name, reason: 'duplicate name after pi normalizes "-" and "_"' })
      continue
    }

    if ('command' in server && typeof server.command === 'string' && server.command.trim()) {
      seen.add(key)
      plan.servers.push({
        name,
        config: {
          command: server.command,
          args: Array.isArray(server.args) ? [...server.args] : [],
          ...(server.env?.length ? { env: envToRecord(server.env) } : {})
        }
      })
      continue
    }

    if ('url' in server && typeof server.url === 'string' && server.url.trim()) {
      if (server.type === 'sse') {
        plan.skipped.push({ name, reason: 'pi does not support the legacy SSE transport' })
        continue
      }

      seen.add(key)
      plan.servers.push({
        name,
        config: {
          url: server.url,
          ...(server.headers?.length ? { headers: headersToRecord(server.headers) } : {})
        }
      })
      continue
    }

    plan.skipped.push({ name, reason: 'unsupported transport (ACP-proxied MCP servers have no pi equivalent)' })
  }

  return plan
}

function envToRecord(env: ReadonlyArray<{ name: string; value: string }>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const entry of env) {
    if (entry?.name) out[entry.name] = entry.value ?? ''
  }
  return out
}

function headersToRecord(headers: ReadonlyArray<{ name: string; value: string }>): Record<string, string> {
  return envToRecord(headers)
}
