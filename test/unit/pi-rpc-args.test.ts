import test from 'node:test'
import assert from 'node:assert/strict'
import { buildPiRpcArgs } from '../../src/pi-rpc/process.js'

test('buildPiRpcArgs: base argv for RPC mode', () => {
  assert.deepEqual(buildPiRpcArgs({}), ['--mode', 'rpc', '--no-themes'])
})

test('buildPiRpcArgs: adds --session for resumed sessions', () => {
  assert.deepEqual(buildPiRpcArgs({ sessionPath: '/tmp/s.jsonl' }), [
    '--mode',
    'rpc',
    '--no-themes',
    '--session',
    '/tmp/s.jsonl'
  ])
})

test('buildPiRpcArgs: loads every extension path in order', () => {
  const args = buildPiRpcArgs({ extensionPaths: ['/tmp/a.js', '/tmp/b.ts'] })
  assert.deepEqual(args, ['--mode', 'rpc', '--no-themes', '--extension', '/tmp/a.js', '--extension', '/tmp/b.ts'])
})
