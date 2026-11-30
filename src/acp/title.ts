import { spawn } from 'node:child_process'
import crossSpawn from 'cross-spawn'
import { getPiCommand, shouldUseShellForPiCommand } from '../pi-rpc/command.js'

/**
 * Thread titles are generated out-of-band: pi has no title service (its
 * `set_session_name` RPC only renames), so the adapter asks a throwaway pi for a
 * one-line title. Mirrors Claude Code's ACP adapter timing: one request after
 * the first turn, using the first prompt and that turn's answer.
 *
 * The request input is deliberately small and one-shot: the first user prompt
 * (at most 800 UTF-8 bytes) plus the first turn's assistant text (at most 300
 * characters). A cancelled or failed first turn falls back to the prompt alone.
 */

const TITLE_TIMEOUT_MS = 20_000
/** Hard cap in code points; the prompt asks for less, this only catches outliers. */
const TITLE_MAX_CHARS = 36
/** The soft target the prompt asks for; the hard cap above still applies. */
const PREFERRED_TITLE_CHARS = 28
/** The first prompt is capped in bytes, not characters: CJK costs three each. */
const TITLE_USER_PROMPT_MAX_BYTES = 800
/** The first turn's answer is context, not the subject; keep it short. */
const TITLE_ASSISTANT_MAX_CHARS = 300

const TITLE_SYSTEM_PROMPT = 'You name coding sessions. Reply with the title only.'

