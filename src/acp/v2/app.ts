import { agent as createAgentApp, RequestError } from '@agentclientprotocol/sdk/experimental/v2/unstable'
import type { AgentApp, AgentContext, InitializeResponse } from '@agentclientprotocol/sdk/experimental/v2/unstable'
import type { InitializeResponse as V1InitializeResponse } from '@agentclientprotocol/sdk/unstable'
import { PiAcpAgent } from '../agent.js'
import { V2ClientConnection } from './connection.js'
import { toV2ConfigOptions } from './translate.js'

type V2App = {
  app: AgentApp
  getAgent: () => PiAcpAgent | undefined
}

/**
 * ACP v2 surface. It reuses the v1 session core and translates the wire shape:
 * v2 renames auth methods, moves config options to `configId`, requires
 * `messageId` on chunks and prompt responses, and has no session modes.
 */
export function createV2AgentApp(): V2App {
  const app = createAgentApp({ name: 'pi-acp (v2)' })
  let impl: PiAcpAgent | undefined
  const promptCache = new Map<string, { fingerprint: string; response: { messageId: string } }>()

  const connection = (ctx: AgentContext): V2ClientConnection =>
    new V2ClientConnection(ctx, () => {
      const sessionId = (ctx as unknown as { sessionId?: string }).sessionId
      return (sessionId && impl?.lastMessageId(sessionId)) || crypto.randomUUID()
    })

  const agentImpl = (ctx: AgentContext): PiAcpAgent => {
    impl ??= new PiAcpAgent(connection(ctx), { protocolVersion: 2 })
    return impl
  }

  app.onConnect(conn => {
    impl = new PiAcpAgent(connection(conn.client), { protocolVersion: 2 })
  })

  app.onRequest('initialize', async ({ params, client }) => {
    const terminalAuth = params.capabilities?.auth?.terminal != null
    const result = await agentImpl(client).initialize({
      protocolVersion: 1,
      clientCapabilities: {
        auth: { terminal: terminalAuth },
        _meta: params.capabilities?._meta
      }
    } as never)

    return toV2InitializeResponse(result as V1InitializeResponse, terminalAuth)
  })

  app.onRequest('auth/login', async ({ params, client }) => {
    await agentImpl(client).authenticate({ methodId: params.methodId } as never)
    return {}
  })

  app.onRequest('auth/logout', async ({ client }) => {
    await agentImpl(client).logout({})
    return {}
  })

  app.onRequest('session/new', async ({ params, client }) => {
    assertSupportedMcpServers(params.mcpServers)
    const res = await agentImpl(client).newSession({
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      additionalDirectories: params.additionalDirectories
    } as never)

    return {
      sessionId: res.sessionId,
      configOptions: toV2ConfigOptions(res.configOptions ?? [])
    }
  })

  app.onRequest('session/resume', async ({ params, client }) => {
    const replayFrom = params.replayFrom as { type?: string; cursorId?: string } | null | undefined
    if (replayFrom && replayFrom.type !== 'start') {
      // We do not retain replay cursors; an unissued cursor must be rejected.
      throw RequestError.invalidParams(`Unsupported replayFrom cursor: ${replayFrom.cursorId ?? replayFrom.type}`)
    }

    const res = await agentImpl(client).resumeSession({
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      additionalDirectories: params.additionalDirectories
    } as never)

    // Current-state snapshot: v2 clients expect the session state before the response.
    // History replay is optional (retention escape hatch), so none is sent.
    await client.notify('session/update', {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'state_update', state: 'idle' }
    })

    return { configOptions: toV2ConfigOptions(res.configOptions ?? []) }
  })

  app.onRequest('session/fork', async ({ params, client }) => {
    const res = await agentImpl(client).forkSession({
      sessionId: params.sessionId,
      cwd: params.cwd,
      cursorId: params.cursorId ?? null,
      mcpServers: params.mcpServers ?? [],
      additionalDirectories: params.additionalDirectories
    } as never)

    return {
      sessionId: res.sessionId,
      configOptions: toV2ConfigOptions(res.configOptions ?? [])
    }
  })

  app.onRequest('session/close', async ({ params, client }) => {
    // Must settle before responding: close cancels in-flight work, and the
    // cancelled idle has to reach the client before the close response.
    await agentImpl(client).closeSession({ sessionId: params.sessionId } as never)
    return {}
  })

  app.onRequest('session/list', async ({ params, client }) => {
    const res = await agentImpl(client).listSessions({
      cwd: params.cwd,
      cursor: params.cursor
    } as never)

    return { sessions: res.sessions, nextCursor: res.nextCursor ?? null }
  })

  app.onRequest('session/delete', async ({ params, client }) => {
    await agentImpl(client).deleteSession({ sessionId: params.sessionId } as never)
    return {}
  })

  app.onRequest('session/set_config_option', async ({ params, client }) => {
    const res = await agentImpl(client).setSessionConfigOption({
      sessionId: params.sessionId,
      configId: params.configId,
      value: params.value
    } as never)

    return { configOptions: toV2ConfigOptions(res.configOptions ?? []) }
  })

  app.onRequest('session/prompt', async ({ params, client }) => {
    assertSupportedPrompt(params.prompt)

    // Idempotency keys are scoped to their session.
    const key = params.idempotencyKey ? `${params.sessionId}:${params.idempotencyKey}` : undefined
    const fingerprint = JSON.stringify(params.prompt)
    const cached = key ? promptCache.get(key) : undefined
    if (cached) {
      // A reused key must never insert a second message, whatever the payload.
      return cached.response
    }

    const userMessageId = crypto.randomUUID()
    await client.notify('session/update', {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'user_message', messageId: userMessageId, content: params.prompt }
    })

    const agent = agentImpl(client)
    const promptText = params.prompt
      .filter((block): block is { type: 'text'; text: string } => (block as { type?: string }).type === 'text')
      .map(block => block.text)
      .join('\n')

    // Adapter-side commands (e.g. /status) never start a pi turn, so the
    // session core emits no state transitions; v2 clients still need them.
    const builtin = agent.isBuiltinCommand(promptText)
    if (builtin) {
      await client.notify('session/update', {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'state_update', state: 'running' } as never
      })
    }

    const res = await agent.prompt({
      sessionId: params.sessionId,
      prompt: params.prompt
    } as never)

    if (builtin) {
      await client.notify('session/update', {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'state_update', state: 'idle', stopReason: res.stopReason } as never
      })
    }

    // The v2 response is an acceptance receipt: its messageId is the inserted
    // user message, not the assistant reply. v2 has no stopReason on the
    // response; the turn ends with an idle state update.
    const response = { messageId: userMessageId }
    if (key) promptCache.set(key, { fingerprint, response })
    return response
  })

  app.onNotification('session/cancel', ({ params, client }) => {
    return agentImpl(client).cancel({ sessionId: params.sessionId } as never)
  })

  return { app, getAgent: () => impl }
}

