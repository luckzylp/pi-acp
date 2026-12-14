import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpSession } from '../../src/acp/session.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

function makeSession(conn: FakeAgentSideConnection, proc: FakePiRpcProcess) {
  return new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    fileCommands: []
  })
}

test('PiAcpSession: renders todo tool calls as ACP plan updates', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  makeSession(conn, proc)

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'todo-1',
    toolName: 'todo',
    args: {
      todos: [
        { content: 'Inspect', status: 'completed', priority: 'high' },
        { content: 'Patch', status: 'in_progress' }
      ]
    }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.deepEqual(
    conn.updates.map(update => update.update),
    [
      {
        sessionUpdate: 'plan',
        entries: [
          { content: 'Inspect', status: 'completed', priority: 'high' },
          { content: 'Patch', status: 'in_progress', priority: 'medium' }
        ]
      }
    ]
  )

  proc.emit({ type: 'tool_execution_end', toolCallId: 'todo-1', result: { content: [] }, isError: false })
  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1, 'plan tool completion must not emit a tool_call_update')
})

test('PiAcpSession: reuses one messageId per assistant message and rotates it', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  makeSession(conn, proc)

  proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'a' } })
  proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'b' } })
  // Streaming deltas are coalesced; wait out the flush window before reading both chunks.
  await new Promise(r => setTimeout(r, 270))

  const first = (conn.updates[0]!.update as any).messageId
  const second = (conn.updates[1]!.update as any).messageId
  assert.equal(typeof first, 'string')
  assert.equal(first, second)

  proc.emit({ type: 'message_end', message: { role: 'assistant', content: [] } })
  proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'c' } })
  await new Promise(r => setTimeout(r, 270))

  const third = (conn.updates[2]!.update as any).messageId
  assert.equal(typeof third, 'string')
  assert.notEqual(third, first)
})
