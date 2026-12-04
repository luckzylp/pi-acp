import test from 'node:test'
import assert from 'node:assert/strict'
import { getAuthMethods, PI_SETUP_METHOD_ID, terminalAuthLaunchSpec } from '../../src/acp/auth.js'

test('getAuthMethods: includes Zed terminal-auth metadata when enabled', () => {
  const methods = getAuthMethods({ supportsTerminalAuthMeta: true })
  assert.equal(methods.length, 1)
  const m: any = methods[0]

  assert.equal(m.id, PI_SETUP_METHOD_ID)
  assert.ok(m._meta)
  assert.ok(m._meta['terminal-auth'])
  assert.ok(typeof m._meta['terminal-auth'].command === 'string')
  assert.deepEqual(m._meta['terminal-auth'].args, ['--terminal-login'])
  assert.equal(m._meta['terminal-auth'].label, 'Launch pi')
})

test('getAuthMethods: omits Zed terminal-auth metadata when disabled', () => {
  const methods = getAuthMethods({ supportsTerminalAuthMeta: false })
  const m: any = methods[0]
  assert.ok(!m._meta || !m._meta['terminal-auth'])
})

test('terminalAuthLaunchSpec: keeps the interpreter and script when run as `node dist/index.js`', () => {
  assert.deepEqual(terminalAuthLaunchSpec(['/usr/bin/node', '/opt/pi-acp/dist/index.js']), {
    command: '/usr/bin/node',
    args: ['/opt/pi-acp/dist/index.js', '--terminal-login']
  })
})

test('terminalAuthLaunchSpec: uses the executable itself for a compiled binary', () => {
  const spec = terminalAuthLaunchSpec(['/opt/pi-acp/pi-acp'])
  assert.equal(spec.command, process.execPath)
  assert.deepEqual(spec.args, ['--terminal-login'])
})
