import type {
  AgentContext,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification
} from '@agentclientprotocol/sdk/unstable'

/**
 * The client-facing surface this adapter needs.
 *
 * SDK 2.x exposes client methods as generic `request` / `notify` calls on the
 * handler context. Keeping a narrow interface here means the session and
 * translation layers stay independent of that shape (and tests can fake it).
 */
export interface AcpClientConnection {
  sessionUpdate(params: SessionNotification): Promise<void>
  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>
}

export class AgentContextClient implements AcpClientConnection {
  constructor(private readonly ctx: AgentContext) {}

  sessionUpdate(params: SessionNotification): Promise<void> {
    return this.ctx.notify('session/update', params)
  }

  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    return this.ctx.request('session/request_permission', params)
  }
}
