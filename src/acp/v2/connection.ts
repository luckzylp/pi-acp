import type { AgentContext } from '@agentclientprotocol/sdk/experimental/v2/unstable'
import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification
} from '@agentclientprotocol/sdk/unstable'
import type { AcpClientConnection } from '../connection.js'
import { toV2SessionUpdate } from './translate.js'

/**
 * Adapts the v1-oriented session core to an ACP v2 client connection.
 */
export class V2ClientConnection implements AcpClientConnection {
  private readonly fallbackIds = new Map<string, string>()

  constructor(
    private readonly ctx: AgentContext,
    private readonly fallbackMessageId: () => string
  ) {}

  async sessionUpdate(params: SessionNotification): Promise<void> {
    let fallback = this.fallbackIds.get(params.sessionId)
    if (!fallback) {
      fallback = this.fallbackMessageId()
      this.fallbackIds.set(params.sessionId, fallback)
    }
    const update = toV2SessionUpdate(params.update, fallback)
    if (!update) return
    await this.ctx.notify('session/update', { sessionId: params.sessionId, update })
  }

  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const toolCall = params.toolCall
    const title = typeof toolCall?.title === 'string' && toolCall.title ? toolCall.title : 'Permission required'
    const description = toolCall?.rawInput === undefined ? null : JSON.stringify(toolCall.rawInput).slice(0, 500)

    return this.ctx.request('session/request_permission', {
      sessionId: params.sessionId,
      title,
      description,
      options: params.options
    }) as Promise<RequestPermissionResponse>
  }
}