const SUPPORTED_MCP_TRANSPORTS = new Set(['stdio', 'http'])

function assertSupportedMcpServers(servers: readonly { name?: string; type?: string }[] | undefined): void {
  const seen = new Set<string>()
  for (const server of servers ?? []) {
    const transport = server.type ?? 'stdio'
    if (!SUPPORTED_MCP_TRANSPORTS.has(transport)) {
      throw RequestError.invalidParams(`Unsupported MCP transport: ${transport}`)
    }
    const name = server.name ?? ''
    if (seen.has(name)) {
      throw RequestError.invalidParams(`Duplicate MCP server name: ${name}`)
    }
    seen.add(name)
  }
}

const SUPPORTED_PROMPT_BLOCKS = new Set(['text', 'image', 'resource_link', 'resource'])

function assertSupportedPrompt(blocks: readonly { type: string }[]): void {
  for (const block of blocks) {
    if (!SUPPORTED_PROMPT_BLOCKS.has(block?.type)) {
      throw RequestError.invalidParams(`Unsupported prompt content type: ${block?.type}`)
    }
  }
}

function toV2InitializeResponse(res: V1InitializeResponse, terminalAuth: boolean): InitializeResponse {
  const authMethods = terminalAuth
    ? (res.authMethods ?? []).map(method => {
        const source = method as unknown as {
          id?: string
          methodId?: string
          name: string
          description?: string | null
        }
        return {
          type: 'terminal' as const,
          methodId: source.id ?? source.methodId ?? 'pi_terminal_login',
          name: source.name,
          ...(source.description ? { description: source.description } : {}),
          args: ['--terminal-login'],
          env: []
        }
      })
    : undefined

  return {
    protocolVersion: 2,
    info: res.agentInfo ?? { name: 'pi-acp', title: 'pi ACP adapter', version: '0.0.0' },
    capabilities: {
      session: {
        prompt: { image: {}, embeddedContext: {} },
        mcp: { stdio: {}, http: {} },
        delete: {},
        additionalDirectories: {},
        fork: {}
      }
    },
    ...(authMethods ? { authMethods } : {})
  } as InitializeResponse
}
