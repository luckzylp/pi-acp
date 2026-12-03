import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { planFromTodoArgs } from '../../src/acp/translate/plan.js'
import { createPlanBridge, disposePlanBridge, isPlanToolEnabled, PLAN_TOOL_SOURCE } from '../../src/acp/plan-bridge.js'
import { buildExtensionSpawnParams } from '../../src/acp/extension-spawn.js'

test('planFromTodoArgs: maps todo entries to ACP plan entries', () => {
  const update = planFromTodoArgs({
    todos: [
      { content: 'Read the code', status: 'completed', priority: 'high' },
      { content: 'Write the fix', status: 'in_progress' },
      { content: 'Run tests', status: 'pending', priority: 'low' }
    ]
  })

  assert.deepEqual(update, {
    sessionUpdate: 'plan',
    entries: [
      { content: 'Read the code', status: 'completed', priority: 'high' },
      { content: 'Write the fix', status: 'in_progress', priority: 'medium' },
      { content: 'Run tests', status: 'pending', priority: 'low' }
    ]
  })
})

test('planFromTodoArgs: skips unusable entries and rejects junk', () => {
  assert.equal(planFromTodoArgs({ todos: [] }), null)
  assert.equal(planFromTodoArgs({}), null)
  assert.equal(planFromTodoArgs(null), null)
  assert.equal(planFromTodoArgs({ todos: [{ status: 'pending' }] }), null)

  const update = planFromTodoArgs({
    todos: [{ content: '  keep me  ', status: 'weird', priority: 'urgent' }, null, 'nope']
  })
  assert.deepEqual(update, {
    sessionUpdate: 'plan',
    entries: [{ content: 'keep me', status: 'pending', priority: 'medium' }]
  })
})

test('createPlanBridge: writes a todo tool extension', () => {
  const bridge = createPlanBridge()
  assert.ok(bridge)

  try {
    const source = readFileSync(bridge.extensionPath, 'utf-8')
    assert.equal(source, PLAN_TOOL_SOURCE)
    assert.match(source, /registerTool/)
    assert.match(source, /name: "todo"/)
  } finally {
    disposePlanBridge(bridge)
  }

  assert.equal(existsSync(bridge.dir), false)
})

test('isPlanToolEnabled: honours PI_ACP_PLAN_TOOL', () => {
  const previous = process.env.PI_ACP_PLAN_TOOL
  try {
    delete process.env.PI_ACP_PLAN_TOOL
    assert.equal(isPlanToolEnabled(), true)
    for (const value of ['0', 'false', 'off', 'no']) {
      process.env.PI_ACP_PLAN_TOOL = value
      assert.equal(isPlanToolEnabled(), false, value)
    }
    process.env.PI_ACP_PLAN_TOOL = '1'
    assert.equal(isPlanToolEnabled(), true)
  } finally {
    if (previous === undefined) delete process.env.PI_ACP_PLAN_TOOL
    else process.env.PI_ACP_PLAN_TOOL = previous
  }
})

test('buildExtensionSpawnParams: empty when no extension is enabled', () => {
  assert.deepEqual(buildExtensionSpawnParams(null, null), {})
})

test('buildExtensionSpawnParams: merges mcp and plan bridges', () => {
  const mcp = { dir: '/tmp/mcp', extensionPath: '/tmp/mcp/ext.js', configFile: '/tmp/mcp/servers.json' }
  const plan = { dir: '/tmp/plan', extensionPath: '/tmp/plan/plan-tool.js' }

  assert.deepEqual(buildExtensionSpawnParams(mcp, plan), {
    extensionPaths: ['/tmp/mcp/ext.js', '/tmp/plan/plan-tool.js'],
    cleanupDirs: ['/tmp/mcp', '/tmp/plan'],
    env: { PI_ACP_MCP_CONFIG: '/tmp/mcp/servers.json' }
  })

  assert.deepEqual(buildExtensionSpawnParams(null, plan), {
    extensionPaths: ['/tmp/plan/plan-tool.js'],
    cleanupDirs: ['/tmp/plan']
  })
})
