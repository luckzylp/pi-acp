import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

async function startupInfo(t: TestContext, getCommands: (timeoutMs?: number) => Promise<unknown>) {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-startup-commands-'))
  const previousEnv = {
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PI_ACP_STARTUP_INFO: process.env.PI_ACP_STARTUP_INFO,
    PATH: process.env.PATH
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  process.env.PI_CODING_AGENT_DIR = root
  // Keep startup version checks offline and independent of installed pi/npm binaries.
  process.env.PATH = ''
  writeFileSync(join(root, 'settings.json'), '{"quietStartup":false}')
  // Sessions are quiet by default in this adapter, so the startup block must be opted into.
  process.env.PI_ACP_STARTUP_INFO = 'full'
  t.mock.method(globalThis, 'setTimeout', () => 0 as unknown as ReturnType<typeof setTimeout>)

  const proc = new FakePiRpcProcess()
  t.mock.method(proc, 'getState', async () => ({ thinkingLevel: 'medium' }))
  Object.assign(proc, { getCommands: getCommands })
  const session = {
    sessionId: 'startup-commands',
    cwd: root,
    proc,
    setStartupInfo() {},
    sendStartupInfoIfPending() {}
  }
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  Object.defineProperty(agent, 'sessions', { value: { create: async () => session } })
  const response = await agent.newSession({ cwd: root, mcpServers: [] })
  return response._meta.piAcp.startupInfo ?? ''
}

const section = (info: string, title: string) =>
  info
    .split(`## ${title}\n`)[1]
    ?.split('\n## ')[0]
    .split('\n')
    .filter(line => line.startsWith('- '))

test('PiAcpAgent: startup info lists the skills and prompts pi reports as loaded', async t => {
  const info = await startupInfo(t, async () => ({
    commands: [
      { name: 'deploy', source: 'extension', sourceInfo: { path: '/ext/deploy.ts' } },
      { name: 'review', source: 'prompt', sourceInfo: { path: '/repo/.pi/prompts/review.md' } },
      { name: 'skill:repo', source: 'skill', sourceInfo: { path: '/repo/.agents/skills/repo/SKILL.md' } },
      { name: 'skill:home', source: 'skill', sourceInfo: { path: '/home/u/.agents/skills/home/SKILL.md' } }
    ]
  }))
  // The filesystem scan stays; pi's own list is merged into it rather than replacing it.
  const skills = section(info, 'Skills') ?? []
  assert.ok(skills.includes('- /repo/.agents/skills/repo/SKILL.md'))
  assert.ok(skills.includes('- /home/u/.agents/skills/home/SKILL.md'))
  // Extensions pi reports are not skills.
  assert.ok(!skills.some(item => item.includes('/ext/deploy.ts')))
  assert.ok((section(info, 'Prompts') ?? []).includes('- /review'))
})

test('PiAcpAgent: startup info leaves out skills and prompts when pi cannot list its commands', async t => {
  const info = await startupInfo(t, async () => {
    throw new Error('get_commands failed')
  })
  // Only pi's list is missing; whatever the filesystem scan finds is still reported.
  const listed = `${section(info, 'Skills') ?? []}${section(info, 'Prompts') ?? []}`
  assert.ok(!listed.includes('/repo/.agents/skills/repo/SKILL.md'))
  assert.ok(!listed.includes('/review'))
})

test('PiAcpAgent: session/new bounds its wait for the command list', async t => {
  let timeoutMs: number | undefined
  await startupInfo(t, async ms => {
    timeoutMs = ms
    return { commands: [] }
  })
  assert.ok(typeof timeoutMs === 'number' && timeoutMs > 0)
})
