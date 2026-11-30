import { spawn } from 'node:child_process'
import crossSpawn from 'cross-spawn'
import { getPiCommand, shouldUseShellForPiCommand } from '../pi-rpc/command.js'

/**
 * Thread titles are generated out-of-band: pi has no title service (its
 * `set_session_name` RPC only renames), so the adapter asks a throwaway pi for a
 * one-line summary of the session's conversation. Mirrors Claude Code's ACP
 * adapter, which pushes a generated title when a turn ends.
 *
 * The conversation is reduced to a bounded digest before it is sent: only user
 * prompts and assistant text, with the first exchanges and the latest ones kept
 * when the session is long. Tool results are never part of a title.
 */

const TITLE_TIMEOUT_MS = 20_000
/** Preferred title length in code points. */
const TITLE_MAX_CHARS = 36
/**
 * Safety valve: a complete title is never cut mid-thought just to reach the
 * target. Anything longer than this is shortened at a clause boundary or
 * rejected, so the caller keeps the placeholder.
 */
const TITLE_SAFETY_MAX_CHARS = 60
/** A clause prefix shorter than this is too lossy to stand in for the title. */
const TITLE_MIN_PREFIX_CHARS = 20
const CONTEXT_MAX_CHARS = 3_000
const CONTEXT_MESSAGE_MAX_CHARS = 400
const CONTEXT_MAX_EXCHANGES = 8
const CONTEXT_ELISION = '[...]'

const TITLE_SYSTEM_PROMPT = 'You name coding sessions. Reply with the title only.'

// The budget is expressed in characters, not words: CJK and other unspaced
// scripts have no word boundaries for a model to count. The prompt asks for a
// complete short phrase; the sanitizer below never cuts a sentence in half.
const TITLE_INSTRUCTIONS = `Generate a title for this coding session.

Rules:
- Same language as the user.
- Write a title, not a sentence: name the action and the object.
- Drop background, conditions and consequences ("when...", "because...", "so that...").
- Aim for 2-5 words (Latin) or 6-12 characters (CJK), around 20 characters total.
- Keep the title a complete, understandable phrase; never cut a thought mid-way.
- Keep only the action and the key technical names.
- No "Title:" prefix, no quotes, no markdown, no trailing punctuation.
- The conversation may be truncated; do not invent details.

Examples:
- "fix the flaky retry test in the auth suite" → "Fix flaky retry test"
- "Help me fix the JWT parser crash when the token has two dots" → "Fix JWT parser crash"
- "Please investigate why the build script is so slow in this repository" → "Investigate slow build"
- "Add Redis-backed distributed lock with automatic renewal and timeout release" → "Add Redis distributed lock"
- "帮我修复当令牌包含两个点的时候 JWT 解析器崩溃的问题" → "修复 JWT 解析崩溃"
- "排查一下这个仓库的构建脚本为什么这么慢" → "排查构建脚本慢的原因"`

export type SessionTitleRequest = {
  cwd: string
  piCommand?: string
  provider?: string
  modelId?: string
  /** Bounded digest of the session's user/assistant conversation. */
  digest: string
  signal?: AbortSignal
}

/** Injected in tests; defaults to {@link generateSessionTitle}. */
export type SessionTitleGenerator = (request: SessionTitleRequest) => Promise<string | null>

export function isTitleGenerationEnabled(): boolean {
  const raw = process.env.PI_ACP_AUTO_TITLE?.trim().toLowerCase()
  if (!raw) return true
  return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no')
}

type Exchange = {
  user: string
  assistant?: string
}

type ConversationMessage = {
  role?: unknown
  content?: unknown
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''

  return content
    .map(block => {
      if (!block || typeof block !== 'object') return ''
      const item = block as { type?: unknown; text?: unknown }
      return item.type === 'text' && typeof item.text === 'string' ? item.text : ''
    })
    .join('')
}

function normalizeContextText(text: string): string {
  return (
    text
      .replace(/\r\n?/gu, '\n')
      // eslint-disable-next-line no-control-regex -- strip C0 controls before collapsing whitespace
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
      .replace(/\s+/gu, ' ')
      .trim()
  )
}

/** Keep both ends of a long message: the task usually opens it, the outcome closes it. */
function clipContextText(text: string, maxChars: number): string {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text

  const budget = Math.max(1, maxChars - 1)
  const head = Math.ceil(budget / 2)
  const tail = budget - head
  return chars.slice(0, head).join('') + '…' + (tail > 0 ? chars.slice(-tail).join('') : '')
}

