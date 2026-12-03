import test from 'node:test'
import assert from 'node:assert/strict'
import { planPiMcpServers } from '../../src/acp/mcp.js'

test('planPiMcpServers: maps stdio servers and env into pi config', () => {
  const plan = planPiMcpServers([
    {
      name: 'filesystem',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
      env: [
        { name: 'API_KEY', value: 'secret' },
        { name: 'ROOT', value: '/tmp' }
      ]
    }
  ] as any)

  assert.deepEqual(plan.skipped, [])
  assert.deepEqual(plan.servers, [
    {
      name: 'filesystem',
      config: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
        env: { API_KEY: 'secret', ROOT: '/tmp' }
      }
    }
  ])
})

test('planPiMcpServers: maps http servers and headers into pi config', () => {
  const plan = planPiMcpServers([
    {
      type: 'http',
      name: 'docs',
      url: 'https://example.com/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer token' }]
    }
  ] as any)

  assert.deepEqual(plan.servers, [
    { name: 'docs', config: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer token' } } }
  ])
})

test('planPiMcpServers: skips SSE, ACP-proxied, invalid and duplicate names', () => {
  const plan = planPiMcpServers([
    { type: 'sse', name: 'legacy', url: 'https://example.com/sse', headers: [] },
    { type: 'acp', name: 'proxied', id: 'mcp-1' },
    { name: 'bad name', command: 'npx', args: [], env: [] },
    { name: 'svc-a', command: 'one', args: [], env: [] },
    { name: 'svc_a', command: 'two', args: [], env: [] }
  ] as any)

  assert.deepEqual(
    plan.servers.map(server => server.name),
    ['svc-a']
  )
  assert.deepEqual(
    plan.skipped.map(entry => entry.name),
    ['legacy', 'proxied', 'bad name', 'svc_a']
  )
})

test('planPiMcpServers: tolerates missing input', () => {
  assert.deepEqual(planPiMcpServers(undefined), { servers: [], skipped: [] })
  assert.deepEqual(planPiMcpServers(null), { servers: [], skipped: [] })
  assert.deepEqual(planPiMcpServers([]), { servers: [], skipped: [] })
})
