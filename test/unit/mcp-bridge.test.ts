import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createMcpBridge, disposeMcpBridge, MCP_BRIDGE_SOURCE, MCP_CONFIG_ENV } from '../../src/acp/mcp-bridge.js'

test('createMcpBridge: writes an extension and a server config', () => {
  const bridge = createMcpBridge([{ name: 'fs', config: { command: 'npx', args: ['-y', 'server-fs'] } }])
  assert.ok(bridge)

  try {
    assert.ok(existsSync(bridge.extensionPath))
    assert.ok(existsSync(bridge.configFile))

    const entries = JSON.parse(readFileSync(bridge.configFile, 'utf-8'))
    assert.deepEqual(entries, [{ name: 'fs', config: { command: 'npx', args: ['-y', 'server-fs'] } }])

    const source = readFileSync(bridge.extensionPath, 'utf-8')
    assert.equal(source, MCP_BRIDGE_SOURCE)
    assert.match(source, /registerMcpServer/)
    assert.ok(source.includes(MCP_CONFIG_ENV))
    assert.match(source, /export default function/)
  } finally {
    disposeMcpBridge(bridge)
  }

  assert.equal(existsSync(bridge.dir), false)
})

test('createMcpBridge: returns null when there is nothing to bridge', () => {
  assert.equal(createMcpBridge([]), null)
})

test('disposeMcpBridge: tolerates null and repeated calls', () => {
  assert.doesNotThrow(() => disposeMcpBridge(null))
  const bridge = createMcpBridge([{ name: 'fs', config: { command: 'x' } }])
  disposeMcpBridge(bridge)
  assert.doesNotThrow(() => disposeMcpBridge(bridge))
})
