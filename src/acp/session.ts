import type {
  ContentBlock,
  McpServer,
  PermissionOption,
  RequestPermissionResponse,
  SessionUpdate,
  ToolCallContent,
  ToolCallLocation,
  ToolKind
} from '@agentclientprotocol/sdk/unstable'
import { RequestError } from '@agentclientprotocol/sdk/unstable'
import type { AcpClientConnection } from './connection.js'
import { readFileSync } from 'node:fs'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import {
  PiRpcProcess,
  PiRpcSpawnError,
  SESSION_STATS_TIMEOUT_MS,
  type PiRpcEvent,
  type PiSessionStats
} from '../pi-rpc/process.js'
import { type McpBridge } from './mcp-bridge.js'
import type { PlanBridge } from './plan-bridge.js'
import { buildExtensionSpawnParams } from './extension-spawn.js'
import { planFromTodoArgs } from './translate/plan.js'
import { maybeAuthRequiredError } from './auth-required.js'
import { toPromptError } from './prompt-error.js'
import { SessionStore } from './session-store.js'
import { expandSlashCommand, type FileSlashCommand } from './slash-commands.js'
import {
  generateSessionTitle,
  isTitleGenerationEnabled,
  sanitizeGeneratedTitle,
  type SessionTitleGenerator
} from './title.js'
import {
  bashCommand,
  bashExitCode,
  bashOutputDelta,
  bashResultText,
  bashTerminalContent,
  bashTerminalExitMeta,
  bashTerminalInfoMeta,
  bashTerminalOutputMeta,
  isBashTool
} from './translate/bash.js'
import { toolResultToText } from './translate/pi-tools.js'

type SessionCreateParams = {
  cwd: string
  mcpServers: McpServer[]
  conn: AcpClientConnection
  fileCommands?: import('./slash-commands.js').FileSlashCommand[]
  piCommand?: string
  /** ACP additionalDirectories: extra workspace roots beyond cwd (absolute paths). */
  additionalDirectories?: string[]
  /** Protocol version the session is served over. */
  protocolVersion?: number
  /** ACP mcpServers translated into a pi extension; owned by the caller. */
  mcpBridge?: McpBridge | null
  /** Bundled todo tool that feeds ACP plan updates; owned by the caller. */
  planBridge?: PlanBridge | null
}

export type StopReason = 'end_turn' | 'max_tokens' | 'cancelled' | 'error'

type PendingTurn = {
  title?: string
  resolve: (reason: StopReason) => void
  reject: (err: unknown) => void
  /** ACP reason for a turn that finished on its own; pi reports `length` for token limits. */
  completionReason: 'end_turn' | 'max_tokens'
  /** Set when pi reported the run as failed; the ACP prompt is rejected with it. */
  error?: unknown
  /** A model run started for this prompt, so `handled` input may still produce one. */
  modelStarted: boolean
  /** pi reported the run settled; the ACP turn may still be publishing its last updates. */
  piSettled: boolean
}

type QueuedTurn = {
  message: string
  images: unknown[]
  title?: string
  resolve: (reason: StopReason) => void
  reject: (err: unknown) => void
}

type PermissionResponse = RequestPermissionResponse

const CONFIRM_PERMISSION_OPTIONS: PermissionOption[] = [
  { optionId: 'yes', name: 'Yes', kind: 'allow_once' },
  { optionId: 'no', name: 'No', kind: 'reject_once' }
]

/**
 * ACP has no neutral option kind, so a declining label (No, Cancel, Deny…) must be `reject_once`;
 * stamping every option `allow_once` tells the host a "No" is an approval. Only a leading decline
 * word or a negated approval counts: "Don't ask again" and "Never ask again" are approvals.
 */
const DECLINE_OPTION_NAME = /^\s*(?:no|deny|denied|reject|decline|cancel|abort|refuse|disallow|block|not now)\b/i
const NEGATED_APPROVAL_OPTION_NAME =
  /^\s*(?:do not|don['\u2019]?t|never)\s+(?:allow|approve|accept|run|proceed|continue)\b/i

function toPermissionOptionKind(name: string): PermissionOption['kind'] {
  return DECLINE_OPTION_NAME.test(name) || NEGATED_APPROVAL_OPTION_NAME.test(name) ? 'reject_once' : 'allow_once'
}
const EXTENSION_UI_RAW_INPUT_KEYS = ['title', 'message', 'options', 'placeholder', 'prefill'] as const
const CHOICE_OPTION_PREFIX = 'choice-'

/** Conversation text the ACP session captures before it builds the title request. */
const TITLE_SOURCE_MAX_CHARS = 4_000

/**
 * Where the current session title came from:
 * - `none`: nothing published yet
 * - `placeholder`: the first prompt, used until a generated title arrives
 * - `generated`: produced from the conversation; never regenerated
 * - `fixed`: restored, set by the client (`/name`), or assigned by pi/extensions
 */
type TitleSource = 'none' | 'placeholder' | 'generated' | 'fixed'

/**
 * Map pi's `stats.contextUsage` to an ACP `usage_update`. Returns null whenever pi
 * reports no trustworthy token count (e.g. `tokens: null` right after compaction) or
 * the values are not usable integers.
 *
 * `stats.cost` is pi's cumulative session cost. pi prices models in US dollars per million
 * tokens, so the figure is already in USD. Like pi's footer, a zero cost (e.g. unpriced local
 * models) is omitted rather than reported as $0.
 */
function toUsageUpdate(stats: PiSessionStats | null | undefined): SessionUpdate | null {
  const used = stats?.contextUsage?.tokens
  const size = stats?.contextUsage?.contextWindow

  if (typeof used !== 'number' || !Number.isSafeInteger(used) || used < 0) return null
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) return null

  const cost = stats?.cost
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) {
    return { sessionUpdate: 'usage_update', used, size }
  }
  return { sessionUpdate: 'usage_update', used, size, cost: { amount: cost, currency: 'USD' } }
}

/** `PI_ACP_THINK_HOLD_MS`: how long to hold answer text for late reasoning; 0 disables the hold. */
function answerHoldMsFromEnv(): number {
  const raw = process.env.PI_ACP_THINK_HOLD_MS?.trim()
  const ms = raw ? Number(raw) : NaN
  // setTimeout fires at once for delays it can't represent.
  return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, 2 ** 31 - 1) : 200
}

function findUniqueLineNumber(text: string, needle: string): number | undefined {
  if (!needle) return undefined

  const first = text.indexOf(needle)
  if (first < 0) return undefined

  const second = text.indexOf(needle, first + needle.length)
  if (second >= 0) return undefined

  let line = 1
  for (let i = 0; i < first; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1
  }
  return line
}

function getToolPath(args: unknown): string | undefined {
  const record = args as { path?: unknown; file_path?: unknown } | null | undefined
  if (typeof record?.path === 'string') return record.path
  if (typeof record?.file_path === 'string') return record.file_path
  return undefined
}

// Match pi's current edit schema: { path, edits: [{ oldText, newText }] }, with
// legacy top-level oldText/newText still accepted. Pi also normalizes stringified edits.
// https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/src/core/tools/edit.ts
function getParsedEdits(args: unknown): Array<{ oldText: string; newText: string }> {
  const record = args as { oldText?: unknown; newText?: unknown; edits?: unknown } | null | undefined
  const parsed: Array<{ oldText: string; newText: string }> = []

  if (typeof record?.oldText === 'string' && typeof record?.newText === 'string') {
    parsed.push({ oldText: record.oldText, newText: record.newText })
  }

  let edits = record?.edits
  if (typeof edits === 'string') {
    try {
      edits = JSON.parse(edits) as unknown
    } catch {
      edits = undefined
    }
  }

  if (Array.isArray(edits)) {
    for (const edit of edits) {
      const item = edit as { oldText?: unknown; newText?: unknown } | null | undefined
      if (typeof item?.oldText === 'string' && typeof item?.newText === 'string') {
        parsed.push({ oldText: item.oldText, newText: item.newText })
      }
    }
  }

  return parsed
}

