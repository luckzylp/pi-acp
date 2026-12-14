import type { SessionNotification } from '@agentclientprotocol/sdk/unstable'
import type { AcpClientConnection } from '../../src/acp/connection.js'
import type { PiRpcEvent, PiSessionStats } from '../../src/pi-rpc/process.js'

type SessionUpdateMsg = SessionNotification

export class FakeAgentSideConnection {
  readonly updates: SessionUpdateMsg[] = []
  readonly permissionRequests: unknown[] = []
  /** Simulates slow ACP delivery so delta batching under backpressure is observable. */
  sessionUpdateDelayMs = 0
  nextPermissionResponse: { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } = {
    outcome: { outcome: 'selected', optionId: 'allow' }
  }

  async sessionUpdate(msg: SessionUpdateMsg): Promise<void> {
    if (this.sessionUpdateDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, this.sessionUpdateDelayMs))
    }
    this.updates.push(msg)
  }

  async requestPermission(
    params: unknown
  ): Promise<{ outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }> {
    this.permissionRequests.push(params)
    return this.nextPermissionResponse
  }
}

export class FakePiRpcProcess {
  private handlers: Array<(ev: PiRpcEvent) => void> = []
  protected exitHandlers: Array<(error: Error) => void> = []

  // spies
  readonly prompts: Array<{ message: string; attachments: unknown[] }> = []
  readonly steers: Array<{ message: string; attachments: unknown[] }> = []
  readonly extensionUiResponses: unknown[] = []
  abortCount = 0
  clearQueueCount = 0
  getSessionStatsCount = 0

  /** What `prompt()` reports back to the session; pi omits it for plain prompts. */
  promptDisposition: 'started' | 'queued' | 'handled' | undefined = undefined

  sessionStats: PiSessionStats = {}
  commands: unknown = { commands: [] }
  /** When set, `getSessionStats()` rejects with this error. */
  sessionStatsError: unknown = null

  onEvent(handler: (ev: PiRpcEvent) => void): () => void {
    this.handlers.push(handler)
    return () => {
      this.handlers = this.handlers.filter(h => h !== handler)
    }
  }

  onExit(handler: (error: Error) => void): () => void {
    this.exitHandlers.push(handler)
    return () => {
      this.exitHandlers = this.exitHandlers.filter(h => h !== handler)
    }
  }

  /** Simulate pi's process going away. */
  exit(error: Error = new Error('pi process exited')): void {
    for (const h of this.exitHandlers) h(error)
  }

  emit(ev: PiRpcEvent) {
    for (const h of this.handlers) h(ev)
  }

  async prompt(message: string, attachments: unknown[] = []): Promise<'started' | 'queued' | 'handled' | undefined> {
    this.prompts.push({ message, attachments })
    return this.promptDisposition
  }

  /** When set, `steer()` rejects with this error. */
  steerError: unknown = null

  async steer(message: string, attachments: unknown[] = []): Promise<void> {
    if (this.steerError) throw this.steerError
    this.steers.push({ message, attachments })
  }

  async clearQueue(): Promise<void> {
    this.clearQueueCount += 1
  }

  async abort(): Promise<void> {
    this.abortCount += 1
  }

  async sendExtensionUiResponse(response: unknown): Promise<void> {
    this.extensionUiResponses.push(response)
  }

  async getState(): Promise<any> {
    return {}
  }

  async getAvailableModels(): Promise<any> {
    return { models: [{ provider: 'test', id: 'model', name: 'model' }] }
  }

  async getAvailableThinkingLevels(): Promise<string[]> {
    return ['medium', 'high']
  }

  async getMessages(): Promise<any> {
    return { messages: [] }
  }

  async getSessionStats(): Promise<PiSessionStats> {
    this.getSessionStatsCount += 1
    if (this.sessionStatsError) throw this.sessionStatsError
    return this.sessionStats
  }

  async getCommands(): Promise<unknown> {
    return this.commands
  }
}

export function asAgentConn(conn: FakeAgentSideConnection): AcpClientConnection {
  // We only implement the method(s) used by PiAcpSession in tests.
  return conn as unknown as AcpClientConnection
}
