import test from 'node:test'
import assert from 'node:assert/strict'
import { toV2ConfigOptions, toV2SessionUpdate } from '../../src/acp/v2/translate.js'

test('toV2SessionUpdate: adds a messageId to chunks that lack one', () => {
  const update = toV2SessionUpdate(
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } as any,
    'fallback'
  )

  assert.deepEqual(update, {
    sessionUpdate: 'agent_message_chunk',
    messageId: 'fallback',
    content: { type: 'text', text: 'hi' }
  })
})

test('toV2SessionUpdate: keeps an existing messageId', () => {
  const update = toV2SessionUpdate(
    { sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: 't' } } as any,
    'fallback'
  )

  assert.equal((update as any).messageId, 'm1')
})

test('toV2SessionUpdate: maps tool_call to tool_call_update', () => {
  const update = toV2SessionUpdate(
    {
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      title: 'read',
      kind: 'read',
      status: 'in_progress',
      locations: [{ path: '/a.ts', line: 3 }],
      rawInput: { path: 'a.ts' }
    } as any,
    'm'
  )

  assert.deepEqual(update, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 't1',
    title: 'read',
    kind: 'read',
    status: 'in_progress',
    locations: [{ path: '/a.ts', line: 3 }],
    rawInput: { path: 'a.ts' }
  })
})

test('toV2SessionUpdate: converts a v1 diff into a v2 change set', () => {
  const update = toV2SessionUpdate(
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      content: [{ type: 'diff', path: '/a.ts', oldText: 'old', newText: 'new' }]
    } as any,
    'm'
  ) as any

  assert.deepEqual(update.content, [
    {
      type: 'diff',
      changes: [{ operation: 'modify', path: '/a.ts', oldText: 'old', newText: 'new' }],
      patch: null
    }
  ])
})

test('toV2SessionUpdate: a created file becomes an add change', () => {
  const update = toV2SessionUpdate(
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      content: [{ type: 'diff', path: '/new.ts', oldText: null, newText: 'body' }]
    } as any,
    'm'
  ) as any

  assert.equal(update.content[0].changes[0].operation, 'add')
})

test('toV2SessionUpdate: maps plan entries to plan_update', () => {
  const update = toV2SessionUpdate(
    { sessionUpdate: 'plan', entries: [{ content: 'a', status: 'pending', priority: 'high' }] } as any,
    'm'
  )

  assert.deepEqual(update, {
    sessionUpdate: 'plan_update',
    plan: {
      type: 'items',
      planId: 'session-plan',
      entries: [{ content: 'a', status: 'pending', priority: 'high' }]
    }
  })
})

test('toV2SessionUpdate: drops placeholder session info and session modes', () => {
  assert.equal(toV2SessionUpdate({ sessionUpdate: 'session_info_update', title: null } as any, 'm'), null)
  assert.equal(toV2SessionUpdate({ sessionUpdate: 'current_mode_update', currentModeId: 'high' } as any, 'm'), null)

  const titled = toV2SessionUpdate(
    { sessionUpdate: 'session_info_update', title: 'Fix login', updatedAt: '2026-01-01T00:00:00.000Z' } as any,
    'm'
  )
  assert.deepEqual(titled, {
    sessionUpdate: 'session_info_update',
    title: 'Fix login',
    updatedAt: '2026-01-01T00:00:00.000Z'
  })
})

test('toV2SessionUpdate: passes state updates through', () => {
  assert.deepEqual(toV2SessionUpdate({ sessionUpdate: 'state_update', state: 'running' } as any, 'm'), {
    sessionUpdate: 'state_update',
    state: 'running'
  })
})

test('toV2SessionUpdate: rewrites available commands for the v2 schema', () => {
  const update = toV2SessionUpdate(
    {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'compact', description: 'Compact', input: { hint: 'instructions' } },
        { name: 'session', description: 'Stats' }
      ]
    } as any,
    'm'
  ) as any

  assert.deepEqual(update.availableCommands, [
    { type: 'command', name: 'compact', description: 'Compact', input: { type: 'text', hint: 'instructions' } },
    { type: 'command', name: 'session', description: 'Stats' }
  ])
})

test('toV2ConfigOptions: renames id to configId', () => {
  const options = toV2ConfigOptions([
    { type: 'select', id: 'model', name: 'Model', currentValue: 'a', options: [{ value: 'a', name: 'A' }] }
  ] as any)

  assert.deepEqual(options, [
    { type: 'select', configId: 'model', name: 'Model', currentValue: 'a', options: [{ value: 'a', name: 'A' }] }
  ])
})

test('toV2ConfigOptions: renames a select group id to groupId like v2', () => {
  const options = toV2ConfigOptions([
    {
      type: 'select',
      id: 'model',
      name: 'Model',
      currentValue: 'a/one',
      options: [{ group: 'a', name: 'a', options: [{ value: 'a/one', name: 'One', description: null }] }]
    }
  ] as any)

  assert.deepEqual(options, [
    {
      type: 'select',
      configId: 'model',
      name: 'Model',
      currentValue: 'a/one',
      options: [{ groupId: 'a', name: 'a', options: [{ value: 'a/one', name: 'One', description: null }] }]
    }
  ])
})

test('toV2ConfigOptions: leaves flat select options and non-select options alone', () => {
  const options = toV2ConfigOptions([
    {
      type: 'select',
      id: 'thought_level',
      name: 'Thinking',
      currentValue: 'high',
      options: [{ value: 'high', name: 'High' }]
    },
    { type: 'boolean', id: 'auto_compact', name: 'Auto compact', currentValue: true }
  ] as any)

  assert.deepEqual(options, [
    {
      type: 'select',
      configId: 'thought_level',
      name: 'Thinking',
      currentValue: 'high',
      options: [{ value: 'high', name: 'High' }]
    },
    { type: 'boolean', configId: 'auto_compact', name: 'Auto compact', currentValue: true }
  ])
})
