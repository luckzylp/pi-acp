import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'

type ModelEntry = { provider?: string; id?: string; name?: string }
type SelectOption = { value: string; name: string }
type SelectGroup = { group: string; name: string; options: SelectOption[] }

function selectGroups(options: Array<SelectGroup | SelectOption>): SelectGroup[] {
  return options.filter((entry): entry is SelectGroup => 'options' in entry)
}

class FakeSessions {
  constructor(private readonly session: any) {}

  async create() {
    return this.session
  }

  maybeGet(sessionId: string) {
    if (sessionId !== this.session.sessionId) return undefined
    return this.session
  }

  get(sessionId: string) {
    if (sessionId !== this.session.sessionId) {
      throw new Error(`Unknown sessionId: ${sessionId}`)
    }
    return this.session
  }
}

async function modelSelectorOptions(models: ModelEntry[], current = { provider: 'test', id: 'alpha' }) {
  const realSetTimeout = globalThis.setTimeout
  ;(globalThis as any).setTimeout = () => 0 as any

  try {
    const conn = new FakeAgentSideConnection()
    const session = {
      sessionId: 's1',
      cwd: process.cwd(),
      proc: {
        async getAvailableThinkingLevels() {
          return ['off', 'high']
        },
        async getAvailableModels() {
          return { models }
        },
        async getState() {
          return { thinkingLevel: 'high', model: current }
        }
      },
      setStartupInfo() {},
      sendStartupInfoIfPending() {}
    }

    const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
    ;(agent as any).sessions = new FakeSessions(session) as any

    const result = await agent.newSession({ cwd: process.cwd(), mcpServers: [] } as any)
    const option = result.configOptions?.find(configOption => configOption.id === 'model')
    assert.ok(option, 'expected a model config option')

    const rawOptions = (option as any).options as Array<SelectGroup | SelectOption>
    // Descriptions are asserted in session-config-options.test.ts; strip them here
    // so these assertions stay focused on grouping.
    const stripped: Array<SelectGroup | SelectOption> = rawOptions.map(entry =>
      'options' in entry
        ? {
            group: entry.group,
            name: entry.name,
            options: entry.options.map(item => ({ value: item.value, name: item.name }))
          }
        : { value: entry.value, name: entry.name }
    )

    return { currentValue: (option as any).currentValue as string, options: stripped }
  } finally {
    ;(globalThis as any).setTimeout = realSetTimeout
  }
}

test('model selector: groups options by provider in pi model order', async () => {
  const option = await modelSelectorOptions(
    [
      { provider: 'smitai', id: 'deepseek-v4.1-flash-yzhou0917', name: 'deepseek-v4.1-flash' },
      { provider: 'smitai', id: 'glm-5.3', name: 'glm-5.3' },
      { provider: 'astraflow', id: 'glm-5.2', name: 'glm-5.2' },
      { provider: 'DeepSeek', id: 'deepseek-flash', name: 'deepseek-v4.1-flash' }
    ],
    { provider: 'smitai', id: 'glm-5.3' }
  )

  assert.equal(option.currentValue, 'smitai/glm-5.3')
  assert.deepEqual(option.options, [
    {
      group: 'smitai',
      name: 'smitai',
      options: [
        { value: 'smitai/deepseek-v4.1-flash-yzhou0917', name: 'deepseek-v4.1-flash' },
        { value: 'smitai/glm-5.3', name: 'glm-5.3' }
      ]
    },
    {
      group: 'astraflow',
      name: 'astraflow',
      options: [{ value: 'astraflow/glm-5.2', name: 'glm-5.2' }]
    },
    {
      group: 'DeepSeek',
      name: 'DeepSeek',
      options: [{ value: 'DeepSeek/deepseek-flash', name: 'deepseek-v4.1-flash' }]
    }
  ])
})

test('model selector: keeps the provider group for a single provider and shows plain model names', async () => {
  const option = await modelSelectorOptions(
    [
      { provider: 'local', id: 'qwen2.5-coder-32b' },
      { provider: 'local', id: 'llama-3.3-70b', name: '   ' },
      { provider: 'local', id: 'mistral-small', name: 'Mistral Small' }
    ],
    { provider: 'local', id: 'mistral-small' }
  )

  assert.deepEqual(option.options, [
    {
      group: 'local',
      name: 'local',
      options: [
        { value: 'local/qwen2.5-coder-32b', name: 'qwen2.5-coder-32b' },
        { value: 'local/llama-3.3-70b', name: 'llama-3.3-70b' },
        { value: 'local/mistral-small', name: 'Mistral Small' }
      ]
    }
  ])
})

test('model selector: falls back to the model id when a name would equal the option value', async () => {
  const option = await modelSelectorOptions(
    [
      { provider: 'smitai', id: 'glm-5.3', name: 'smitai/glm-5.3' },
      { provider: 'smitai', id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash' }
    ],
    { provider: 'smitai', id: 'glm-5.3' }
  )

  assert.deepEqual(option.options, [
    {
      group: 'smitai',
      name: 'smitai',
      options: [
        { value: 'smitai/glm-5.3', name: 'glm-5.3' },
        { value: 'smitai/deepseek-v4.1-flash', name: 'deepseek-v4.1-flash' }
      ]
    }
  ])
})

test('model selector: keeps the same model id from different providers distinct', async () => {
  const option = await modelSelectorOptions(
    [
      { provider: 'astraflow', id: 'glm-5.2', name: 'glm-5.2' },
      { provider: 'sensenova', id: 'glm-5.2', name: 'glm-5.2' }
    ],
    { provider: 'astraflow', id: 'glm-5.2' }
  )

  const values = selectGroups(option.options).flatMap(group => group.options.map(item => item.value))
  assert.deepEqual(values, ['astraflow/glm-5.2', 'sensenova/glm-5.2'])
})

test('model selector: merges non-adjacent models of one provider into a single group', async () => {
  const option = await modelSelectorOptions(
    [
      { provider: 'a', id: 'one', name: 'One' },
      { provider: 'b', id: 'two', name: 'Two' },
      { provider: 'a', id: 'three', name: 'Three' }
    ],
    { provider: 'a', id: 'one' }
  )

  assert.deepEqual(
    selectGroups(option.options).map(group => ({
      group: group.group,
      values: group.options.map(item => item.value)
    })),
    [
      { group: 'a', values: ['a/one', 'a/three'] },
      { group: 'b', values: ['b/two'] }
    ]
  )
})

test('model selector: drops entries without a provider or model id', async () => {
  const option = await modelSelectorOptions(
    [
      { provider: 'ok', id: 'kept', name: 'Kept' },
      { provider: '', id: 'no-provider' },
      { provider: 'ok', id: '' }
    ],
    { provider: 'ok', id: 'kept' }
  )

  assert.deepEqual(option.options, [{ group: 'ok', name: 'ok', options: [{ value: 'ok/kept', name: 'Kept' }] }])
})
