import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'

function makeAgent(state: unknown, stats: unknown, opts?: { stateThrows?: boolean; statsThrows?: boolean }) {
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))

  ;(agent as any).restoreSession = async () => ({
    sessionId: 's1',
    proc: {
      async getState() {
        if (opts?.stateThrows) throw new Error('state failed')
        return state
      },
      async getSessionStats() {
        if (opts?.statsThrows) throw new Error('stats failed')
        return stats
      }
    }
  })

  return { agent, conn }
}

function textOf(conn: FakeAgentSideConnection): string {
  return conn.updates.map(update => (update.update as any).content?.text ?? '').join('')
}

test('/status: reports adapter, model, thinking and context without a model call', async () => {
  const { agent, conn } = makeAgent(
    { model: { provider: 'smitai', id: 'deepseek-flash' }, thinkingLevel: 'medium' },
    { contextUsage: { used: 26624, size: 1000000 } }
  )

  const result = await agent.prompt({ sessionId: 's1', prompt: [{ type: 'text', text: '/status' }] } as any)

  assert.equal(result.stopReason, 'end_turn')

  const text = textOf(conn)
  assert.match(text, /^Adapter: pi-acp \d+\.\d+\.\d+$/mu)
  assert.match(text, /^ACP: v1$/mu)
  assert.match(text, /^Model: smitai\/deepseek-flash$/mu)
  assert.match(text, /^Thinking: medium$/mu)
  assert.match(text, /^Context: 26,624 \/ 1,000,000 tokens \(3%\)$/mu)
  assert.match(text, /^Session: s1$/mu)
})

test('/status: degrades to unknown when pi state is unavailable', async () => {
  const { agent, conn } = makeAgent(null, null, { stateThrows: true, statsThrows: true })

  await agent.prompt({ sessionId: 's1', prompt: [{ type: 'text', text: '/status' }] } as any)

  const text = textOf(conn)
  assert.match(text, /^Model: unknown$/mu)
  assert.match(text, /^Thinking: unknown$/mu)
  assert.match(text, /^Context: unknown$/mu)
})

test('/status: ignores a model without a provider', async () => {
  const { agent, conn } = makeAgent({ model: { id: 'solo' }, thinkingLevel: 'high' }, {})

  await agent.prompt({ sessionId: 's1', prompt: [{ type: 'text', text: '/status' }] } as any)

  assert.match(textOf(conn), /^Model: solo$/mu)
})