// The budget is expressed in characters, not words: CJK and other unspaced
// scripts have no word boundaries for a model to count. The prompt asks for a
// complete short phrase; the sanitizer below never cuts a sentence in half.
const TITLE_INSTRUCTIONS = `Generate a short, complete title for this coding session.

Rules:
- Same language as the user.
- Write a title, not a sentence: state the task as an action and its object.
- Drop background, conditions and consequences ("when...", "because...", "so that...").
- Be concise, but keep every word the meaning needs.
- Prefer 2-6 words (or the equivalent in your language).
- Aim for ${String(PREFERRED_TITLE_CHARS)} characters or fewer; never exceed ${String(TITLE_MAX_CHARS)}.
- Preserve important technical names.
- Never end mid-word or on a dangling connector.
- Use the assistant reply only to disambiguate the task; the user's message is the subject.
- No "Title:" prefix, no quotes, no markdown, no trailing punctuation.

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
  /** First user message of the session. */
  userPrompt: string
  /** Assistant text produced during the first turn (empty when it failed). */
  assistantText: string
  signal?: AbortSignal
}

/** Injected in tests; defaults to {@link generateSessionTitle}. */
export type SessionTitleGenerator = (request: SessionTitleRequest) => Promise<string | null>

export function isTitleGenerationEnabled(): boolean {
  const raw = process.env.PI_ACP_AUTO_TITLE?.trim().toLowerCase()
  if (!raw) return true
  return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no')
}

function normalizeText(text: string): string {
  return (
    text
      .replace(/\r\n?/gu, '\n')
      // eslint-disable-next-line no-control-regex -- strip C0 controls before collapsing whitespace
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
      .replace(/\s+/gu, ' ')
      .trim()
  )
}

/** Cut a UTF-8 string to at most `maxBytes` without splitting a code point. */
function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text

  // `end` is the first byte not kept; a continuation byte there means the cut
  // landed inside a multi-byte character, so walk back to its lead byte.
  let end = maxBytes
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}

/** Keep both ends of a long excerpt, bounded by code points. */
function clipChars(text: string, maxChars: number): string {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text

  const budget = Math.max(1, maxChars - 1)
  const head = Math.ceil(budget / 2)
  const tail = budget - head
  return chars.slice(0, head).join('') + '…' + (tail > 0 ? chars.slice(-tail).join('') : '')
}

export function buildTitlePrompt(request: Pick<SessionTitleRequest, 'userPrompt' | 'assistantText'>): string {
  const parts = [
    TITLE_INSTRUCTIONS,
    '',
    '<first_user_message>',
    truncateUtf8(normalizeText(request.userPrompt), TITLE_USER_PROMPT_MAX_BYTES),
    '</first_user_message>'
  ]

  const assistant = clipChars(normalizeText(request.assistantText), TITLE_ASSISTANT_MAX_CHARS)
  if (assistant) parts.push('', '<assistant_reply>', assistant, '</assistant_reply>')

  parts.push('', 'Title:')
  return parts.join('\n')
}

/**
 * Leading politeness that carries no information. Applied repeatedly, since
 * "请帮我…" stacks two of them. English alternatives end at a word boundary
 * (`help me` must not eat "Help menu"), and longer CJK forms come first:
 * alternation is leftmost-first, so `请` before `请问` would leave `问` behind.
 * Bare "help" is deliberately absent: "Help menu rewrite" names a real feature.
 */
const FILLER_PREFIX =
  /^(?:please\b|pls\b|kindly\b|help\s+me\b|help\s+to\b|can\s+you\b|could\s+you\b|would\s+you\b|请问|请(?!求)|帮我|帮忙|麻烦(?!的))[,，!！\s]*/iu

/**
 * Words that cannot carry the end of a complete title. This is kimi-code-acp's
 * set plus the clause connectors that would otherwise read as a cut sentence
 * ("… crash when"). Phrasal-verb particles (`in`, `on`, `up`, `off`, `out`)
 * stay out: "Log in" is a complete title.
 */
const DANGLING_ENDINGS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'but',
  'for',
  'with',
  'without',
  'of',
  'to',
  'from',
  'at',
  'by',
  'as',
  'via',
  'using',
  'than',
  'because',
  'about',
  'after',
  'before',
  'between',
  'through',
  'during',
  'against',
  'per',
  'when',
  'while',
  'if',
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
  'must'
])

/** Drop trailing connector words until the title can stand on its own. */
function trimDangling(title: string): string {
  const words = title.split(/\s+/)
  while (words.length > 1) {
    const last = words[words.length - 1]?.toLowerCase().replace(/[.,;:!?]+$/u, '')
    if (last === undefined || !DANGLING_ENDINGS.has(last)) break
    words.pop()
  }
  return words.join(' ').trim()
}

/** A clause separator wins over a space when shortening a long title. */
const CLAUSE_SEPARATORS: ReadonlySet<string> = new Set([
  '，',
  ',',
  '；',
  ';',
  '。',
  '！',
  '？',
  '!',
  '?',
  '：',
  ':',
  '—',
  '–'
])

/** A space boundary is only safe between words of a space-delimited script. */
const CJK_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

/**
 * Fit a title into the hard cap without cutting a word. A clause boundary
 * wins; a space boundary is next; a single unbroken token that does not fit is
 * rejected rather than returned as a fragment.
 */
function fitTitle(title: string, maxChars: number): string | undefined {
  const chars = [...title]
  if (chars.length <= maxChars) return title

  const head = chars.slice(0, maxChars).join('')
  // The first separator that leaves a usable clause gives the shortest
  // complete title; a later one may append a bare noun ("lock: renewal").
  for (let index = 1; index < head.length; index += 1) {
    if (!CLAUSE_SEPARATORS.has(head[index]!)) continue
    const candidate = trimDangling(head.slice(0, index).trim())
    if ([...candidate].length >= 3) return candidate
  }

  // A CJK clause has no spaces; cutting at one would land mid-phrase (e.g.
  // "修复…导致 JWT"). Keep the placeholder instead.
  if (CJK_SCRIPT.test(title)) return undefined

  const space = head.lastIndexOf(' ')
  if (space >= 7) {
    const candidate = trimDangling(head.slice(0, space).trim())
    if ([...candidate].length >= 8) return candidate
  }

  return undefined
}

/**
 * Turn a model answer into a bare title line: first non-empty line, no
 * `Title:`-style label, no markdown, no wrapping quotes, no leading filler, no
 * trailing punctuation, no dangling connector, and at most `TITLE_MAX_CHARS`
 * code points. A title that would only fit by cutting a word is rejected so
 * the caller keeps the placeholder.
 */
export function sanitizeGeneratedTitle(raw: string): string | null {
  const line = raw
    .split(/\r?\n/u)
    .map(part => part.trim())
    // Models sometimes wrap the title in a code fence; ignore the fence itself.
    .find(part => part.length > 0 && !/^(?:```|~~~)/u.test(part))
  if (!line) return null

  let title = line
    .replace(/^(?:session\s+)?(?:title|标题|主题)\s*(?:[:：]|\s-\s)\s*/iu, '')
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

  title = trimDangling(title.replace(/[\s.,;:!?、，。；：！？…-]+$/gu, '').trim())
  if (title.length === 0) return null
  if (/^(?:untitled|new session|session|title|session title|no title)$/i.test(title)) return null

  return fitTitle(title, TITLE_MAX_CHARS) ?? null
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
    child.stdin?.end(buildTitlePrompt(request))
  })
}
