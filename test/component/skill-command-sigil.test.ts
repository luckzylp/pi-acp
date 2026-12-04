import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'

function makeAgent(commands: unknown) {
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  const prompts: string[] = []

  ;(agent as any).restoreSession = async () => ({
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getCommands() {
        return commands
      }
    },
    async prompt(message: string) {
      prompts.push(message)
      return 'end_turn'
    },
    wasCancelRequested() {
      return false
    }
  })

  return { agent, conn, prompts }
}

const SKILLS = {
  commands: [
    { name: 'skill:review', description: 'Review', source: 'skill' },
    { name: 'compact', description: 'Compact', source: 'builtin' }
  ]
}

async function sendPrompt(commands: unknown, text: string): Promise<string[]> {
  const { agent, prompts } = makeAgent(commands)
  await agent.prompt({ sessionId: 's1', prompt: [{ type: 'text', text }] } as any)
  return prompts
}

test("prompt: $skill is translated to pi's /skill: syntax", async () => {
  assert.deepEqual(await sendPrompt(SKILLS, '$review focus on auth'), ['/skill:review focus on auth'])
  assert.deepEqual(await sendPrompt(SKILLS, '$review'), ['/skill:review'])
})

test('prompt: the client-inserted /$skill form is translated too', async () => {
  assert.deepEqual(await sendPrompt(SKILLS, '/$review focus on auth'), ['/skill:review focus on auth'])
})

test('prompt: unknown $names and existing /skill: commands pass through untouched', async () => {
  assert.deepEqual(await sendPrompt(SKILLS, '$PATH is broken'), ['$PATH is broken'])
  assert.deepEqual(await sendPrompt(SKILLS, '/skill:review focus'), ['/skill:review focus'])
})