function toExchanges(messages: readonly unknown[]): Exchange[] {
  const exchanges: Exchange[] = []

  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue
    const message = raw as ConversationMessage
    const text = normalizeContextText(messageText(message.content))

    if (message.role === 'user') {
      const user = clipContextText(text, CONTEXT_MESSAGE_MAX_CHARS)
      if (user) exchanges.push({ user })
      continue
    }

    // Only the final assistant answer of an exchange is useful to a title; a
    // turn can contain several assistant messages around tool calls.
    if (message.role === 'assistant') {
      const assistant = clipContextText(text, CONTEXT_MESSAGE_MAX_CHARS)
      if (!assistant) continue
      const current = exchanges.at(-1)
      if (current) current.assistant = assistant
      continue
    }

    // toolResult/custom/system/compaction messages are not the conversation.
  }

  return exchanges
}

function selectExchanges(exchanges: readonly Exchange[]): { selected: Exchange[]; elided: boolean } {
  if (exchanges.length <= CONTEXT_MAX_EXCHANGES) {
    return { selected: [...exchanges], elided: false }
  }

  // A session's opening exchange defines it; its latest exchanges define what
  // the user is doing now. The middle is the least valuable part of a title.
  return {
    selected: [...exchanges.slice(0, 2), ...exchanges.slice(-(CONTEXT_MAX_EXCHANGES - 2))],
    elided: true
  }
}

function exchangeLines(exchanges: readonly Exchange[], elided: boolean): string[] {
  const lines: string[] = []

  exchanges.forEach((exchange, index) => {
    if (elided && index === 2) lines.push(CONTEXT_ELISION)
    lines.push(`user: ${exchange.user}`)
    if (exchange.assistant) lines.push(`assistant: ${exchange.assistant}`)
  })

  return lines
}

function boundLines(lines: readonly string[], maxChars: number): string | null {
  const joined = lines.join('\n')
  if (joined.length <= maxChars) return joined

  const marker = CONTEXT_ELISION
  let budget = maxChars - marker.length - 2
  const head: string[] = []

  for (const line of lines) {
    if (budget < line.length + 1) break
    head.push(line)
    budget -= line.length + 1
  }

  const tail: string[] = []
  for (let index = lines.length - 1; index >= head.length; index -= 1) {
    const line = lines[index]!
    if (budget < line.length + 1) break
    tail.unshift(line)
    budget -= line.length + 1
  }

  const bounded = [...head, marker, ...tail].join('\n')
  return bounded || null
}

/**
 * Reduce pi's session messages (`get_messages`) to a bounded digest:
 *
 * ```text
 * user: fix the JWT parser crash
 * assistant: I patched tokenize() and added a regression test.
 * [...]
 * user: now update the docs
 * assistant: The docs now describe the new tokenizer.
 * ```
 *
 * Only user/assistant text crosses; tool results and custom/system messages do
 * not. A long session keeps its first two exchanges and its latest ones.
 */
export function buildConversationDigest(messages: readonly unknown[]): string | null {
  const exchanges = toExchanges(messages)
  if (exchanges.length === 0) return null

  const { selected, elided } = selectExchanges(exchanges)
  return boundLines(exchangeLines(selected, elided), CONTEXT_MAX_CHARS)
}

export function buildTitlePrompt(digest: string): string {
  return [TITLE_INSTRUCTIONS, '', '<conversation>', digest, '</conversation>', '', 'Title:'].join('\n')
}

/**
 * Leading politeness that carries no information. Applied repeatedly, since
 * "请帮我…" stacks two of them. English alternatives end at a word boundary
 * (`help me` must not eat "Help menu"), and longer CJK forms come first:
 * alternation is leftmost-first, so `请` before `请问` would leave `问` behind.
 * Bare "help" is deliberately absent: "Help menu rewrite" names a real feature.
 */
const FILLER_PREFIX =
  /^(?:please\b|pls\b|kindly\b|help\s+me\b|help\s+to\b|can\s+you\b|could\s+you\b|would\s+you\b|请问|请|帮我|帮忙|麻烦)[,，!！\s]*/iu