function getEditOldTexts(args: unknown): string[] {
  const record = args as { oldText?: unknown; edits?: unknown } | null | undefined
  const oldTexts = getParsedEdits(args).map(edit => edit.oldText)

  if (typeof record?.oldText === 'string' && !oldTexts.includes(record.oldText)) oldTexts.push(record.oldText)

  let edits = record?.edits
  if (typeof edits === 'string') {
    try {
      edits = JSON.parse(edits) as unknown
    } catch {
      edits = undefined
    }
  }

  if (Array.isArray(edits)) {
    for (const edit of edits) {
      const oldText = (edit as { oldText?: unknown } | null | undefined)?.oldText
      if (typeof oldText === 'string' && !oldTexts.includes(oldText)) oldTexts.push(oldText)
    }
  }

  return oldTexts
}

export function toToolCallLocations(
  toolName: string,
  args: unknown,
  cwd: string,
  line?: number
): ToolCallLocation[] | undefined {
  const path = getToolPath(args)
  if (!path) return undefined

  if (toolName === 'read') {
    // pi's offset and ACP's line are both 1-based.
    const offset = (args as { offset?: unknown }).offset
    line = typeof offset === 'number' && Number.isSafeInteger(offset) && offset > 0 ? offset : undefined
  }

  const resolvedPath = isAbsolute(path) ? path : resolvePath(cwd, path)
  return [{ path: resolvedPath, ...(typeof line === 'number' ? { line } : {}) }]
}

export class SessionManager {
  private sessions = new Map<string, PiAcpSession>()
  private readonly store = new SessionStore()

  /** Dispose all sessions and their underlying pi subprocesses. */
  disposeAll(): void {
    for (const [id] of this.sessions) this.close(id)
  }

  /** Get a registered session if it exists (no throw). */
  maybeGet(sessionId: string): PiAcpSession | undefined {
    return this.sessions.get(sessionId)
  }

  /**
   * Dispose a session's underlying pi process and remove it from the manager.
   * Used when clients explicitly reload a session and we want a fresh pi subprocess.
   */
  close(sessionId: string): void {
    const s = this.sessions.get(sessionId)
    if (!s) return
    try {
      s.dispose()
      s.proc.dispose?.()
    } catch {
      // ignore
    }
    this.sessions.delete(sessionId)
  }

  /** Close all sessions except the one with `keepSessionId`. */
  closeAllExcept(keepSessionId: string): void {
    for (const [id] of this.sessions) {
      if (id === keepSessionId) continue
      this.close(id)
    }
  }

  async create(params: SessionCreateParams): Promise<PiAcpSession> {
    // Let pi manage session persistence in its default location (~/.pi/agent/sessions/...)
    // so sessions are visible to the regular `pi` CLI.
    let proc: PiRpcProcess
    try {
      proc = await PiRpcProcess.spawn({
        cwd: params.cwd,
        piCommand: params.piCommand,
        additionalDirectories: params.additionalDirectories,
        ...buildExtensionSpawnParams(params.mcpBridge, params.planBridge)
      })
    } catch (e) {
      if (e instanceof PiRpcSpawnError) {
        throw RequestError.internalError({ code: e.code }, e.message)
      }
      throw e
    }

    let state: any = null
    try {
      state = (await proc.getState()) as any
    } catch {
      state = null
    }

    const sessionId = typeof state?.sessionId === 'string' ? state.sessionId : crypto.randomUUID()
    const sessionFile = typeof state?.sessionFile === 'string' ? state.sessionFile : null

    if (sessionFile) {
      this.store.upsert({ sessionId, cwd: params.cwd, sessionFile })
    }

    const session = new PiAcpSession({
      sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      proc,
      conn: params.conn,
      fileCommands: params.fileCommands ?? [],
      autoTitle: true,
      generateTitle: isTitleGenerationEnabled(),
      piCommand: params.piCommand,
      additionalDirectories: params.additionalDirectories ?? [],
      protocolVersion: params.protocolVersion ?? 1
    })

    this.sessions.set(sessionId, session)
    return session
  }

  get(sessionId: string): PiAcpSession {
    const s = this.sessions.get(sessionId)
    if (!s) throw RequestError.invalidParams(`Unknown sessionId: ${sessionId}`)
    return s
  }

  /**
   * Used by session/load: create a session object bound to an existing sessionId/proc
   * if it isn't already registered.
   */
  getOrCreate(sessionId: string, params: SessionCreateParams & { proc: PiRpcProcess }): PiAcpSession {
    const existing = this.sessions.get(sessionId)
    if (existing) return existing

    const session = new PiAcpSession({
      sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      proc: params.proc,
      conn: params.conn,
      fileCommands: params.fileCommands ?? [],
      autoTitle: false,
      generateTitle: isTitleGenerationEnabled(),
      piCommand: params.piCommand,
      additionalDirectories: params.additionalDirectories ?? [],
      protocolVersion: params.protocolVersion ?? 1
    })

    this.sessions.set(sessionId, session)
    return session
  }
}

export class PiAcpSession {
  readonly sessionId: string
  readonly cwd: string
  readonly mcpServers: McpServer[]
  readonly additionalDirectories: string[]

  private startupInfo: string | null = null
  private startupInfoSent = false
  private initialTitlePending: boolean
  private lastPublishedTitle: string | null | undefined
  private titleUpdateQueue: Promise<void> = Promise.resolve()

  // Titles: a first-prompt placeholder keeps the thread named while it runs, then
  // one turn-end request turns the first prompt and answer into a title.
  private titleSource: TitleSource = 'none'
  private titleGenerationAttempted = false
  private titleGenerationInFlight = false
  private readonly assignedTitles = new Set<string>()
  private readonly titleAbort = new AbortController()
  private readonly titleGenerator: SessionTitleGenerator | null
  private readonly piCommand: string | undefined
  private disposed = false
  private terminalError: Error | null = null

  /** The session was closed or its pi process exited; it takes no more prompts. */
  get isClosed(): boolean {
    return this.disposed || this.terminalError !== null
  }

  // Inputs for the title request: the session's opening message and the assistant
  // text of the turn that just settled.
  private firstPromptText: string | null = null
  private turnAssistantText = ''

  readonly proc: PiRpcProcess
  private readonly conn: AcpClientConnection
  private readonly fileCommands: FileSlashCommand[]
  private readonly protocolVersion: number

  // Used to map abort semantics to ACP stopReason.
  // Applies to the currently running turn.
  private cancelRequested = false

  // Steers whose RPC has not answered yet. pi queues steering messages asynchronously, so a
  // cancel has to let them land before `clear_queue`, or the queue misses them.
  private readonly steersInFlight = new Set<Promise<void>>()

  // Current in-flight turn (if any). Additional prompts are queued.
  private pendingTurn: PendingTurn | null = null
  // A run pi started on its own (e.g. from a hook) that no prompt owns. It still takes steers and
  // blocks the next queued prompt, but has no ACP response to settle.
  private untrackedRun = false
  private readonly turnQueue: QueuedTurn[] = []
  // Track tool call statuses and ensure they are monotonic (pending -> in_progress -> completed).
  // Some pi events can arrive out of order (e.g. late toolcall_* deltas after execution starts),
  // and clients may hide progress if we ever downgrade back to `pending`.
  private currentToolCalls = new Map<string, 'pending' | 'in_progress'>()

  // Tool calls from the plan bridge are rendered as ACP `plan` updates, not as tool calls.
  private readonly planToolCallIds = new Set<string>()

  // Stable id for the assistant message currently streaming. ACP clients use a
  // change in `messageId` to know a new message started.
  private currentMessageId: string | null = null
  private lastAssistantMessageId: string | null = null

  // pi can emit multiple `turn_end` and `agent_end` events for a single user prompt
  // when retry, compaction, or queued continuations run. The session-level prompt
  // completes only when `agent_settled` is emitted.
  private inAgentLoop = false

  // For ACP diff support: capture file contents before edit/write mutations,
  // then emit ToolCallContent {type:"diff"}. Compatible structured edit/write
  // events may need to be implemented in pi in the future.
  private fileSnapshots = new Map<string, { path: string; oldText: string | null }>()
  private fileMutationToolCallIds = new Set<string>()
  private bashToolCallIds = new Set<string>()
  private bashOutputSnapshots = new Map<string, string>()

