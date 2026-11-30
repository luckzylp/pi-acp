import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assistantTextFromJsonStream,
  buildConversationDigest,
  buildTitlePrompt,
  isTitleGenerationEnabled,
  sanitizeGeneratedTitle
} from '../../src/acp/title.js'

const user = (text: string) => ({ role: 'user', content: text })
const assistant = (text: string) => ({
  role: 'assistant',
  content: [{ type: 'text', text }]
})

test('buildTitlePrompt: carries the session rules plus the conversation digest', () => {
  const prompt = buildTitlePrompt('user: fix the flaky test\nassistant: Patched the retry loop.')

  assert.match(prompt, /Same language as the user/u)
  assert.match(prompt, /never cut a thought mid-way/u)
  assert.doesNotMatch(prompt, /Maximum \d+ words/iu, 'the budget is language-neutral, not word-based')
  assert.match(prompt, /Help me fix the JWT parser crash.*→ "Fix JWT parser crash"/u)
  assert.match(prompt, /帮我修复.*→ "修复 JWT 解析崩溃"/u)
  assert.match(
    prompt,
    /<conversation>\nuser: fix the flaky test\nassistant: Patched the retry loop\.\n<\/conversation>/u
  )
  assert.match(prompt, /Title:$/u)
})

test('buildConversationDigest: keeps user/assistant text and ignores tool results', () => {
  const digest = buildConversationDigest([
    user('fix the flaky test'),
    assistant('Patched the retry loop.'),
    { role: 'toolResult', toolName: 'bash', content: 'npm test' },
    { role: 'custom', content: 'extension output' },
    user('now update the docs'),
    assistant('Updated the README.')
  ])

  assert.equal(
    digest,
    'user: fix the flaky test\nassistant: Patched the retry loop.\nuser: now update the docs\nassistant: Updated the README.'
  )
})

test('buildConversationDigest: keeps only the final assistant answer of an exchange', () => {
  const digest = buildConversationDigest([
    user('refactor the title code'),
    assistant('Looking at the current code.'),
    assistant('Moved the digest builder into title.ts.')
  ])

  assert.equal(digest, 'user: refactor the title code\nassistant: Moved the digest builder into title.ts.')
})

test('buildConversationDigest: keeps the first exchanges and the latest ones', () => {
  const messages = Array.from({ length: 20 }, (_, index) => [
    user(`question ${index + 1}`),
    assistant(`answer ${index + 1}`)
  ]).flat()

  const digest = buildConversationDigest(messages)
  assert.ok(digest)
  assert.match(digest, /^user: question 1\nassistant: answer 1/u)
  assert.match(digest, /user: question 20\nassistant: answer 20$/u)
  assert.match(digest, /\[\.\.\.\]/u)
  assert.ok(digest.length <= 3000)
})

test('buildConversationDigest: bounds a single long message but keeps both ends', () => {
  const long = `${'a'.repeat(2000)}TAIL`
  const digest = buildConversationDigest([user(long)])

  assert.ok(digest)
  assert.ok(digest.startsWith('user: aaa'))
  assert.match(digest, /…/u)
  assert.match(digest, /TAIL$/u)
  assert.ok(digest.length <= 3000)
})

test('buildConversationDigest: has nothing to say without user text', () => {
  assert.equal(buildConversationDigest([]), null)
  assert.equal(buildConversationDigest([user('   ')]), null)
  assert.equal(buildConversationDigest([assistant('An answer with no question.')]), null)
  assert.equal(buildConversationDigest([{ role: 'toolResult', content: 'result' }]), null)
})

test('sanitizeGeneratedTitle: reduces a model answer to a bare title', () => {
  assert.equal(sanitizeGeneratedTitle('Fix JWT verification'), 'Fix JWT verification')
  assert.equal(sanitizeGeneratedTitle('Title: "Fix JWT verification."'), 'Fix JWT verification')
  assert.equal(sanitizeGeneratedTitle('标题：修复 JWT 校验。'), '修复 JWT 校验')
  assert.equal(sanitizeGeneratedTitle('# Add Redis caching layer\n\nExtra explanation'), 'Add Redis caching layer')
  assert.equal(sanitizeGeneratedTitle('  Multiple   spaces\there  '), 'Multiple spaces here')
  assert.equal(sanitizeGeneratedTitle('```\nAdd redis cache\n```'), 'Add redis cache')
  assert.equal(sanitizeGeneratedTitle('Fix JWT parser crash…'), 'Fix JWT parser crash')
})