/** A prefix ending in one of these is a cut sentence, not a title. */
const DANGLING_END: ReadonlySet<string> = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'but',
  'nor',
  'for',
  'so',
  'yet',
  'in',
  'on',
  'at',
  'to',
  'of',
  'with',
  'without',
  'from',
  'by',
  'as',
  'into',
  'onto',
  'over',
  'under',
  'about',
  'after',
  'before',
  'during',
  'via',
  'per',
  'than',
  'when',
  'while',
  'because',
  'if',
  'since',
  'although',
  'though',
  'unless',
  'until',
  'where',
  'which',
  'that',
  'who',
  'whom',
  'whose',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'am',
  'has',
  'have',
  'had',
  'do',
  'does',
  'did',
  'can',
  'could',
  'will',
  'would',
  'shall',
  'should',
  'may',
  'might',
  'must',
  'not'
])

/** Words a title can be cut before while still leaving a complete phrase. */
const BOUNDARY_WORDS: readonly string[] = [
  'when',
  'while',
  'because',
  'if',
  'unless',
  'although',
  'though',
  'since',
  'after',
  'before',
  'which',
  'that',
  'who',
  'whom',
  'whose',
  'where',
  'with',
  'without',
  'for',
  'in',
  'on',
  'at',
  'by',
  'from',
  'using',
  'via',
  'into',
  'over',
  'under',
  'about',
  'and',
  'or',
  'to',
  'of',
  'as',
  'so that',
  'in order to'
]

