import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assistantTextFromJsonStream,
  buildTitlePrompt,
  isTitleGenerationEnabled,
  sanitizeGeneratedTitle
} from '../../src/acp/title.js'

test('buildTitlePrompt: carries the session rules, first prompt and assistant reply', () => {
  const prompt = buildTitlePrompt({ userPrompt: 'fix the flaky test', assistantText: 'Patched the retry loop.' })

  assert.match(prompt, /Same language as the user/u)
  assert.match(prompt, /Never end mid-word or on a dangling connector/u)
  assert.match(prompt, /Aim for 28 characters or fewer; never exceed 36/u)
  assert.match(prompt, /Use the assistant reply only to disambiguate/u)
  assert.doesNotMatch(prompt, /Maximum \d+ words/iu, 'the budget is language-neutral, not word-based')
  assert.match(prompt, /Help me fix the JWT parser crash.*→ "Fix JWT parser crash"/u)
  assert.match(prompt, /帮我修复.*→ "修复 JWT 解析崩溃"/u)
  assert.match(prompt, /<first_user_message>\nfix the flaky test\n<\/first_user_message>/u)
  assert.match(prompt, /<assistant_reply>\nPatched the retry loop\.\n<\/assistant_reply>/u)
  assert.match(prompt, /Title:$/u)
})

test('buildTitlePrompt: caps the first prompt at 800 UTF-8 bytes', () => {
  const prompt = buildTitlePrompt({ userPrompt: '中'.repeat(400), assistantText: '' })
  const match = /<first_user_message>\n([\s\S]*?)\n<\/first_user_message>/u.exec(prompt)
  assert.ok(match)

  const sent = match[1]!
  assert.ok(Buffer.byteLength(sent, 'utf8') <= 800)
  assert.doesNotMatch(sent, /\uFFFD/u)
})

test('buildTitlePrompt: caps the assistant excerpt at 300 characters and keeps its ends', () => {
  const assistant = `${'a'.repeat(1_000)}TAIL`
  const prompt = buildTitlePrompt({ userPrompt: 'fix the parser', assistantText: assistant })
  const match = /<assistant_reply>\n([\s\S]*?)\n<\/assistant_reply>/u.exec(prompt)
  assert.ok(match)

  const sent = match[1]!
  assert.ok(Array.from(sent).length <= 300)
  assert.match(sent, /…/u)
  assert.match(sent, /TAIL$/u)
})

test('buildTitlePrompt: omits an empty assistant reply', () => {
  const prompt = buildTitlePrompt({ userPrompt: 'fix the parser', assistantText: '   ' })
  assert.doesNotMatch(prompt, /<assistant_reply>/u)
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

test('sanitizeGeneratedTitle: trims dangling connectors before fitting', () => {
  assert.equal(sanitizeGeneratedTitle('Fix the'), 'Fix')
  assert.equal(sanitizeGeneratedTitle('Fix the parser bug for'), 'Fix the parser bug')
  assert.equal(sanitizeGeneratedTitle('Support Node and'), 'Support Node')
  assert.equal(sanitizeGeneratedTitle('Log in'), 'Log in')
})

test('sanitizeGeneratedTitle: fits a long title at a clause or space boundary', () => {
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
    'Investigate why the build script'
  )
  assert.equal(
    sanitizeGeneratedTitle('Refactor the session title generation pipeline to use the configured provider model'),
    'Refactor the session title'
  )
  assert.equal(sanitizeGeneratedTitle('Implement Redis lock: renewal, timeout and monitoring'), 'Implement Redis lock')
})

test('sanitizeGeneratedTitle: never returns a title longer than 36 characters', () => {
  const samples = [
    'Implement WebSocket reconnection with exponential backoff',
    'Add Redis-backed distributed lock with automatic renewal and timeout release',
    'Refactor the session title generation pipeline to use the configured provider model'
  ]

  for (const sample of samples) {
    const title = sanitizeGeneratedTitle(sample)
    assert.ok(title)
    assert.ok(Array.from(title).length <= 36, `${title} exceeds 36 characters`)
  }
})

test('sanitizeGeneratedTitle: rejects a title that cannot be fitted without cutting a word', () => {
  assert.equal(sanitizeGeneratedTitle('x'.repeat(40)), null)
  assert.equal(sanitizeGeneratedTitle('修复'.repeat(40)), null)
  assert.equal(
    sanitizeGeneratedTitle('修复当令牌包含两个点的时候导致 JWT 解析器崩溃的问题并且顺便加上完整的回归测试用例'),
    null
  )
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
  assert.equal(sanitizeGeneratedTitle('Session title - Fix the parser'), 'Fix the parser')
  assert.equal(sanitizeGeneratedTitle('主题：排查构建慢。'), '排查构建慢')
  assert.equal(sanitizeGeneratedTitle('Title-case the headers'), 'Title-case the headers')
  assert.equal(sanitizeGeneratedTitle('Fix `JWT` parser for **two-dot** tokens'), 'Fix JWT parser for two-dot tokens')
  assert.equal(sanitizeGeneratedTitle('Help me fix the JWT parser crash'), 'Fix the JWT parser crash')
  assert.equal(sanitizeGeneratedTitle('Please, add Docker support'), 'Add Docker support')
  assert.equal(sanitizeGeneratedTitle('请帮我修复 JWT 解析器崩溃'), '修复 JWT 解析器崩溃')
  assert.equal(sanitizeGeneratedTitle('请问 WebSocket 重连怎么做'), 'WebSocket 重连怎么做')
  assert.equal(sanitizeGeneratedTitle('请求重试机制'), '请求重试机制')
  assert.equal(sanitizeGeneratedTitle('麻烦的构建脚本'), '麻烦的构建脚本')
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