test('sanitizeGeneratedTitle: shortens at a clause boundary, never mid-thought', () => {
  assert.equal(
    sanitizeGeneratedTitle('Help me fix the JWT parser crash when the token has two dots'),
    'Fix the JWT parser crash'
  )
  assert.equal(sanitizeGeneratedTitle('Fix the JWT parser crash when the'), 'Fix the JWT parser crash')
  assert.equal(
    sanitizeGeneratedTitle('Add Redis-backed distributed lock with automatic renewal and timeout release'),
    'Add Redis-backed distributed lock'
  )
  assert.equal(
    sanitizeGeneratedTitle('Please investigate why the build script is so slow in this repository'),
    'Investigate why the build script is so slow'
  )
  assert.equal(
    sanitizeGeneratedTitle('Refactor the session title generation pipeline to use the configured provider model'),
    'Refactor the session title generation pipeline'
  )
})

test('sanitizeGeneratedTitle: rejects a title that would need a mid-sentence cut', () => {
  assert.equal(sanitizeGeneratedTitle('Fix the'), null)
  assert.equal(
    sanitizeGeneratedTitle('Refactor legacy authentication middleware implementation details thoroughly'),
    null
  )
  assert.equal(sanitizeGeneratedTitle('修复'.repeat(40)), null)
})

test('sanitizeGeneratedTitle: keeps a complete title up to the safety cap instead of cutting it', () => {
  const cjk = '修复当令牌包含两个点的时候导致 JWT 解析器崩溃的问题并且顺便加上完整的回归测试用例'
  assert.equal(sanitizeGeneratedTitle(cjk), cjk)

  const latin = 'Refactor the session title generation pipeline'
  assert.equal(sanitizeGeneratedTitle(latin), latin)
})

test('sanitizeGeneratedTitle: shortens a long unspaced title only at punctuation', () => {
  const long =
    '修复当令牌包含两个点的时候导致 JWT 解析器崩溃的问题，并且顺便补充文档、示例代码和回归测试并更新发布说明与迁移指南以及变更日志'
  const title = sanitizeGeneratedTitle(long)
  assert.equal(title, '修复当令牌包含两个点的时候导致 JWT 解析器崩溃的问题')
  assert.doesNotMatch(title!, /，/u)
})

test('sanitizeGeneratedTitle: rejects blank answers', () => {
  assert.equal(sanitizeGeneratedTitle(''), null)
  assert.equal(sanitizeGeneratedTitle('   \n  '), null)
  assert.equal(sanitizeGeneratedTitle('...'), null)
})

test('sanitizeGeneratedTitle: strips labels, markdown and leading filler in either language', () => {
  assert.equal(sanitizeGeneratedTitle('Session title: Add Docker support'), 'Add Docker support')
  assert.equal(sanitizeGeneratedTitle('主题：排查构建慢。'), '排查构建慢')
  assert.equal(sanitizeGeneratedTitle('Fix `JWT` parser for **two-dot** tokens'), 'Fix JWT parser for two-dot tokens')
  assert.equal(sanitizeGeneratedTitle('Help me fix the JWT parser crash'), 'Fix the JWT parser crash')
  assert.equal(sanitizeGeneratedTitle('Please, add Docker support'), 'Add Docker support')
  assert.equal(sanitizeGeneratedTitle('请帮我修复 JWT 解析器崩溃'), '修复 JWT 解析器崩溃')
  assert.equal(sanitizeGeneratedTitle('请问 WebSocket 重连怎么做'), 'WebSocket 重连怎么做')
  assert.equal(sanitizeGeneratedTitle('Help menu rewrite'), 'Help menu rewrite')
  assert.equal(sanitizeGeneratedTitle('Please'), null)
})

test('assistantTextFromJsonStream: keeps the last assistant message text', () => {
  const stream = [
    'not json at all',
    JSON.stringify({ type: 'message_end', message: { role: 'user', content: 'question' } }),
    JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm' },
          { type: 'text', text: 'First ' },
          { type: 'text', text: 'answer' }
        ]
      }
    }),
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Final' }] } })
  ].join('\n')

  assert.equal(assistantTextFromJsonStream(stream), 'Final')
})

test('assistantTextFromJsonStream: returns empty when no assistant text was produced', () => {
  const stream = [JSON.stringify({ type: 'agent_settled' }), JSON.stringify({ type: 'message_end' })].join('\n')
  assert.equal(assistantTextFromJsonStream(stream), '')
})

test('isTitleGenerationEnabled: defaults to on and honors the opt-out values', () => {
  const previous = process.env.PI_ACP_AUTO_TITLE
  try {
    delete process.env.PI_ACP_AUTO_TITLE
    assert.equal(isTitleGenerationEnabled(), true)

    for (const value of ['0', 'false', 'off', 'NO']) {
      process.env.PI_ACP_AUTO_TITLE = value
      assert.equal(isTitleGenerationEnabled(), false, value)
    }

    process.env.PI_ACP_AUTO_TITLE = '1'
    assert.equal(isTitleGenerationEnabled(), true)
  } finally {
    if (previous === undefined) delete process.env.PI_ACP_AUTO_TITLE
    else process.env.PI_ACP_AUTO_TITLE = previous
  }
})