function endsDangling(title: string): boolean {
  const match = /([A-Za-z][A-Za-z'-]*)\s*$/u.exec(title)
  return match !== null && DANGLING_END.has(match[1]!.toLowerCase())
}

const BOUNDARY_PUNCTUATION = /[,;:—–，、；：。！？]/u

/** Every sentence/clause boundary in the title, as the prefix before it. */
function boundaryPrefixes(title: string): string[] {
  const prefixes: string[] = []
  const lower = title.toLowerCase()

  for (let index = 0; index < title.length; index += 1) {
    if (BOUNDARY_PUNCTUATION.test(title[index]!)) prefixes.push(title.slice(0, index))
  }

  for (const word of BOUNDARY_WORDS) {
    const needle = ` ${word} `
    let index = lower.indexOf(needle)
    while (index !== -1) {
      prefixes.push(title.slice(0, index))
      index = lower.indexOf(needle, index + 1)
    }
  }

  return prefixes
}

/** A boundary prefix that can stand on its own, or null when too short/loose. */
function cleanPrefix(raw: string): string | null {
  const prefix = raw.replace(/[\s,;:—–，、；：。！？…-]+$/u, '').trim()
  if (Array.from(prefix).length < TITLE_MIN_PREFIX_CHARS) return null
  if (!/[\p{L}\p{N}]/u.test(prefix)) return null
  if (endsDangling(prefix)) return null
  return prefix
}

function bestPrefix(title: string, maxChars: number): string | null {
  let best: string | null = null
  let bestLength = 0

  for (const raw of boundaryPrefixes(title)) {
    const prefix = cleanPrefix(raw)
    if (!prefix) continue
    const length = Array.from(prefix).length
    if (length > maxChars || length <= bestLength) continue
    best = prefix
    bestLength = length
  }

  return best
}

/**
 * Keep the title complete:
 * - at or under the target, return it whole (unless it ends mid-sentence);
 * - over the target, prefer the longest clause prefix that fits the target;
 * - otherwise keep a complete title up to the safety cap;
 * - otherwise shorten at a clause prefix within the safety cap, or reject it.
 *
 * It never slices a sentence at an arbitrary character: a title it cannot
 * shorten safely becomes `null`, and the caller keeps the placeholder.
 */
function shortenTitle(title: string): string | null {
  const length = Array.from(title).length

  if (length > TITLE_MAX_CHARS) {
    const target = bestPrefix(title, TITLE_MAX_CHARS)
    if (target) return target
  }

  if (length <= TITLE_SAFETY_MAX_CHARS && !endsDangling(title)) return title

  return bestPrefix(title, TITLE_SAFETY_MAX_CHARS)
}

/**
 * Turn a model answer into a bare title line: first non-empty line, no
 * `Title:`-style label, no markdown, no wrapping quotes, no leading filler, no
 * trailing punctuation. Length is handled by {@link shortenTitle}, which keeps
 * the title a complete phrase instead of cutting it mid-sentence.
 */
export function sanitizeGeneratedTitle(raw: string): string | null {
  const line = raw
    .split(/\r?\n/u)
    .map(part => part.trim())
    // Models sometimes wrap the title in a code fence; ignore the fence itself.
    .find(part => part.length > 0 && !/^(?:```|~~~)/u.test(part))
  if (!line) return null

  let title = line
    .replace(/^(?:session\s+)?(?:title|标题|主题)\s*[:：]\s*/iu, '')
    .replace(/^[#>*\s]+/u, '')
    .replace(/\*\*|__/gu, '')
    .replace(/`/gu, '')
    .replace(/^["'“”‘’「」《》]+|["'“”‘’「」《》]+$/gu, '')
    .replace(/\s+/gu, ' ')

  let stripped = false
  for (let next = title.replace(FILLER_PREFIX, ''); next !== title; next = title.replace(FILLER_PREFIX, '')) {
    title = next
    stripped = true
  }
  if (stripped && /^[a-z]/u.test(title)) title = title.charAt(0).toUpperCase() + title.slice(1)

  title = title.replace(/[\s.,;:!?、，。；：！？…-]+$/gu, '').trim()
  if (!title) return null

  return shortenTitle(title)
}

function titleRequestArgs(request: SessionTitleRequest): string[] {
  const args = [
    '--print',
    '--mode',
    'json',
    '--no-session',
    '--no-tools',
    '--no-extensions',
    '--no-skills',
    '--no-prompt-templates',
    '--no-context-files',
    '--no-mcp',
    '--no-themes',
    '--no-approve',
    '--system-prompt',
    TITLE_SYSTEM_PROMPT
  ]

  if (request.provider && request.modelId) {
    args.push('--provider', request.provider, '--model', request.modelId)
  }

  return args
}

function assistantTextFromRecord(record: unknown): string | null {
  if (!record || typeof record !== 'object') return null

  const entry = record as { type?: unknown; message?: unknown }
  if (entry.type !== 'message_end' && entry.type !== 'turn_end') return null

  const message = entry.message as { role?: unknown; content?: unknown } | undefined
  if (message?.role !== 'assistant') return null

  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null

  const text = content
    .map(block => {
      const item = block as { type?: unknown; text?: unknown } | null
      return item?.type === 'text' && typeof item.text === 'string' ? item.text : ''
    })
    .join('')

  return text || null
}

/** Last assistant text found in a `pi --mode json` JSONL stream. */
export function assistantTextFromJsonStream(stream: string): string {
  let text = ''

  for (const line of stream.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue

    let record: unknown
    try {
      record = JSON.parse(trimmed)
    } catch {
      // Diagnostics must not leak into the title; ignore non-JSON lines.
      continue
    }

    const chunk = assistantTextFromRecord(record)
    if (chunk) text = chunk
  }

  return text
}

/**
 * Ask pi for a session title. Resolves `null` for any failure (missing binary,
 * provider error, timeout, abort): titling is best-effort and must never affect
 * the turn it follows.
 */
export async function generateSessionTitle(request: SessionTitleRequest): Promise<string | null> {
  if (request.signal?.aborted) return null

  const command = getPiCommand(request.piCommand)
  const start = shouldUseShellForPiCommand(command) ? crossSpawn : spawn

  let child: ReturnType<typeof spawn>
  try {
    child = start(command, titleRequestArgs(request), {
      cwd: request.cwd,
      stdio: 'pipe',
      env: process.env
    })
  } catch {
    return null
  }

  return await new Promise<string | null>(resolve => {
    let settled = false
    let stdout = ''

    const onAbort = () => finish(null)
    const finish = (title: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      request.signal?.removeEventListener('abort', onAbort)
      if (!child.killed) child.kill()
      resolve(title)
    }

    // Registered before any listener below, so `timer` is always initialized
    // by the time an abort/exit handler can call `finish`.
    const timer = setTimeout(() => finish(null), TITLE_TIMEOUT_MS)
    timer.unref?.()

    request.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
      // Bound memory if pi floods the stream before exiting.
      if (stdout.length > 512 * 1024) stdout = stdout.slice(-64 * 1024)
    })
    // stderr carries diagnostics only; drain it so pi never blocks on a full pipe.
    child.stderr?.resume()

    child.on('error', () => finish(null))
    child.on('close', () => finish(sanitizeGeneratedTitle(assistantTextFromJsonStream(stdout))))

    child.stdin?.on('error', () => {
      // pi may exit before reading stdin; the close handler reports the outcome.
    })
    child.stdin?.end(buildTitlePrompt(request.digest))
  })
}
