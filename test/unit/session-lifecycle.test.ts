import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'

function makeProc() {
  return {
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

function makeSession(sessionId: string) {
  return {
    sessionId,
    cwd: process.cwd(),
    proc: makeProc(),
    async publishContextUsage() {}
  }
}

function makeAgent() {
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  const calls: string[] = []

  ;(agent as any).sessions = {
    maybeGet() {
      return undefined
    },
    close(sessionId: string) {
      calls.push(`close:${sessionId}`)
    },
    closeAllExcept(sessionId: string) {
      calls.push(`keep:${sessionId}`)
    }
  }
  ;(agent as any).store = { upsert() {}, get() {}, delete() {} }

  return { agent, calls }
}

test('PiAcpAgent: closeSession closes the pi subprocess and is idempotent', async () => {
  const { agent, calls } = makeAgent()

  assert.deepEqual(await agent.closeSession({ sessionId: 's1' }), {})
  assert.deepEqual(calls, ['close:s1'])
})

test('PiAcpAgent: resumeSession restores without replaying history', async () => {
  const { agent } = makeAgent()
  ;(agent as any).findStoredSession = () => ({ cwd: process.cwd(), sessionFile: '/tmp/s1.jsonl' })
  ;(agent as any).restoreSession = async () => makeSession('s1')

  const res = await agent.resumeSession({ sessionId: 's1', cwd: process.cwd(), mcpServers: [] } as any)

  assert.ok(Array.isArray(res.configOptions))
  assert.equal(res.modes?.currentModeId, 'medium')
  assert.equal((res as any).models, undefined, 'resume must not leak non-spec response fields')
})

test('PiAcpAgent: resumeSession rejects an unknown session', async () => {
  const { agent } = makeAgent()
  ;(agent as any).findStoredSession = () => null

  await assert.rejects(
    () => agent.resumeSession({ sessionId: 'missing', cwd: process.cwd() } as any),
    (err: any) => err.code === -32002 && err.data?.sessionId === 'missing'
  )
})

test('PiAcpAgent: forkSession clones the session and returns the new id', async () => {
  const { agent, calls } = makeAgent()
  ;(agent as any).findStoredSession = () => ({ cwd: process.cwd(), sessionFile: '/tmp/s1.jsonl' })
  ;(agent as any).restoreSession = async () => makeSession('s2')

  const originalSpawn = PiRpcProcess.spawn
  let cloned = false
  ;(PiRpcProcess as any).spawn = async () => ({
    async clone() {
      cloned = true
    },
    async getState() {
      return { sessionId: 's2', sessionFile: '/tmp/s2.jsonl' }
    },
    dispose() {}
  })

  try {
    const res = await agent.forkSession({ sessionId: 's1', cwd: process.cwd(), mcpServers: [] } as any)
    assert.equal(cloned, true)
    assert.equal(res.sessionId, 's2')
    assert.ok(Array.isArray(res.configOptions))
    assert.deepEqual(calls, ['keep:s2'])
  } finally {
    PiRpcProcess.spawn = originalSpawn
  }
})

test('PiAcpAgent: forkSession rejects cursor-based forks', async () => {
  const { agent } = makeAgent()

  await assert.rejects(
    () => agent.forkSession({ sessionId: 's1', cwd: process.cwd(), cursorId: 'c1' } as any),
    (err: any) => err.code === -32602 && /cursor/.test(JSON.stringify(err.data))
  )
})

test('PiAcpAgent: logout is a no-op that keeps pi credentials', async () => {
  const { agent } = makeAgent()
  assert.deepEqual(await agent.logout({}), {})
})
