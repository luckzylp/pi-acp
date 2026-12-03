import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'

class FakeSessions {
  createCalls: any[] = []

  constructor(private readonly session: any) {}

  async create(params: any) {
    this.createCalls.push(params)
    return this.session
  }

  maybeGet(sessionId: string) {
    if (sessionId !== this.session.sessionId) return undefined
    return this.session
  }
}

function makeSession(cwd: string) {
  return {
    sessionId: 's1',
    cwd,
    setStartupInfo() {},
    sendStartupInfoIfPending() {},
    async publishContextUsage() {},
    proc: {
      async getAvailableModels() {
        return { models: [{ provider: 'test', id: 'alpha', name: 'Alpha' }] }
      },
      async getState() {
        return { thinkingLevel: 'medium', model: null }
      },
      async getAvailableThinkingLevels() {
        return ['medium']
      },
      async getCommands() {
        return { commands: [] }
      }
    }
  }
}

test('PiAcpAgent: newSession bridges ACP mcpServers into a pi extension', async () => {
  const conn = new FakeAgentSideConnection()
  const cwd = process.cwd()

  const sessions = new FakeSessions(makeSession(cwd))
  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = sessions as any

  const res: any = await agent.newSession({
    cwd,
    mcpServers: [
      { name: 'filesystem', command: 'npx', args: ['-y', 'server-fs'], env: [{ name: 'ROOT', value: '.' }] }
    ],
    additionalDirectories: []
  } as any)

  const bridge = sessions.createCalls[0].mcpBridge
  assert.ok(bridge, 'expected an MCP bridge to be created')

  try {
    assert.ok(existsSync(bridge.extensionPath))
    assert.deepEqual(JSON.parse(readFileSync(bridge.configFile, 'utf-8')), [
      { name: 'filesystem', config: { command: 'npx', args: ['-y', 'server-fs'], env: { ROOT: '.' } } }
    ])
    assert.deepEqual(res._meta.piAcp.mcp, { registered: ['filesystem'], skipped: [] })
  } finally {
    rmSync(bridge.dir, { recursive: true, force: true })
  }
})

test('PiAcpAgent: newSession reports unsupported mcpServers without failing', async () => {
  const conn = new FakeAgentSideConnection()
  const cwd = process.cwd()

  const sessions = new FakeSessions(makeSession(cwd))
  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = sessions as any

  const res: any = await agent.newSession({
    cwd,
    mcpServers: [{ type: 'sse', name: 'legacy', url: 'https://example.com/sse', headers: [] }],
    additionalDirectories: []
  } as any)

  assert.equal(sessions.createCalls[0].mcpBridge, null)
  assert.deepEqual(res._meta.piAcp.mcp, {
    registered: [],
    skipped: [{ name: 'legacy', reason: 'pi does not support the legacy SSE transport' }]
  })
})