  // Calls pi has started but not yet produced output for, and those a dialog is gating. pi's UI
  // requests carry no tool call id, so this is how a started call is tied to the open dialog.
  private toolCallsAwaitingOutput = new Set<string>()
  private toolCallsHeldByDialog = new Set<string>()
  private openExtensionDialogs = 0

  // Ensure `session/update` notifications are sent in order and can be awaited
  // before completing a `session/prompt` request.
  private lastEmit: Promise<void> = Promise.resolve()
  private emitQueueDepth = 0
  private deliveryLatencyMs: number | null = null
  private deltaBuffer: {
    sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk'
    text: string
    /** ACP v2 streams one message id per assistant message; a new id starts a new batch. */
    messageId?: string
  } | null = null
  private deltaFlushTimer: ReturnType<typeof setTimeout> | null = null

  private static readonly deltaFlushMinMs = 100
  private static readonly deltaFlushMaxMs = 250
  private static readonly deltaFlushMaxChars = 16 * 1024

  // Late reasoning often trails the answer, and sending the answer text first splits the
  // thought block in the client. Hold answer text briefly so a trailing thought keeps its place.
  private readonly answerHoldMs = answerHoldMsFromEnv()
  private messageHasThinking = false
  private answerShown = false
  private heldAnswer = ''
  private heldAnswerIndex: number | undefined
  private heldAnswerSince = 0
  private answerHoldTimer: NodeJS.Timeout | null = null

  private lastUsage: string | null = null
  private usageRequest: Promise<void> | null = null

  constructor(opts: {
    sessionId: string
    cwd: string
    mcpServers: McpServer[]
    proc: PiRpcProcess
    conn: AcpClientConnection
    fileCommands?: FileSlashCommand[]
    autoTitle?: boolean
    /** Generate a conversation title when a turn ends (default: on). */
    generateTitle?: boolean
    /** pi executable used for the title request; defaults to the one running the session. */
    piCommand?: string
    /** Test seam; production uses the out-of-band pi request. */
    titleGenerator?: SessionTitleGenerator
    additionalDirectories?: string[]
    /** ACP protocol version this session is served over (2 adds state updates). */
    protocolVersion?: number
  }) {
    this.sessionId = opts.sessionId
    this.cwd = opts.cwd
    this.mcpServers = opts.mcpServers
    this.additionalDirectories = opts.additionalDirectories ?? []
    this.proc = opts.proc
    this.conn = opts.conn
    this.fileCommands = opts.fileCommands ?? []
    this.initialTitlePending = opts.autoTitle ?? false
    this.piCommand = opts.piCommand
    this.titleGenerator = (opts.generateTitle ?? true) ? (opts.titleGenerator ?? generateSessionTitle) : null
    this.protocolVersion = opts.protocolVersion ?? 1

    this.proc.onEvent(ev => this.handlePiEvent(ev))
    // A pi that exited (e.g. it crashed) leaves the session unusable: pending work is failed here,
    // and the adapter restarts it from the session file on the next prompt.
    this.proc.onExit(error => {
      this.terminalError = error
      this.failUnfinishedToolCalls()
      const turn = this.pendingTurn
      this.pendingTurn = null
      this.inAgentLoop = false
      if (!turn) return
      if (this.cancelRequested) {
        turn.resolve('cancelled')
        return
      }
      const failure = toPromptError(error)
      turn.reject(failure)
      for (const queued of this.turnQueue.splice(0)) queued.reject(failure)
    })
  }

  /** Stop background work (title generation) before the pi process goes away. */
  dispose(): void {
    this.disposed = true
    this.titleAbort.abort()
  }

  setStartupInfo(text: string) {
    this.startupInfo = text
    this.startupInfoSent = false
  }

