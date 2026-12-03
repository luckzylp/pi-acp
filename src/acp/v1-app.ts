import { agent as createAgentApp } from '@agentclientprotocol/sdk/unstable'
import type { AgentApp, AgentContext } from '@agentclientprotocol/sdk/unstable'
import { PiAcpAgent } from './agent.js'
import { AgentContextClient } from './connection.js'

export type V1App = {
  app: AgentApp
  getAgent: () => PiAcpAgent | undefined
}

export function createV1AgentApp(): V1App {
  const app = createAgentApp({ name: 'pi-acp' })
  let impl: PiAcpAgent | undefined

  app.onConnect(connection => {
    impl = new PiAcpAgent(new AgentContextClient(connection.client))
  })

  function agentImpl(ctx: AgentContext): PiAcpAgent {
    if (impl) return impl
    // Defensive: handlers are documented to run after onConnect, but a client can
    // still hit this if a future SDK change reorders dispatch.
    impl = new PiAcpAgent(new AgentContextClient(ctx))
    return impl
  }

  app.onRequest('initialize', ({ params, client }) => agentImpl(client).initialize(params))
  app.onRequest('authenticate', ({ params, client }) => agentImpl(client).authenticate(params))
  app.onRequest('logout', ({ params, client }) => agentImpl(client).logout(params))

  app.onRequest('session/new', ({ params, client }) => agentImpl(client).newSession(params))
  app.onRequest('session/load', ({ params, client }) => agentImpl(client).loadSession(params))
  app.onRequest('session/resume', ({ params, client }) => agentImpl(client).resumeSession(params))
  app.onRequest('session/fork', ({ params, client }) => agentImpl(client).forkSession(params))
  app.onRequest('session/close', ({ params, client }) => agentImpl(client).closeSession(params))
  app.onRequest('session/list', ({ params, client }) => agentImpl(client).listSessions(params))
  app.onRequest('session/delete', ({ params, client }) => agentImpl(client).deleteSession(params))

  app.onRequest('session/set_mode', ({ params, client }) => agentImpl(client).setSessionMode(params))
  app.onRequest('session/set_config_option', ({ params, client }) => agentImpl(client).setSessionConfigOption(params))

  app.onRequest('session/prompt', ({ params, client }) => agentImpl(client).prompt(params))
  app.onNotification('session/cancel', ({ params, client }) => agentImpl(client).cancel(params))

  return { app, getAgent: () => impl }
}
