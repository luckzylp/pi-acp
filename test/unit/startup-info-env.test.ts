import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { getStartupInfoMode } from '../../src/acp/pi-settings.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'

class FakeSessions {
  constructor(private readonly session: any) {}
  async create(_params: any) {
    return this.session
  }
}

function makeSession(cwd: string) {
  return {
    sessionId: 's1',
    cwd,
    proc: {
      async getAvailableThinkingLevels() {
        return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      },
      async getAvailableModels() {
        return { models: [{ provider: 'test', id: 'model', name: 'model' }] }
      },
      async getState() {
        return { thinkingLevel: 'medium', model: { provider: 'test', id: 'model' } }
      }
    },
    setStartupInfo(_text: string) {},
    sendStartupInfoIfPending() {}
  }
}

async function newSessionStartupInfo(cwd: string): Promise<string | null> {
  const realSetTimeout = globalThis.setTimeout
  // Keep the deferred startup/commands scheduling out of the assertion window.
  ;(globalThis as any).setTimeout = () => 0 as any

  try {
    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
    ;(agent as any).sessions = new FakeSessions(makeSession(cwd)) as any

    const res = await agent.newSession({ cwd, mcpServers: [] } as any)
    return res?._meta?.piAcp?.startupInfo ?? null
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
}

function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>) {
  const prev: Record<string, string | undefined> = {}
  for (const key of Object.keys(vars)) {
    prev[key] = process.env[key]
    if (vars[key] === undefined) delete process.env[key]
    else process.env[key] = vars[key]
  }

  return (async () => {
    try {
      await fn()
    } finally {
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })()
}

function writeSettings(settings: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-startup-'))
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings, null, 2), 'utf-8')
  return dir
}

test('getStartupInfoMode: off by default, opt-in via PI_ACP_STARTUP_INFO', async () => {
  await withEnv({ PI_ACP_STARTUP_INFO: undefined, PI_CODING_AGENT_DIR: writeSettings({}) }, () => {
    assert.equal(getStartupInfoMode(process.cwd()), 'off')
  })

  for (const value of ['1', 'true', 'on', 'full', 'FULL']) {
    await withEnv({ PI_ACP_STARTUP_INFO: value }, () => {
      assert.equal(getStartupInfoMode(process.cwd()), 'full', `value: ${value}`)
    })
  }

  await withEnv({ PI_ACP_STARTUP_INFO: 'notice' }, () => {
    assert.equal(getStartupInfoMode(process.cwd()), 'notice')
  })

  await withEnv({ PI_ACP_STARTUP_INFO: 'nonsense' }, () => {
    assert.equal(getStartupInfoMode(process.cwd()), 'off')
  })
})

test('getStartupInfoMode: pi quietStartup always wins', async () => {
  await withEnv({ PI_ACP_STARTUP_INFO: 'full', PI_CODING_AGENT_DIR: writeSettings({ quietStartup: true }) }, () => {
    assert.equal(getStartupInfoMode(process.cwd()), 'off')
  })
})

test('newSession: emits no startup info by default', async () => {
  await withEnv({ PI_ACP_STARTUP_INFO: undefined, PI_CODING_AGENT_DIR: writeSettings({}) }, async () => {
    assert.equal(await newSessionStartupInfo(process.cwd()), null)
  })
})

test('newSession: PI_ACP_STARTUP_INFO=full emits the startup block', async () => {
  await withEnv({ PI_ACP_STARTUP_INFO: 'full', PI_CODING_AGENT_DIR: writeSettings({}) }, async () => {
    const info = await newSessionStartupInfo(process.cwd())
    assert.ok(info)
    assert.match(info!, /## Context|## Skills|pi v/mu)
  })
})

test('newSession: quietStartup=true suppresses the startup block even when opted in', async () => {
  await withEnv(
    { PI_ACP_STARTUP_INFO: 'full', PI_CODING_AGENT_DIR: writeSettings({ quietStartup: true }) },
    async () => {
      assert.equal(await newSessionStartupInfo(process.cwd()), null)
    }
  )
})