  /**
   * Best-effort attempt to send startup info outside of a prompt turn.
   * Some clients (e.g. Zed) may only render agent messages once the UI is ready;
   * callers can invoke this shortly after session/new returns.
   */
  sendStartupInfoIfPending(): void {
    if (this.startupInfoSent || !this.startupInfo) return
    this.startupInfoSent = true

    this.emit({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: this.startupInfo }
    })
  }

  async prompt(message: string, images: unknown[] = [], title?: string): Promise<StopReason> {
    // pi RPC mode disables slash command expansion, so we do it here.
    const expandedMessage = expandSlashCommand(message, this.fileCommands)

    const turnPromise = new Promise<StopReason>((resolve, reject) => {
      const queued: QueuedTurn = { message: expandedMessage, images, title, resolve, reject }

      // If a turn is already running, enqueue.
      if (this.pendingTurn || this.untrackedRun) {
        this.turnQueue.push(queued)

        // Best-effort: notify client that a prompt was queued.
        // This doesn't work in Zed yet, needs to be revisited
        this.emit({
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: `Queued message (position ${this.turnQueue.length}).`
          }
        })

        // Also publish queue depth via session info metadata.
        // This also not visible in the client
        this.emit({
          sessionUpdate: 'session_info_update',
          _meta: { piAcp: { queueDepth: this.turnQueue.length, running: true } }
        })

        return
      }

      // No turn is running; start immediately.
      this.startTurn(queued)
    })

    return turnPromise
  }

  /**
   * Execute a Pi extension command through RPC without waiting for `agent_settled`.
   * Extension handlers may run child agents and extension UI requests, but the parent
   * Pi session does not start an agent loop for the command itself, so the RPC response
   * is the authoritative completion boundary.
   */
  async runExtensionCommand(message: string): Promise<StopReason> {
    if (this.pendingTurn) {
      throw RequestError.invalidParams('Cannot start an extension command while an agent turn is running')
    }

    this.cancelRequested = false
    this.emit({
      sessionUpdate: 'session_info_update',
      _meta: {
        piAcp: { queueDepth: 0, running: true, extensionCommand: message.trim().split(/\s+/, 1)[0] }
      }
    })

    try {
      await this.proc.prompt(message, [])
      await this.flushEmits()
      await this.publishContextUsage()
      return this.cancelRequested ? 'cancelled' : 'end_turn'
    } catch (error) {
      const authError = maybeAuthRequiredError(error)
      if (authError) throw authError
      return this.cancelRequested ? 'cancelled' : 'error'
    } finally {
      this.emit({
        sessionUpdate: 'session_info_update',
        _meta: { piAcp: { queueDepth: 0, running: false } }
      })
      await this.flushEmits()
    }
  }

  /** Cancel in-flight work and give the turn a moment to settle before teardown. */
  async cancelForClose(): Promise<void> {
    if (!this.pendingTurn) return
    await this.cancel().catch(() => {})
    // Wait for the turn to actually settle so the cancelled idle is sent before
    // the close response, then flush whatever the settle produced.
    const deadline = Date.now() + 500
    while (this.pendingTurn && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    await this.flushEmits()
  }

  // pi delivers steering messages sent while it is idle, or while a run is being cancelled, with the
  // next prompt, so only a run pi hasn't finished takes them.
  get isRunning(): boolean {
    if (this.cancelRequested) return false
    return this.untrackedRun || (this.pendingTurn !== null && !this.pendingTurn.piSettled)
  }

  /** Inject a message into the running turn. Callers must check `isRunning` first. */
  async steer(message: string, images: unknown[] = []): Promise<void> {
    const steer = this.proc.steer(message, images)
    this.steersInFlight.add(steer)
    try {
      await steer
    } finally {
      this.steersInFlight.delete(steer)
    }
  }

  async cancel(): Promise<void> {
    // Cancel current and clear any queued prompts.
    this.cancelRequested = true

    if (this.turnQueue.length) {
      const queued = this.turnQueue.splice(0, this.turnQueue.length)
      for (const t of queued) t.resolve('cancelled')

      this.emit({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Cleared queued prompts.' }
      })
      this.emit({
        sessionUpdate: 'session_info_update',
        _meta: { piAcp: { queueDepth: 0, running: Boolean(this.pendingTurn) || this.untrackedRun } }
      })
    }

    // pi keeps queued steering messages across an abort and delivers them with the next prompt.
    // The clear is not awaited before abort, so a new prompt can't slip in between and be aborted.
    // Commands run concurrently in pi, so steers it hasn't queued yet must finish before clearing.
    const steers = [...this.steersInFlight]
    const clear = () => this.proc.clearQueue().catch(() => {})
    const cleared = steers.length
      ? Promise.allSettled(steers).then(clear)
      : this.pendingTurn || this.untrackedRun
        ? clear()
        : undefined

    // Abort the currently running turn (if any). If nothing is running, this is a no-op.
    await Promise.all([cleared, this.proc.abort()])
  }

  wasCancelRequested(): boolean {
    return this.cancelRequested
  }

  async setSessionName(name: string): Promise<void> {
    return this.enqueueTitleUpdate(async () => {
      // An explicit rename wins: it must never be replaced by a generated title.
      this.titleSource = 'fixed'
      this.assignedTitles.add(name)
      // Stop a title request already in flight; the session is named now.
      this.titleAbort.abort()
      await this.proc.setSessionName(name)
      this.publishTitle(name)
    })
  }

  /**
   * Publish the title stored with an existing session (session/load, /resume).
   * Restored titles are treated as fixed so a new turn cannot rename them.
   */
  async restoreTitle(title: string): Promise<void> {
    this.titleSource = 'fixed'
    this.assignedTitles.add(title)
    this.titleAbort.abort()
    await this.publishTitle(title, null)
  }

  private enqueueTitleUpdate(update: () => Promise<void>): Promise<void> {
    const result = this.titleUpdateQueue.then(update)
    this.titleUpdateQueue = result.catch(() => {})
    return result
  }

  publishTitle(title: string | null, updatedAt: string | null = new Date().toISOString()): Promise<void> {
    if (this.lastPublishedTitle === title) return this.lastEmit
    this.lastPublishedTitle = title
    this.emit({
      sessionUpdate: 'session_info_update',
      title,
      ...(updatedAt ? { updatedAt } : {})
    })
    return this.lastEmit
  }

  private async maybeAutoTitle(title?: string): Promise<void> {
    if (!this.initialTitlePending || !title) return
    this.initialTitlePending = false

    try {
      await this.enqueueTitleUpdate(async () => {
        const state = (await this.proc.getState()) as { sessionName?: unknown } | null
        const currentTitle = typeof state?.sessionName === 'string' ? state.sessionName.trim() : ''
        if (currentTitle) {
          this.titleSource = 'fixed'
          this.publishTitle(currentTitle)
          return
        }
        if (this.lastPublishedTitle) return

        this.assignedTitles.add(title)
        await this.proc.setSessionName(title)
        this.titleSource = 'placeholder'
        this.publishTitle(title)
      })
    } catch {
      // Auto-titling is best-effort and must not fail the completed prompt.
    }
  }

  /**
   * Title the session once, after its first turn settles and after the stop
   * reason is delivered. The input is the first prompt plus that turn's answer;
   * a cancelled or failed turn passes an empty answer so the prompt still names
   * the session. A failed request keeps the placeholder and is not retried.
   */
  private maybeGenerateTitle(reason: StopReason): void {
    if (!this.titleGenerator || this.disposed) return
    if (this.titleSource === 'fixed' || this.titleSource === 'generated') return
    if (this.titleGenerationInFlight || this.titleGenerationAttempted) return
    if (!this.firstPromptText) return

    this.titleGenerationAttempted = true
    this.titleGenerationInFlight = true

    const assistantText = reason === 'end_turn' ? this.turnAssistantText : ''
    void this.runTitleGeneration(this.firstPromptText, assistantText).finally(() => {
      this.titleGenerationInFlight = false
    })
  }

  private async runTitleGeneration(userPrompt: string, assistantText: string): Promise<void> {
    const generator = this.titleGenerator
    if (!generator) return

    try {
      const model = await this.readSessionModel()
      if (this.isTitleStale()) return

      const title = await generator({
        cwd: this.cwd,
        piCommand: this.piCommand,
        provider: model.provider,
        modelId: model.id,
        userPrompt,
        assistantText,
        signal: this.titleAbort.signal
      })

      const clean = title ? sanitizeGeneratedTitle(title) : null
      if (!clean || this.disposed) return

      await this.enqueueTitleUpdate(async () => {
        // A rename may have landed while the model was answering.
        if (this.titleSource === 'fixed' || this.titleSource === 'generated') return

        this.assignedTitles.add(clean)
        await this.proc.setSessionName(clean)
        this.titleSource = 'generated'
        this.publishTitle(clean)
      })
    } catch {
      // Titling is auxiliary; a failed request leaves the placeholder in place.
    }
  }

  private isTitleStale(): boolean {
    return this.disposed || this.titleSource === 'fixed' || this.titleSource === 'generated'
  }

  private async readSessionModel(): Promise<{ provider?: string; id?: string }> {
    try {
      const state = (await this.proc.getState()) as { model?: { provider?: unknown; id?: unknown } } | null
      const provider = typeof state?.model?.provider === 'string' ? state.model.provider : undefined
      const id = typeof state?.model?.id === 'string' ? state.model.id : undefined
      return { provider, id }
    } catch {
      return {}
    }
  }

  private ensureMessageId(): string {
    if (!this.currentMessageId) {
      this.currentMessageId = crypto.randomUUID()
      this.lastAssistantMessageId = this.currentMessageId
    }
    return this.currentMessageId
  }

  private emitState(state: 'running' | 'idle', stopReason?: StopReason): void {
    if (this.protocolVersion !== 2) return
    this.emit({
      sessionUpdate: 'state_update',
      state,
      ...(stopReason ? { stopReason } : {})
    } as unknown as SessionUpdate)
  }

  /** Id of the most recent assistant message, for ACP v2 prompt responses. */
  get lastMessageId(): string | null {
    return this.lastAssistantMessageId
  }

  private emitImmediate(update: SessionUpdate): void {
    if (this.disposed) return
    // Serialize update delivery.
    this.emitQueueDepth += 1
    this.lastEmit = this.lastEmit
      .then(async () => {
        if (this.disposed) return
        const startedAt = Date.now()
        await this.conn.sessionUpdate({
          sessionId: this.sessionId,
          update
        })
        const elapsed = Date.now() - startedAt
        this.deliveryLatencyMs =
          this.deliveryLatencyMs === null ? elapsed : this.deliveryLatencyMs * 0.75 + elapsed * 0.25
      })
      .catch(() => {
        // Ignore notification errors (client may have gone away). We still want
        // prompt completion.
      })
      .finally(() => {
        this.emitQueueDepth = Math.max(0, this.emitQueueDepth - 1)
      })
  }

  private deltaFlushDelayMs(): number {
    // Adapt to both queued notifications and slow delivery. This keeps fast
    // clients responsive while preventing token-rate producers from creating
    // an unbounded promise and transport backlog.
    const pressure = Math.max(this.emitQueueDepth, Math.ceil((this.deliveryLatencyMs ?? 0) / 20))
    return Math.min(PiAcpSession.deltaFlushMaxMs, PiAcpSession.deltaFlushMinMs * Math.max(1, pressure))
  }

  private flushDeltaBuffer(): void {
    if (this.deltaFlushTimer) {
      clearTimeout(this.deltaFlushTimer)
      this.deltaFlushTimer = null
    }
    const buffered = this.deltaBuffer
    this.deltaBuffer = null
    if (!buffered) return
    this.emitImmediate({
      sessionUpdate: buffered.sessionUpdate,
      ...(buffered.messageId ? { messageId: buffered.messageId } : {}),
      content: { type: 'text', text: buffered.text } satisfies ContentBlock
    })
  }

  private emitDelta(
    sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk',
    text: string,
    messageId?: string
  ): void {
    if (!text) return
    if (
      this.deltaBuffer &&
      (this.deltaBuffer.sessionUpdate !== sessionUpdate || this.deltaBuffer.messageId !== messageId)
    ) {
      this.flushDeltaBuffer()
    }
    const block = { sessionUpdate, text: '', ...(messageId ? { messageId } : {}) }
    // An idle stream sends its first delta at once; deltas within the following window are batched.
    if (!this.deltaBuffer && !this.deltaFlushTimer && this.emitQueueDepth === 0) {
      this.emitImmediate({
        sessionUpdate,
        ...(messageId ? { messageId } : {}),
        content: { type: 'text', text } satisfies ContentBlock
      })
      this.deltaFlushTimer = setTimeout(() => this.flushDeltaBuffer(), this.deltaFlushDelayMs())
      return
    }
    if (!this.deltaBuffer) this.deltaBuffer = block
    this.deltaBuffer.text += text
    if (this.deltaBuffer.text.length >= PiAcpSession.deltaFlushMaxChars) {
      this.flushDeltaBuffer()
      return
    }
    if (!this.deltaFlushTimer) {
      this.deltaFlushTimer = setTimeout(() => this.flushDeltaBuffer(), this.deltaFlushDelayMs())
    }
  }

  private emit(update: SessionUpdate): void {
    // Structured events are ordering boundaries. Flush all preceding model
    // text before queueing the event, then start a fresh delta batch afterward.
    this.flushDeltaBuffer()
    this.emitImmediate(update)
  }

  private async flushEmits(): Promise<void> {
    this.flushDeltaBuffer()
    await this.lastEmit
  }

  /** Sends held answer text. Once any answer text is shown, the rest of the message streams directly. */
  private releaseAnswer(): void {
    if (this.answerHoldTimer) clearTimeout(this.answerHoldTimer)
    this.answerHoldTimer = null
    this.heldAnswerIndex = undefined
    const text = this.heldAnswer
    this.heldAnswer = ''
    if (!text) return
    this.answerShown = true
    this.emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  }

  private holdAnswer(): void {
    if (this.answerHoldTimer) clearTimeout(this.answerHoldTimer)
    // Late reasoning extends the hold, but never past a few hold periods.
    const left = this.heldAnswerSince + 5 * this.answerHoldMs - Date.now()
    this.answerHoldTimer = setTimeout(() => this.releaseAnswer(), Math.max(0, Math.min(this.answerHoldMs, left)))
  }

  /**
   * Best-effort: publish the real pi context-window occupancy as ACP `usage_update`.
   * Queued updates are flushed even when the stats query fails or times out, so callers
   * can await this before resolving `session/prompt`.
   */
  async publishContextUsage(): Promise<void> {
    try {
      // Older/stubbed pi processes may not expose the stats RPC at all.
      if (typeof this.proc.getSessionStats === 'function') {
        const update = toUsageUpdate(await this.proc.getSessionStats(SESSION_STATS_TIMEOUT_MS))
        if (update?.sessionUpdate === 'usage_update') {
          const key = JSON.stringify(update)
          if (key !== this.lastUsage) {
            this.lastUsage = key
            this.emit(update)
          }
        }
      }
    } catch {
      // Context usage is auxiliary; never fail or delay the turn because of it.
    }

    await this.flushEmits()
  }

  /**
   * Fetch fresh stats and publish them if they changed. Runs as each message of a turn ends, so
   * clients see usage grow with each prompt, response and tool result; pi persists a message
   * before its `message_end` reaches us, so the stats include it. One request runs at a time.
   */
  private refreshContextUsage(): Promise<void> {
    this.usageRequest ??= this.publishContextUsage().finally(() => {
      this.usageRequest = null
    })
    return this.usageRequest
  }

  private async settleTurn(expected?: PendingTurn, handled = false): Promise<void> {
    if (expected && this.pendingTurn !== expected) return
    // Input an extension handled may still have started a run; that run owns the turn's end.
    if (handled && expected?.modelStarted) return

    // Ensure all updates derived from pi events (plus the final usage update) are
    // delivered before we resolve the ACP `session/prompt` request.
    await this.publishContextUsage()

    if (expected && this.pendingTurn !== expected) return
    if (handled && expected?.modelStarted) return

    const turn = this.pendingTurn
    const reason: StopReason = this.cancelRequested ? 'cancelled' : (turn?.completionReason ?? 'end_turn')
    const hadTurn = turn !== null
    if (hadTurn) {
      this.emitState('idle', reason)
      await this.flushEmits()
    }

    this.pendingTurn = null
    this.inAgentLoop = false

    if (turn) {
      if (turn.error !== undefined && !this.cancelRequested) {
        turn.reject(turn.error)
        // pi's state is unknown after a failed run, so queued prompts must not run on it.
        for (const queued of this.turnQueue.splice(0)) queued.reject(turn.error)
      } else {
        turn.resolve(reason)
      }
    }

    // Fire-and-forget: the client got its stop reason, the title lands right after.
    if (hadTurn) this.maybeGenerateTitle(reason)

    this.startNextQueuedTurn()
  }

  private startNextQueuedTurn(): void {
    const next = this.turnQueue.shift()
    if (next) {
      this.emit({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Starting queued message. (${this.turnQueue.length} remaining)` }
      })
      this.startTurn(next)
    } else {
      this.emit({
        sessionUpdate: 'session_info_update',
        _meta: { piAcp: { queueDepth: 0, running: false } }
      })
    }
  }

  private emitBashToolCall(params: {
    sessionUpdate: 'tool_call' | 'tool_call_update'
    toolCallId: string
    toolName: string
    args: unknown
    status: 'pending' | 'in_progress'
    locations?: ToolCallLocation[]
    includeTerminal: boolean
  }): void {
    this.bashToolCallIds.add(params.toolCallId)
    this.emit({
      sessionUpdate: params.sessionUpdate,
      toolCallId: params.toolCallId,
      title: bashCommand(params.args) ?? params.toolName,
      kind: 'execute',
      status: params.status,
      locations: params.locations,
      ...(params.includeTerminal ? { content: bashTerminalContent(params.toolCallId) } : {}),
      ...(params.includeTerminal ? { _meta: bashTerminalInfoMeta(params.toolCallId, this.cwd) } : {})
    })
  }

  private emitBashOutputUpdate(params: {
    toolCallId: string
    status: 'in_progress' | 'completed' | 'failed'
    result: unknown
    isError?: boolean
  }): void {
    const text = bashResultText(params.result)
    const previous = this.bashOutputSnapshots.get(params.toolCallId) ?? ''
    const delta = bashOutputDelta(previous, text)
    this.bashOutputSnapshots.set(params.toolCallId, text)

    this.emit({
      sessionUpdate: 'tool_call_update',
      toolCallId: params.toolCallId,
      status: params.status,
      _meta: {
        ...(delta ? bashTerminalOutputMeta(params.toolCallId, delta) : {}),
        ...(params.status === 'completed' || params.status === 'failed'
          ? bashTerminalExitMeta(params.toolCallId, bashExitCode(params.result, Boolean(params.isError)))
          : {})
      }
    })
  }

  /**
   * A call whose stream was aborted or failed is never executed, so pi sends no
   * tool_execution_end for it. Close such calls once the run is over, or the client
   * keeps showing them as running.
   */
  private failUnfinishedToolCalls(): void {
    for (const toolCallId of [...this.currentToolCalls.keys()]) {
      this.emit({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' })
      this.cleanupToolCall(toolCallId)
    }
  }

  private cleanupToolCall(toolCallId: string): void {
    this.currentToolCalls.delete(toolCallId)
    this.toolCallsAwaitingOutput.delete(toolCallId)
    this.toolCallsHeldByDialog.delete(toolCallId)
    this.fileSnapshots.delete(toolCallId)
    this.fileMutationToolCallIds.delete(toolCallId)
    this.bashToolCallIds.delete(toolCallId)
    this.bashOutputSnapshots.delete(toolCallId)
  }

  private startTurn(t: QueuedTurn): void {
    this.cancelRequested = false
    this.emitState('running')
    this.inAgentLoop = false

    if (this.firstPromptText === null) this.firstPromptText = t.message.slice(0, TITLE_SOURCE_MAX_CHARS)
    this.turnAssistantText = ''

    const turn: PendingTurn = {
      title: t.title,
      resolve: t.resolve,
      reject: t.reject,
      completionReason: 'end_turn',
      modelStarted: false,
      piSettled: false
    }
    this.pendingTurn = turn
    void this.maybeAutoTitle(t.title)

    // Publish queue depth (0 because we're starting the turn now).
    this.emit({
      sessionUpdate: 'session_info_update',
      _meta: { piAcp: { queueDepth: this.turnQueue.length, running: true } }
    })

    // Kick off pi, but completion is determined by pi events, not the RPC response.
    // The prompt RPC only acknowledges acceptance; retry, compaction, or queued
    // continuations may emit multiple `agent_end` events before `agent_settled`.
    // Input consumed by an extension runs no model work, so no `agent_settled` follows.
    this.proc.prompt(t.message, t.images).then(
      disposition => {
        if (disposition === 'handled') this.settleTurnGuarded(turn, true)
      },
      err => {
        if (this.disposed || this.pendingTurn !== turn) return
        // If the subprocess errors before we get `agent_settled`, treat as error unless cancelled.
        // Also ensure we flush any already-enqueued updates first.
        void this.flushEmits().finally(() => {
          if (this.disposed || this.pendingTurn !== turn) return
          // pi will not execute calls it never started once the run is gone.
          this.failUnfinishedToolCalls()

          if (this.cancelRequested) {
            this.pendingTurn = null
            this.inAgentLoop = false
            turn.resolve('cancelled')
            this.emit({
              sessionUpdate: 'session_info_update',
              _meta: { piAcp: { queueDepth: this.turnQueue.length, running: false } }
            })
            return
          }

          // A failed prompt is reported to the client, not disguised as a normal turn end.
          this.fail(toPromptError(err))
        })
      }
    )
  }

  /**
   * Reject the running turn with the client-visible error. Settling can start the next
   * queued turn; if that throws, fail the session loudly instead of stalling the queue.
   */
  private fail(error: unknown): void {
    if (this.disposed) return
    const turn = this.pendingTurn
    this.failUnfinishedToolCalls()
    this.pendingTurn = null
    this.inAgentLoop = false
    this.terminalError = error instanceof Error ? error : new Error(String(error))
    this.emit({
      sessionUpdate: 'session_info_update',
      _meta: { piAcp: { queueDepth: this.turnQueue.length, running: false } }
    })
    if (!turn) return
    turn.reject(this.terminalError)
    // The first turn produced no answer; still name the session from its prompt once.
    this.maybeGenerateTitle('error')
    // Fail queued prompts too: pi's state is unknown after a failed run.
    for (const queued of this.turnQueue.splice(0)) queued.reject(this.terminalError)
  }

  private settleTurnGuarded(turn: PendingTurn, handled = false): void {
    void this.settleTurn(turn, handled).catch(err => this.fail(err))
  }

  private handlePiEvent(ev: PiRpcEvent) {
    const type = String((ev as any).type ?? '')

    // Anything but a streaming delta ends the hold, so held text keeps its place in the stream.
    if (type !== 'message_update') this.releaseAnswer()

    switch (type) {
      case 'message_start': {
        this.messageHasThinking = false
        this.answerShown = false
        break
      }

      case 'session_info_changed': {
        const name = (ev as { name?: unknown }).name
        // A name we did not write came from the client, pi's TUI, or an extension:
        // treat it as authoritative and stop generating titles for this session.
        if (typeof name === 'string' && !this.assignedTitles.has(name)) {
          this.titleSource = 'fixed'
          this.titleAbort.abort()
        }
        if (typeof name === 'string' || name === undefined) this.publishTitle(name ?? null)
        break
      }

      case 'message_update': {
        const ame = (ev as any).assistantMessageEvent

        // Stream assistant text.
        if (ame?.type === 'text_delta' && typeof ame.delta === 'string') {
          this.turnAssistantText = (this.turnAssistantText + ame.delta).slice(-TITLE_SOURCE_MAX_CHARS)
          if (this.answerShown || !this.messageHasThinking || this.answerHoldMs === 0) {
            this.answerShown = true
            this.emitDelta('agent_message_chunk', ame.delta, this.ensureMessageId())
          } else {
            if (!this.heldAnswer) {
              this.heldAnswerIndex = typeof ame.contentIndex === 'number' ? ame.contentIndex : undefined
              this.heldAnswerSince = Date.now()
            }
            this.heldAnswer += ame.delta
            if (!this.answerHoldTimer) this.holdAnswer()
          }
          break
        }

        if (ame?.type === 'thinking_delta' && typeof ame.delta === 'string') {
          this.messageHasThinking = true
          // A thinking block after the held text is a new block, not late reasoning.
          const newBlock =
            typeof ame.contentIndex === 'number' &&
            this.heldAnswerIndex !== undefined &&
            ame.contentIndex > this.heldAnswerIndex
          if (newBlock) this.releaseAnswer()
          this.emitDelta('agent_thought_chunk', ame.delta, this.ensureMessageId())
          // Late reasoning is still arriving: keep holding the answer.
          if (this.answerHoldTimer) this.holdAnswer()
          break
        }

        // Surface tool calls ASAP so clients (e.g. Zed) can show a tool-in-use/loading UI
        // while the model is still streaming tool call args.
        if (ame?.type === 'toolcall_start' || ame?.type === 'toolcall_delta' || ame?.type === 'toolcall_end') {
          this.releaseAnswer()
          const toolCall =
            // pi sometimes includes the tool call directly on the event
            (ame as any)?.toolCall ??
            // ...and always includes it in the partial assistant message at contentIndex
            (ame as any)?.partial?.content?.[(ame as any)?.contentIndex ?? 0] ??
            // pi >= 0.84 drops `partial`; its toolcall_start names the call at the top level.
            (ame.type === 'toolcall_start' ? { id: (ame as any).id, name: (ame as any).toolName } : undefined)

          const toolCallId = String((toolCall as any)?.id ?? '')
          const toolName = String((toolCall as any)?.name ?? 'tool')

          if (toolCallId) {
            const rawInput =
              (toolCall as any)?.arguments && typeof (toolCall as any).arguments === 'object'
                ? (toolCall as any).arguments
                : (() => {
                    const s = String((toolCall as any)?.partialArgs ?? '')
                    if (!s) return undefined
                    try {
                      return JSON.parse(s)
                    } catch {
                      return { partialArgs: s }
                    }
                  })()

            // Arguments are only complete at toolcall_end; a partial path would put the
            // client's file links on a truncated location.
            const locations =
              ame.type === 'toolcall_end' ? toToolCallLocations(toolName, rawInput, this.cwd) : undefined
            const existingStatus = this.currentToolCalls.get(toolCallId)
            // Keep the status already reported for this call.
            const status = existingStatus ?? 'pending'

            if (isBashTool(toolName)) {
              if (!existingStatus) this.currentToolCalls.set(toolCallId, 'pending')
              this.emitBashToolCall({
                sessionUpdate: existingStatus ? 'tool_call_update' : 'tool_call',
                toolCallId,
                toolName,
                args: rawInput,
                status,
                locations,
                includeTerminal: !existingStatus
              })
            } else if (!existingStatus) {
              this.currentToolCalls.set(toolCallId, 'pending')
              this.emit({
                sessionUpdate: 'tool_call',
                toolCallId,
                title: toolName,
                kind: toToolKind(toolName),
                status,
                locations,
                rawInput
              })
            } else {
              // Best-effort: keep rawInput updated while args are streaming.
              // Keep the existing status (pending or in_progress).
              this.emit({
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status,
                locations,
                rawInput
              })
            }
          }

          break
        }

        // Ignore other delta/event types for now.
        break
      }

      case 'message_end': {
        this.currentMessageId = null
        const message = (ev as any).message

        // pi reports why an assistant message ended; a token limit is a distinct ACP reason.
        if (message && typeof message === 'object' && message.role === 'assistant' && this.pendingTurn) {
          const reason = stringProp(message, 'stopReason')
          this.pendingTurn.completionReason = reason === 'length' ? 'max_tokens' : 'end_turn'
          if (reason === 'error') this.pendingTurn.error = toPromptError(stringProp(message, 'errorMessage'))
          else if (reason === 'aborted') this.cancelRequested = true
          else if (reason) this.pendingTurn.error = undefined
        }
        // Show the context grow with every message, not only when the whole turn ends.
        void this.refreshContextUsage()

        if (message?.role !== 'custom' || message?.display === false) break

        const text = typeof message.content === 'string' ? message.content : ''
        const details = message.details
        if (!text && !details) break

        this.emit({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text } satisfies ContentBlock,
          _meta: {
            piAcp: {
              customType: typeof message.customType === 'string' ? message.customType : null,
              details: details ?? null
            }
          }
        } as SessionUpdate)
        break
      }

      case 'tool_execution_start': {
        this.currentMessageId = null
        const toolCallId = String((ev as any).toolCallId ?? crypto.randomUUID())
        const toolName = String((ev as any).toolName ?? 'tool')
        const args = (ev as any).args
        this.toolCallsAwaitingOutput.add(toolCallId)
        let line: number | undefined

        if (toolName === 'todo') {
          const planUpdate = planFromTodoArgs(args)
          if (planUpdate) this.emit(planUpdate)
          this.planToolCallIds.add(toolCallId)
          this.currentToolCalls.set(toolCallId, 'in_progress')
          break
        }

        if (isBashTool(toolName)) {
          const locations = toToolCallLocations(toolName, args, this.cwd)
          const existingStatus = this.currentToolCalls.get(toolCallId)
          this.currentToolCalls.set(toolCallId, 'in_progress')
          this.emitBashToolCall({
            sessionUpdate: existingStatus ? 'tool_call_update' : 'tool_call',
            toolCallId,
            toolName,
            args,
            status: 'in_progress',
            locations,
            includeTerminal: !existingStatus
          })
          break
        }

        // Capture pre-mutation file contents so we can emit a structured ACP diff.
        const isFileMutation = toolName === 'edit' || toolName === 'write'
        let snapshotOldText: string | null | undefined
        if (isFileMutation) {
          this.fileMutationToolCallIds.add(toolCallId)
          const p = getToolPath(args)
          if (p) {
            try {
              const abs = isAbsolute(p) ? p : resolvePath(this.cwd, p)
              snapshotOldText = readFileSync(abs, 'utf8')
              this.fileSnapshots.set(toolCallId, { path: p, oldText: snapshotOldText })

              if (toolName === 'edit') {
                for (const needle of getEditOldTexts(args)) {
                  line = findUniqueLineNumber(snapshotOldText, needle)
                  if (typeof line === 'number') break
                }
              }
            } catch {
              snapshotOldText = null
              this.fileSnapshots.set(toolCallId, { path: p, oldText: null })
            }
          }
        }

        const locations = toToolCallLocations(toolName, args, this.cwd, line)

        // If we already surfaced the tool call while the model streamed it, just transition.
        if (!this.currentToolCalls.has(toolCallId)) {
          this.currentToolCalls.set(toolCallId, 'in_progress')
          this.emit({
            sessionUpdate: 'tool_call',
            toolCallId,
            title: toolName,
            kind: toToolKind(toolName),
            status: 'in_progress',
            locations,
            rawInput: args
          })
        } else {
          this.currentToolCalls.set(toolCallId, 'in_progress')
          this.emit({
            sessionUpdate: 'tool_call_update',
            toolCallId,
            status: 'in_progress',
            locations,
            rawInput: args
          })
        }

        break
      }

      case 'tool_execution_update': {
        const toolCallId = String((ev as any).toolCallId ?? '')
        if (!toolCallId) break
        // Output means the call is past every gate.
        this.toolCallsAwaitingOutput.delete(toolCallId)
        this.toolCallsHeldByDialog.delete(toolCallId)
        if (this.currentToolCalls.has(toolCallId)) this.currentToolCalls.set(toolCallId, 'in_progress')

        const partial = (ev as any).partialResult
        if (this.bashToolCallIds.has(toolCallId)) {
          this.emitBashOutputUpdate({ toolCallId, status: 'in_progress', result: partial })
          break
        }

        const text = this.fileMutationToolCallIds.has(toolCallId) ? '' : toolResultToText(partial)

        this.emit({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'in_progress',
          content: text
            ? ([{ type: 'content', content: { type: 'text', text } }] satisfies ToolCallContent[])
            : undefined,
          ...(this.fileMutationToolCallIds.has(toolCallId) ? {} : { rawOutput: partial })
        })
        break
      }

      case 'tool_execution_end': {
        const toolCallId = String((ev as any).toolCallId ?? '')
        if (!toolCallId) break

        const result = (ev as any).result
        const isError = Boolean((ev as any).isError)
        if (this.planToolCallIds.delete(toolCallId)) {
          this.cleanupToolCall(toolCallId)
          break
        }
        if (this.bashToolCallIds.has(toolCallId)) {
          this.emitBashOutputUpdate({
            toolCallId,
            status: isError ? 'failed' : 'completed',
            result,
            isError
          })
          this.cleanupToolCall(toolCallId)
          break
        }

        const text = toolResultToText(result)

        const snapshot = this.fileSnapshots.get(toolCallId)
        let content: ToolCallContent[] | undefined
        let hasStructuredDiff = false

        if (!isError && snapshot) {
          try {
            const abs = isAbsolute(snapshot.path) ? snapshot.path : resolvePath(this.cwd, snapshot.path)
            const newText = readFileSync(abs, 'utf8')
            if (snapshot.oldText === null || newText !== snapshot.oldText) {
              hasStructuredDiff = true
              content = [
                {
                  type: 'diff',
                  path: snapshot.path,
                  oldText: snapshot.oldText,
                  newText
                }
              ]
            }
          } catch {
            // ignore; fall back to text only
          }
        }

        if (!content && !hasStructuredDiff && text) {
          content = [{ type: 'content', content: { type: 'text', text } }] satisfies ToolCallContent[]
        }

        this.emit({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: isError ? 'failed' : 'completed',
          content,
          ...(hasStructuredDiff ? {} : { rawOutput: result })
        })

        this.cleanupToolCall(toolCallId)
        break
      }

      case 'extension_error': {
        const source = stringProp(ev, 'extensionPath') ?? 'unknown'
        const error = stringProp(ev, 'error') ?? 'unknown error'
        // pi puts `command:<name>` in extensionPath for a failed command and the SKILL.md path for a skill.
        const text =
          ev.event === 'command'
            ? `/${source.replace(/^command:/, '')} failed: ${error}`
            : ev.event === 'skill_expansion'
              ? `Skill "${source}" could not be loaded: ${error}`
              : `Extension "${source}" error: ${error}`
        this.emit({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `\n\n${text}\n\n` },
          _meta: { piAcp: { notify: { level: 'error' } } }
        })
        break
      }

      case 'extension_ui_request': {
        void this.handleExtensionUiRequest(ev).catch(() => {
          const id = stringProp(ev, 'id')
          if (!id) {
            return
          }

          void this.proc.sendExtensionUiResponse({ id, cancelled: true }).catch(() => {})
        })
        break
      }

      case 'auto_retry_start': {
        this.emit({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: formatAutoRetryMessage(ev) } satisfies ContentBlock
        })
        break
      }

      case 'auto_retry_end': {
        if ((ev as any).success === false) {
          // Terminal failure: say how many attempts pi burned before giving up.
          if (this.pendingTurn) {
            const reason = stringProp(ev, 'finalError')?.trim()
            const error = toPromptError(reason || this.pendingTurn.error)
            const attempt = (ev as any).attempt
            this.pendingTurn.error =
              typeof attempt === 'number' && Number.isSafeInteger(attempt) && attempt > 0
                ? new RequestError(
                    error.code,
                    `${error.message} (after ${attempt} ${attempt === 1 ? 'retry' : 'retries'})`,
                    error.data
                  )
                : error
          }
          break
        }
        if ((ev as any).success !== true) break
        this.emit({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Retry finished, resuming.' } satisfies ContentBlock
        })
        break
      }

      case 'auto_compaction_start':
      case 'compaction_start': {
        // Manual compaction is reported by the command that asked for it.
        if ((ev as any).reason === 'manual') break
        this.emit({
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Context nearing limit, running automatic compaction...'
          } satisfies ContentBlock
        })
        break
      }

      case 'auto_compaction_end':
      case 'compaction_end': {
        if ((ev as any).reason === 'manual') break
        if ((ev as any).aborted === true) {
          if (this.pendingTurn) this.pendingTurn.error = toPromptError('Compaction was cancelled.')
          break
        }
        // A failed compaction must never be reported as if the turn continued normally.
        if (typeof (ev as any).errorMessage === 'string' || (ev as any).result === null) {
          if (this.pendingTurn) this.pendingTurn.error = toPromptError((ev as any).errorMessage)
          break
        }
        if (!(ev as any).result) break
        this.emit({
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Automatic compaction finished; context was summarized to continue the session.'
          } satisfies ContentBlock
        })
        break
      }

      case 'agent_start': {
        this.inAgentLoop = true
        if (this.pendingTurn && !this.pendingTurn.piSettled) this.pendingTurn.modelStarted = true
        else {
          this.untrackedRun = true
          // A cancel before this run doesn't apply to it; a settling turn still needs its reason.
          if (!this.pendingTurn) this.cancelRequested = false
        }
        break
      }

      case 'turn_end': {
        // pi uses `turn_end` for sub-steps (e.g. tool_use) and will often start another turn.
        // Do NOT resolve the ACP `session/prompt` here; wait for `agent_settled`.
        break
      }

      case 'agent_end': {
        // One low-level run ended. Pi may still retry, compact, or process a queued
        // continuation, so keep the ACP turn open until `agent_settled`.
        this.inAgentLoop = false
        break
      }

      case 'agent_settled': {
        this.failUnfinishedToolCalls()
        if (this.untrackedRun) {
          this.untrackedRun = false
          if (!this.pendingTurn) this.startNextQueuedTurn()
        } else if (this.pendingTurn) {
          this.pendingTurn.piSettled = true
          this.settleTurnGuarded(this.pendingTurn)
        }
        break
      }

      default:
        break
    }
  }

  /**
   * pi emits `tool_execution_start` before its `tool_call` hooks run, and its UI requests carry no
   * tool call id. While a dialog is open, show started calls that have produced no output yet as
   * `pending`, since one of them is likely waiting on that dialog. They resume as `in_progress`
   * only on approval; after a decline pi ends the gated call, so it stays `pending` until then.
   */
  private async withToolCallsHeldForDialog(run: () => Promise<boolean>): Promise<void> {
    this.openExtensionDialogs++
    for (const toolCallId of this.toolCallsAwaitingOutput) {
      if (this.currentToolCalls.get(toolCallId) !== 'in_progress') continue
      this.toolCallsHeldByDialog.add(toolCallId)
      this.setToolCallStatus(toolCallId, 'pending')
    }

    let approved = false
    try {
      approved = await run()
    } finally {
      this.openExtensionDialogs--
      if (approved && this.openExtensionDialogs === 0) {
        for (const toolCallId of this.toolCallsHeldByDialog) {
          if (this.currentToolCalls.get(toolCallId) === 'pending') this.setToolCallStatus(toolCallId, 'in_progress')
        }
      }
      if (this.openExtensionDialogs === 0) this.toolCallsHeldByDialog.clear()
    }
  }

  private setToolCallStatus(toolCallId: string, status: 'pending' | 'in_progress'): void {
    this.currentToolCalls.set(toolCallId, status)
    this.emit({ sessionUpdate: 'tool_call_update', toolCallId, status })
  }

  private async handleExtensionUiRequest(ev: PiRpcEvent): Promise<void> {
    const id = stringProp(ev, 'id')
    const method = stringProp(ev, 'method')
    if (!id) {
      return
    }

    if (method === 'select') {
      await this.withToolCallsHeldForDialog(() => this.handleExtensionSelect(ev, id))
      return
    }

    if (method === 'confirm') {
      await this.withToolCallsHeldForDialog(() => this.handleExtensionConfirm(ev, id))
      return
    }

    if (method === 'input' || method === 'editor') {
      this.emit({
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: `Pi ${method} UI request is not supported in ACP yet; cancelling it.`
        } satisfies ContentBlock
      })
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return
    }

    if (method === 'notify') {
      this.emit({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: stringProp(ev, 'message') ?? 'Pi notification' } satisfies ContentBlock,
        _meta: { piAcp: { notify: { level: stringProp(ev, 'notifyType') ?? 'info' } } }
      })
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return
    }

    await this.proc.sendExtensionUiResponse({ id, cancelled: true })
  }

  private async handleExtensionSelect(ev: PiRpcEvent, id: string): Promise<boolean> {
    const rawOptions = ev.options
    const options = Array.isArray(rawOptions) ? rawOptions.map(option => String(option)) : []
    if (!options.length) {
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return false
    }

    const permissionOptions: PermissionOption[] = options.map((name, index) => ({
      optionId: `${CHOICE_OPTION_PREFIX}${index}`,
      name,
      kind: toPermissionOptionKind(name)
    }))

    const selected = await this.requestExtensionPermission(id, ev, permissionOptions)
    if (selected === null) {
      return false
    }

    const selectedOptionId = selected.outcome.outcome === 'selected' ? selected.outcome.optionId : null
    const index = selectedOptionId === null ? null : optionIndex(selectedOptionId)
    const value = index === null ? null : (options.at(index) ?? null)
    await this.proc.sendExtensionUiResponse(value === null ? { id, cancelled: true } : { id, value })
    return index !== null && permissionOptions[index]?.kind === 'allow_once'
  }

  private async handleExtensionConfirm(ev: PiRpcEvent, id: string): Promise<boolean> {
    const selected = await this.requestExtensionPermission(id, ev, CONFIRM_PERMISSION_OPTIONS)
    if (selected === null) {
      return false
    }

    if (selected.outcome.outcome === 'cancelled') {
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return false
    }

    const confirmed = selected.outcome.optionId === 'yes'
    await this.proc.sendExtensionUiResponse({ id, confirmed })
    return confirmed
  }

  private async requestExtensionPermission(
    id: string,
    ev: PiRpcEvent,
    options: PermissionOption[]
  ): Promise<PermissionResponse | null> {
    try {
      return await this.conn.requestPermission({
        sessionId: this.sessionId,
        toolCall: extensionUiToolCall(id, ev),
        options
      })
    } catch {
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return null
    }
  }
}

function extensionUiToolCall(id: string, ev: PiRpcEvent) {
  const method = stringProp(ev, 'method') ?? 'ui'
  const title = stringProp(ev, 'title') ?? `Pi ${method}`
  const rawInput: Record<string, unknown> = { method }

  for (const key of EXTENSION_UI_RAW_INPUT_KEYS) {
    if (Object.hasOwn(ev, key)) rawInput[key] = ev[key]
  }

  return {
    toolCallId: `pi-ui-${id}`,
    title,
    kind: 'other' as const,
    status: 'pending' as const,
    rawInput
  }
}

function stringProp(source: Record<string, unknown>, key: string): string | null {
  const value = source[key]
  return typeof value === 'string' ? value : null
}

function optionIndex(optionId: string): number | null {
  if (!optionId.startsWith(CHOICE_OPTION_PREFIX)) {
    return null
  }

  const rawIndex = optionId.slice(CHOICE_OPTION_PREFIX.length)
  if (!rawIndex) {
    return null
  }

  const index = Number(rawIndex)
  return Number.isSafeInteger(index) && index >= 0 && String(index) === rawIndex ? index : null
}

function formatAutoRetryMessage(ev: PiRpcEvent): string {
  const attempt = Number((ev as any).attempt)
  const maxAttempts = Number((ev as any).maxAttempts)
  const delayMs = Number((ev as any).delayMs)

  if (!Number.isFinite(attempt) || !Number.isFinite(maxAttempts) || !Number.isFinite(delayMs)) {
    return 'Retrying...'
  }

  let delaySeconds = Math.round(delayMs / 1000)
  if (delayMs > 0 && delaySeconds === 0) delaySeconds = 1

  return `Retrying (attempt ${attempt}/${maxAttempts}, waiting ${delaySeconds}s)...`
}

export function toToolKind(toolName: string): ToolKind {
  switch (toolName) {
    case 'read':
      return 'read'
    case 'write':
    case 'edit':
      return 'edit'
    case 'bash':
      return 'execute'
    default:
      return 'other'
  }
}
