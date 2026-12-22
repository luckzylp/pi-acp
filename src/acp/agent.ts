import {
  RequestError,
  type AuthenticateRequest,
  type CancelNotification,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type ContentBlock,
  type ForkSessionRequest,
  type ForkSessionResponse,
  type InitializeRequest,
  type InitializeResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type LogoutRequest,
  type LogoutResponse,
  type NewSessionRequest,
  type PromptRequest,
  type PromptResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionConfigOption,
  type SessionConfigSelectOption,
  type SessionConfigSelectOptions,
  type SessionInfo,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
  type StopReason,
  type DeleteSessionRequest,
  type DeleteSessionResponse
} from '@agentclientprotocol/sdk/unstable'
import type { AcpClientConnection } from './connection.js'
import { getAuthMethods } from './auth.js'
import { toPromptError } from './prompt-error.js'
import { SessionManager, toToolCallLocations, toToolKind, type PiAcpSession } from './session.js'
import { SessionStore } from './session-store.js'
import { createMcpBridge, disposeMcpBridge } from './mcp-bridge.js'
import { createPlanBridge, disposePlanBridge, isPlanToolEnabled } from './plan-bridge.js'
import { buildExtensionSpawnParams } from './extension-spawn.js'
import { planPiMcpServers } from './mcp.js'
import { PiRpcProcess } from '../pi-rpc/process.js'
import { listPiSessions, findPiSession, readPiSessionTitle } from './pi-sessions.js'
import { normalizePiAssistantText, normalizePiMessageText } from './translate/pi-messages.js'
import { toolResultToText } from './translate/pi-tools.js'
import {
  bashCommand,
  bashExitCode,
  bashResultText,
  bashTerminalContent,
  bashTerminalExitMeta,
  bashTerminalInfoMeta,
  bashTerminalOutputMeta,
  isBashTool
} from './translate/bash.js'
import { promptToPiMessage, promptToSessionTitle } from './translate/prompt.js'
import { loadSlashCommands, parseCommandArgs, toAvailableCommands } from './slash-commands.js'
import { getAgentDir, getEnableSkillCommands, getStartupInfoMode } from './pi-settings.js'
import {
  parseSkillCommand,
  SKILL_COMMAND_PREFIX,
  piCommandPath,
  toAvailableCommandsFromPiGetCommands
} from './pi-commands.js'
import { maybeAuthRequiredError } from './auth-required.js'
import { isAbsolute } from 'node:path'
import { existsSync, readFileSync, realpathSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import type { AvailableCommand } from '@agentclientprotocol/sdk/unstable'
import { join, dirname, basename, resolve } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import crossSpawn from 'cross-spawn'
import { getPiCommand, shouldUseShellForPiCommand } from '../pi-rpc/command.js'
import { normalizeAdditionalDirectories } from './workspace-roots.js'
import { packageInfo } from '../package-info.js'

type AdvertisedModel = {
  /** Config option value, unique across providers: `provider/modelId`. */
  modelId: string
  /** pi provider id; also the id and label of the option's group. */
  provider: string
  /** Model label shown under its provider group, falling back to the model id. */
  name: string
  description?: string | null
}

const MODEL_CONFIG_ID = 'model'

// pi's terminal trims input before looking for a command; its RPC prompt and steer do not.
function commandText(message: string): string {
  const trimmed = message.trimStart()
  return trimmed.startsWith('/') ? trimmed : message
}

/** session/new waits for the command list, so a stalled reply must not hang it. */
const PI_COMMANDS_TIMEOUT_MS = 5_000

/** Commands handled inside `prompt()` without starting a pi turn. */
const BUILTIN_COMMAND_NAMES = new Set([
  'compact',
  'autocompact',
  'export',
  'session',
  'status',
  'name',
  'steering',
  'follow-up',
  'changelog'
])
const THOUGHT_LEVEL_CONFIG_ID = 'thought_level'

function builtinAvailableCommands(): AvailableCommand[] {
  return [
    {
      name: 'compact',
      description: 'Manually compact the session context',
      input: { hint: 'optional custom instructions' }
    },
    {
      name: 'autocompact',
      description: 'Toggle automatic context compaction',
      input: { hint: 'on|off|toggle' }
    },
    {
      name: 'export',
      description: 'Export session to an HTML file in the session cwd'
    },
    {
      name: 'session',
      description: 'Show session stats (messages, tokens, cost, session file)'
    },
    {
      name: 'status',
      description: 'Show ACP adapter, protocol, model, thinking and context info'
    },
    {
      name: 'name',
      description: 'Set session display name',
      input: { hint: '<name>' }
    },
    {
      name: 'steering',
      description: 'Get/set pi steering message delivery mode (how queued steering messages are delivered)',
      input: { hint: '(no args to show) all | one-at-a-time' }
    },
    {
      name: 'follow-up',
      description: 'Get/set pi follow-up message delivery mode (how queued follow-up messages are delivered)',
      input: { hint: '(no args to show) all | one-at-a-time' }
    },
    {
      name: 'changelog',
      description: 'Show pi changelog'
    }
  ]
}

function formatTokenCount(value: number): string {
  return value.toLocaleString('en-US')
}

/**
 * Body of the `/status` command: the adapter's own view of the session, without
 * a model round trip. Fields pi does not model are reported as such rather than
 * invented, so the output stays truthful.
 */
async function buildAcpInfoText(opts: {
  version: string
  protocolVersion: number
  session: PiAcpSession
}): Promise<string> {
  const lines = [`Adapter: pi-acp ${opts.version}`, `ACP: v${opts.protocolVersion}`]

  let state: any = null
  try {
    state = await opts.session.proc.getState()
  } catch {
    // Fall through: the fields below degrade to unknown.
  }

  const model = state?.model
  if (typeof model?.provider === 'string' && typeof model?.id === 'string') {
    lines.push(`Model: ${model.provider}/${model.id}`)
  } else if (typeof model?.id === 'string') {
    lines.push(`Model: ${model.id}`)
  } else {
    lines.push('Model: unknown')
  }

  lines.push(`Thinking: ${typeof state?.thinkingLevel === 'string' ? state.thinkingLevel : 'unknown'}`)
  lines.push('Permission: auto (pi runs tools without asking)')
  lines.push(`Plan tool: ${isPlanToolEnabled() ? 'on' : 'off'}`)
  lines.push('Subagents: off (not supported)')

  let used: number | null = null
  let size: number | null = null
  try {
    const stats: any = await opts.session.proc.getSessionStats()
    if (typeof stats?.contextUsage?.used === 'number') used = stats.contextUsage.used
    if (typeof stats?.contextUsage?.size === 'number') size = stats.contextUsage.size
  } catch {
    // Context usage is auxiliary.
  }

  if (used !== null && size !== null && size > 0) {
    const percent = Math.round((used / size) * 100)
    lines.push(`Context: ${formatTokenCount(used)} / ${formatTokenCount(size)} tokens (${percent}%)`)
  } else {
    lines.push('Context: unknown')
  }

  lines.push(`Session: ${opts.session.sessionId}`)

  return lines.join('\n')
}

function mergeCommands(a: AvailableCommand[], b: AvailableCommand[]): AvailableCommand[] {
  // Preserve order, de-dupe by name (first wins).
  const out: AvailableCommand[] = []
  const seen = new Set<string>()

  for (const c of [...a, ...b]) {
    if (seen.has(c.name)) continue
    seen.add(c.name)
    out.push(c)
  }

  return out
}

export class PiAcpAgent {
  private readonly conn: AcpClientConnection
  private readonly protocolVersion: number
  private readonly sessions = new SessionManager()
  private readonly store = new SessionStore()

  // Sessions closed by this connection stay closed: prompting one must return
  // -32002 until the client explicitly loads/resumes it again.
  private readonly closedSessions = new Set<string>()
  private readonly restoringSessions = new Map<string, Promise<PiAcpSession>>()

  dispose(): void {
    this.sessions.disposeAll()
  }

  // Remember recent session cwd and use it as the default filter.
  private lastSessionCwd: string | null = null

  constructor(conn: AcpClientConnection, config?: { protocolVersion?: number }) {
    this.protocolVersion = config?.protocolVersion ?? 1
    this.conn = conn
  }

  private cleanupFailedNewSession(sessionId: string, state?: any | null): void {
    this.sessions.close(sessionId)

    const sessionFile =
      typeof state?.sessionFile === 'string' && state.sessionFile.trim()
        ? state.sessionFile
        : this.store.get(sessionId)?.sessionFile

    if (typeof sessionFile === 'string' && sessionFile.trim()) {
      try {
        if (existsSync(sessionFile)) unlinkSync(sessionFile)
      } catch {
        // ignore cleanup failures; the auth/internal error is the primary result
      }
    }

    this.store.delete(sessionId)
  }

  private findStoredSession(sessionId: string): { cwd: string; sessionFile: string } | null {
    const stored = this.store.get(sessionId)
    if (stored?.cwd && stored?.sessionFile) {
      return { cwd: stored.cwd, sessionFile: stored.sessionFile }
    }

    const piSession = findPiSession(sessionId)
    if (!piSession) return null

    this.store.upsert({
      sessionId,
      cwd: piSession.cwd,
      sessionFile: piSession.sessionFile
    })

    return {
      cwd: piSession.cwd,
      sessionFile: piSession.sessionFile
    }
  }

  /** pi writes a session's file with its first reply; until then a new pi process can't resume it. */
  private canRestart(sessionId: string): boolean {
    const stored = this.findStoredSession(sessionId)
    return stored !== null && existsSync(stored.sessionFile)
  }

  private async restoreSession(
    sessionId: string,
    opts?: { cwd?: string; mcpServers?: LoadSessionRequest['mcpServers']; additionalDirectories?: string[] }
  ): Promise<PiAcpSession> {
    if (this.closedSessions.has(sessionId)) {
      throw RequestError.sessionNotFound(sessionId)
    }

    const existing = this.sessions.maybeGet(sessionId)
    if (existing && !(existing.isClosed && this.canRestart(sessionId))) return existing
    if (existing) {
      // pi exited (e.g. it crashed); a fresh process picks the session up from its file.
      this.sessions.close(sessionId)
      opts ??= { cwd: existing.cwd, mcpServers: existing.mcpServers }
    }

    const inFlight = this.restoringSessions.get(sessionId)
    if (inFlight) return inFlight

    const restorePromise = (async () => {
      const stored = this.findStoredSession(sessionId)
      if (!stored) {
        throw RequestError.sessionNotFound(sessionId)
      }

      const cwd = opts?.cwd ?? stored.cwd

      let proc: PiRpcProcess
      const mcpBridge = createMcpBridge(planPiMcpServers(opts?.mcpServers).servers)
      const planBridge = createPlanBridge()
      try {
        proc = await PiRpcProcess.spawn({
          cwd,
          sessionPath: stored.sessionFile,
          piCommand: process.env.PI_ACP_PI_COMMAND,
          additionalDirectories: opts?.additionalDirectories,
          ...buildExtensionSpawnParams(mcpBridge, planBridge)
        })
      } catch (e: any) {
        disposeMcpBridge(mcpBridge)
        disposePlanBridge(planBridge)
        if (e?.name === 'PiRpcSpawnError') {
          throw RequestError.internalError({ code: e?.code }, String(e?.message ?? e))
        }
        throw e
      }

      const fileCommands = loadSlashCommands(cwd)
      const session = this.sessions.getOrCreate(sessionId, {
        cwd,
        mcpServers: opts?.mcpServers ?? [],
        conn: this.conn,
        proc,
        fileCommands,
        additionalDirectories: opts?.additionalDirectories,
        protocolVersion: this.protocolVersion
      })

      this.lastSessionCwd = cwd
      this.store.upsert({ sessionId, cwd, sessionFile: stored.sessionFile })

      const title = readPiSessionTitle(stored.sessionFile)
      if (title) await session.restoreTitle(title)

      return session
    })()

    this.restoringSessions.set(sessionId, restorePromise)

    try {
      return await restorePromise
    } finally {
      this.restoringSessions.delete(sessionId)
    }
  }

  async initialize(params: InitializeRequest): Promise<InitializeResponse> {
    // We currently only support ACP protocol version 1.
    const supportedVersion = 1
    const requested = params.protocolVersion

    return {
      protocolVersion: requested === supportedVersion ? requested : supportedVersion,
      agentInfo: {
        name: packageInfo.name,
        title: 'pi ACP adapter',
        version: packageInfo.version
      },
      // Zed uses ClientCapabilities._meta["terminal-auth"] for its "Authenticate"
      // banner; `type: "terminal"` is only advertised to clients that can launch it.
      authMethods: getAuthMethods({
        supportsTerminalAuthMeta: (params as any)?.clientCapabilities?._meta?.['terminal-auth'] === true,
        clientSupportsTerminalAuth: (params as any)?.clientCapabilities?.auth?.terminal === true
      }),
      // Advertises the `_session/steering` extension: clients may inject a message into the
      // running turn instead of queueing a whole prompt behind it.
      _meta: { steering: { supported: true } },
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: { http: true, sse: false },
        promptCapabilities: {
          image: true,
          audio: false,
          // Resource blocks are converted to prompt text, so this is safe to
          // advertise; set PI_ACP_ENABLE_EMBEDDED_CONTEXT=false to opt out.
          embeddedContext: process.env.PI_ACP_ENABLE_EMBEDDED_CONTEXT !== 'false'
        },
        sessionCapabilities: {
          // **UNSTABLE** ACP capability used by Zed's codex-acp adapter.
          // Enables a native session picker in clients that support it.
          list: {},
          delete: {},
          additionalDirectories: {},
          // Whole-session fork (pi `clone`); cursor-based forks are rejected.
          fork: {},
          resume: {},
          close: {}
        }
      }
    }
  }

  async newSession(params: NewSessionRequest) {
    if (!isAbsolute(params.cwd)) {
      throw RequestError.invalidParams(`cwd must be an absolute path: ${params.cwd}`)
    }

    const additionalDirectories = normalizeAdditionalDirectories(params.additionalDirectories, params.cwd)

    this.lastSessionCwd = params.cwd

    const fileCommands = loadSlashCommands(params.cwd)
    const enableSkillCommands = getEnableSkillCommands(params.cwd)

    // ACP mcpServers reach pi through a generated extension (pi has no CLI flag
    // for MCP servers). The bridge lives exactly as long as the pi process.
    const mcpPlan = planPiMcpServers(params.mcpServers)
    const mcpBridge = createMcpBridge(mcpPlan.servers)
    const planBridge = createPlanBridge()

    let session: PiAcpSession
    try {
      session = await this.sessions.create({
        cwd: params.cwd,
        mcpServers: params.mcpServers,
        conn: this.conn,
        fileCommands,
        piCommand: process.env.PI_ACP_PI_COMMAND,
        additionalDirectories,
        mcpBridge,
        planBridge,
        protocolVersion: this.protocolVersion
      })
    } catch (err) {
      disposeMcpBridge(mcpBridge)
      disposePlanBridge(planBridge)
      throw err
    }

    // Fetch state + models once (parallel) to reduce startup latency.
    let state: any = null
    let availableModels: any = null
    let stateErr: unknown = null
    let availableModelsErr: unknown = null
    // null when pi can't list its commands: startup info then falls back to the filesystem scan
    // and the command list leaves out extension commands.
    const piCommandsPromise =
      typeof session.proc.getCommands === 'function'
        ? session.proc.getCommands(PI_COMMANDS_TIMEOUT_MS).catch(() => null)
        : Promise.resolve(null)

    await Promise.all([
      piCommandsPromise,
      session.proc
        .getState()
        .then(s => {
          state = s as any
        })
        .catch(err => {
          stateErr = err
          state = null
        }),
      session.proc
        .getAvailableModels()
        .then(m => {
          availableModels = m as any
        })
        .catch(err => {
          availableModelsErr = err
          availableModels = null
        })
    ])

    const availableModelsAuthErr = maybeAuthRequiredError(availableModelsErr)

    if (availableModelsAuthErr) {
      this.cleanupFailedNewSession(session.sessionId, state)
      throw availableModelsAuthErr
    }

    if (availableModelsErr) {
      this.cleanupFailedNewSession(session.sessionId, state)
      throw RequestError.internalError({}, String((availableModelsErr as Error)?.message ?? availableModelsErr))
    }

    // If pi has no models available after spawning, it's effectively unauthenticated.
    const rawModelsCount = Array.isArray(availableModels?.models) ? availableModels.models.length : 0

    if (rawModelsCount === 0) {
      this.cleanupFailedNewSession(session.sessionId, state)
      throw RequestError.authRequired(
        { authMethods: getAuthMethods() },
        'Configure an API key or log in with an OAuth provider.'
      )
    }

    if (stateErr && maybeAuthRequiredError(stateErr)) {
      this.cleanupFailedNewSession(session.sessionId, state)
      throw RequestError.authRequired(
        { authMethods: getAuthMethods() },
        'Configure an API key or log in with an OAuth provider.'
      )
    }

    let configuration: Awaited<ReturnType<typeof getSessionConfiguration>>
    try {
      if (stateErr) throw stateErr
      configuration = await getSessionConfiguration(session.proc, { state, availableModels })
    } catch (err) {
      this.cleanupFailedNewSession(session.sessionId, state)
      throw maybeAuthRequiredError(err) ?? RequestError.internalError({}, String((err as Error)?.message ?? err))
    }
    const { configOptions, modes } = configuration

    const startupInfoMode = getStartupInfoMode(params.cwd)

    // Each probe blocks session/new, so skip `pi --version` when nothing will show it, and
    // honour pi's own switches for its version check (`PI_SKIP_VERSION_CHECK`, `PI_OFFLINE`).
    const checkForUpdates = isUpdateCheckEnabled()
    const piVersion = startupInfoMode === 'off' || !checkForUpdates ? null : getInstalledPiVersion()
    const updateNotice = checkForUpdates && piVersion ? buildUpdateNotice(piVersion) : null

    const piCommands = await piCommandsPromise

    // ACP clients do not expect unsolicited agent messages, so the "startup info"
    // block is opt-in (`PI_ACP_STARTUP_INFO`). `quietStartup: true` in pi settings
    // forces it off, and ACP v2 treats content outside a prompt turn as a violation,
    // so the banner is a v1-only affordance either way.
    const preludeText =
      this.protocolVersion === 2 || startupInfoMode === 'off'
        ? ''
        : startupInfoMode === 'notice'
          ? updateNotice
            ? updateNotice + '\n'
            : ''
          : buildStartupInfo({
              cwd: params.cwd,
              fileCommands,
              piCommands,
              piVersion,
              updateNotice,
              additionalDirectories
            })

    if (preludeText) session.setStartupInfo(preludeText)

    // Policy: within a single ACP connection (one client window), keep only one live pi subprocess.
    // This avoids leaking subprocesses when clients start new sessions but don't explicitly close old ones.
    // It does NOT affect other client windows because they run in separate agent processes.
    //
    // (Tests sometimes stub out `this.sessions`, so guard the call.)
    if (this.protocolVersion === 1) (this.sessions as any).closeAllExcept?.(session.sessionId)

    const response = {
      sessionId: session.sessionId,
      configOptions,
      modes,
      _meta: {
        piAcp: {
          startupInfo: preludeText || null,
          ...(mcpPlan.servers.length || mcpPlan.skipped.length
            ? {
                mcp: {
                  registered: mcpPlan.servers.map(server => server.name),
                  skipped: mcpPlan.skipped
                }
              }
            : {})
        }
      }
    }

    // Try to send it immediately after session/new returns; if the client ignores it,
    // it will still be emitted as the first chunk of the first prompt.
    if (preludeText) setTimeout(() => session.sendStartupInfoIfPending(), 0)

    // Advertise slash commands (ACP: available_commands_update). Some clients
    // (e.g. Zed) ignore notifications for an unknown sessionId, so this runs
    // after the session/new response has been delivered.
    this.publishAvailableCommands(session, params.cwd, enableSkillCommands, piCommands ?? undefined)

    return response
  }

  async authenticate(_params: AuthenticateRequest) {
    // Terminal Auth is handled out-of-band by re-launching the binary with `--terminal-login`.
    // If the client calls `authenticate` anyway, we can no-op successfully.
    return
  }

  /** True when a prompt is handled by the adapter itself (no pi turn, no model call). */
  isBuiltinCommand(message: string): boolean {
    const trimmed = message.trimStart()
    if (!trimmed.startsWith('/')) return false

    const text = trimmed.trim()
    const space = text.indexOf(' ')
    const cmd = space === -1 ? text.slice(1) : text.slice(1, space)
    return BUILTIN_COMMAND_NAMES.has(cmd)
  }

  async extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (method === '_session/steering') {
      return this.steering(params)
    }
    throw RequestError.methodNotFound(method)
  }

  /**
   * `_session/steering`: inject a message into the running turn. When nothing is running the
   * host can either ask for a normal prompt (`promptRequired`) or let it start a new turn.
   */
  private async steering(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = params.sessionId
    if (typeof sessionId !== 'string' || !Array.isArray(params.prompt)) {
      throw RequestError.invalidParams('sessionId and prompt are required')
    }

    const prompt = params.prompt as ContentBlock[]
    const session = await this.restoreSession(sessionId)

    if (session.isRunning) {
      const { message, images } = promptToPiMessage(prompt)
      try {
        await session.steer(commandText(message), images)
        return { outcome: 'injected' }
      } catch {
        return { outcome: 'failed' }
      }
    }

    const meta = params._meta as { steering?: { idleBehavior?: unknown } } | undefined
    if (meta?.steering?.idleBehavior === 'promptRequired') {
      return { outcome: 'promptRequired', reason: 'noRunningTurn' }
    }
    if (session.isClosed) return { outcome: 'failed' }

    // Idle: run it as an ordinary prompt. No prompt response is owed, so errors are shown as text.
    void this.runPrompt({ sessionId, prompt }).catch(error =>
      this.conn
        .sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Error: ${toPromptError(error).message}` }
          }
        })
        .catch(() => {})
    )
    return { outcome: 'startedNewTurn', detached: true }
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    try {
      return await this.runPrompt(params)
    } catch (error) {
      throw toPromptError(error)
    }
  }

  private async runPrompt(params: PromptRequest): Promise<PromptResponse> {
    const session = await this.restoreSession(params.sessionId)

    const piMessage = promptToPiMessage(params.prompt)
    const images = piMessage.images
    // A slash command typed after spaces is still a command for pi's terminal, but not for its
    // RPC prompt, which passes the text through to the model verbatim.
    let message = commandText(piMessage.message)

    // Skills use a `$` sigil (Codex convention) to stand apart from slash
    // commands. Translate back to pi's own `/skill:<name>` syntax, but only for
    // skills pi actually exposes — a literal `$VAR` prompt must pass through.
    if (images.length === 0) {
      const skill = parseSkillCommand(message)
      if (skill) {
        try {
          const piCommands = await session.proc.getCommands(PI_COMMANDS_TIMEOUT_MS)
          const { raw } = toAvailableCommandsFromPiGetCommands(piCommands, {
            enableSkillCommands: true,
            includeExtensionCommands: true
          })
          const target = `${SKILL_COMMAND_PREFIX}${skill.skill}`
          if (raw.some(command => command.name === target)) {
            message = skill.rest ? `/${target} ${skill.rest}` : `/${target}`
          }
        } catch {
          // Discovery is best-effort; fall through with the original text.
        }
      }
    }

    // Built-in ACP slash command handling (headless-friendly subset).
    // Note: file-based slash commands are expanded inside session.prompt().
    if (images.length === 0 && message.trimStart().startsWith('/')) {
      const trimmed = message.trim()
      const space = trimmed.indexOf(' ')
      const cmd = space === -1 ? trimmed.slice(1) : trimmed.slice(1, space)
      const argsString = space === -1 ? '' : trimmed.slice(space + 1)
      const args = parseCommandArgs(argsString)

      if (cmd === 'compact') {
        const customInstructions = args.join(' ').trim() || undefined
        const res = await session.proc.compact(customInstructions)

        const r: any = res && typeof res === 'object' ? (res as any) : null
        const tokensBefore = typeof r?.tokensBefore === 'number' ? r.tokensBefore : null
        const summary = typeof r?.summary === 'string' ? r.summary : null

        const headerLines = [
          `Compaction completed.${customInstructions ? ' (custom instructions applied)' : ''}`,
          tokensBefore !== null ? `Tokens before: ${tokensBefore}` : null
        ].filter(Boolean)

        const text = headerLines.join('\n') + (summary ? `\n\n${summary}` : '')

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text }
          }
        })
        await session.publishContextUsage()

        return { stopReason: 'end_turn' }
      }

      if (cmd === 'session') {
        const stats = await session.proc.getSessionStats()

        const lines: string[] = []
        if (stats?.sessionId) lines.push(`Session: ${stats.sessionId}`)
        if (stats?.sessionFile) lines.push(`Session file: ${stats.sessionFile}`)
        if (typeof stats?.totalMessages === 'number') lines.push(`Messages: ${stats.totalMessages}`)

        if (typeof stats?.cost === 'number') lines.push(`Cost: ${stats.cost}`)

        const t = stats?.tokens
        if (t && typeof t === 'object') {
          const parts: string[] = []
          if (typeof t.input === 'number') parts.push(`in ${t.input}`)
          if (typeof t.output === 'number') parts.push(`out ${t.output}`)
          if (typeof t.cacheRead === 'number') parts.push(`cache read ${t.cacheRead}`)
          if (typeof t.cacheWrite === 'number') parts.push(`cache write ${t.cacheWrite}`)
          if (typeof t.total === 'number') parts.push(`total ${t.total}`)
          if (parts.length) lines.push(`Tokens: ${parts.join(', ')}`)
        }

        // Fallback if stats shape changes.
        const text = lines.length ? lines.join('\n') : `Session stats:\n${JSON.stringify(stats, null, 2)}`

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text }
          }
        })

        return { stopReason: 'end_turn' }
      }

      if (cmd === 'status') {
        const text = await buildAcpInfoText({
          version: packageInfo.version,
          protocolVersion: this.protocolVersion,
          session
        })

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text }
          }
        })

        return { stopReason: 'end_turn' }
      }

      if (cmd === 'name') {
        const name = args.join(' ').trim()
        if (!name) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Usage: /name <name>' }
            }
          })
          return { stopReason: 'end_turn' }
        }

        try {
          await session.setSessionName(name)
        } catch (e: any) {
          const msg = String(e?.message ?? e)
          const hint = /set_session_name/i.test(msg)
            ? ' This requires a newer pi version that supports `set_session_name` in RPC mode.'
            : ''

          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `Failed to set session name: ${msg}${hint}` }
            }
          })
          return { stopReason: 'end_turn' }
        }

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Session name set: ${name}` }
          }
        })

        return { stopReason: 'end_turn' }
      }

      if (cmd === 'steering') {
        const modeRaw = String(args[0] ?? '').toLowerCase()
        const state = (await session.proc.getState()) as any
        const current = String(state?.steeringMode ?? '')

        // If no arg, just report current.
        if (!modeRaw) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: `Steering mode: ${current || 'unknown'}`
              }
            }
          })
          return { stopReason: 'end_turn' }
        }

        if (modeRaw !== 'all' && modeRaw !== 'one-at-a-time') {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'Usage: /steering all | /steering one-at-a-time'
              }
            }
          })
          return { stopReason: 'end_turn' }
        }

        await session.proc.setSteeringMode(modeRaw as 'all' | 'one-at-a-time')

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Steering mode set to: ${modeRaw}` }
          }
        })

        return { stopReason: 'end_turn' }
      }

      if (cmd === 'follow-up') {
        const modeRaw = String(args[0] ?? '').toLowerCase()
        const state = (await session.proc.getState()) as any
        const current = String(state?.followUpMode ?? '')

        // If no arg, just report current.
        if (!modeRaw) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: `Follow-up mode: ${current || 'unknown'}`
              }
            }
          })
          return { stopReason: 'end_turn' }
        }

        if (modeRaw !== 'all' && modeRaw !== 'one-at-a-time') {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'Usage: /follow-up all | /follow-up one-at-a-time'
              }
            }
          })
          return { stopReason: 'end_turn' }
        }

        await session.proc.setFollowUpMode(modeRaw as 'all' | 'one-at-a-time')

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Follow-up mode set to: ${modeRaw}` }
          }
        })

        return { stopReason: 'end_turn' }
      }

      if (cmd === 'changelog') {
        // Read pi's installed CHANGELOG.md. Adapter-side, no model call.
        const findChangelog = (): string | null => {
          // 1) Locate the installed pi package by resolving the `pi` executable.
          // On Node installs, `pi` typically resolves to .../@earendil-works/pi-coding-agent/dist/cli.js
          try {
            const whichCmd = process.platform === 'win32' ? 'where' : 'which'
            const which = spawnSync(whichCmd, ['pi'], { encoding: 'utf-8' })
            const piPath = String(which.stdout ?? '')
              .split(/\r?\n/)[0]
              ?.trim()

            if (piPath) {
              const resolved = realpathSync(piPath)
              const pkgRoot = dirname(dirname(resolved))
              const p = join(pkgRoot, 'CHANGELOG.md')
              if (existsSync(p)) return p
            }
          } catch {
            // ignore
          }

          // 2) Fallback: ask npm where global modules live.
          try {
            const npmRoot = spawnSync('npm', ['root', '-g'], { encoding: 'utf-8' })
            const root = String(npmRoot.stdout ?? '').trim()
            if (root) {
              const p = join(root, '@earendil-works', 'pi-coding-agent', 'CHANGELOG.md')
              if (existsSync(p)) return p
            }
          } catch {
            // ignore
          }

          return null
        }

        const changelogPath = findChangelog()
        if (!changelogPath) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: "Changelog not found (couldn't locate pi installation)." }
            }
          })
          return { stopReason: 'end_turn' }
        }

        let text = ''
        try {
          text = readFileSync(changelogPath, 'utf-8')
        } catch (e: any) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `Failed to read changelog: ${String(e?.message ?? e)}` }
            }
          })
          return { stopReason: 'end_turn' }
        }

        // Keep it reasonably sized in chat.
        const maxChars = 20_000
        if (text.length > maxChars) text = text.slice(0, maxChars) + '\n\n...(truncated)...'

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text }
          }
        })

        return { stopReason: 'end_turn' }
      }

      if (cmd === 'export') {
        // For now we always export into the session cwd and do not accept a user-provided path.
        // IMPORTANT: pi's export_html reads the session JSONL file. If it doesn't exist yet
        // (no messages) or is empty, pi throws and RPC mode emits an uncorrelated parse error
        // (no id), which would otherwise hang our request. So we guard here.
        const state = (await session.proc.getState()) as any
        const sessionFile = typeof state?.sessionFile === 'string' ? state.sessionFile : null
        const messageCount = typeof state?.messageCount === 'number' ? state.messageCount : 0

        if (!sessionFile || messageCount === 0 || !existsSync(sessionFile)) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'Nothing to export yet (no session messages). Send a prompt first.'
              }
            }
          })
          return { stopReason: 'end_turn' }
        }

        try {
          const raw = readFileSync(sessionFile, 'utf-8')
          if (raw.trim().length === 0) {
            await this.conn.sessionUpdate({
              sessionId: session.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: {
                  type: 'text',
                  text: 'Nothing to export yet (empty session file). Send a prompt first.'
                }
              }
            })
            return { stopReason: 'end_turn' }
          }
        } catch {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: "Couldn't read session file for export. Try sending a prompt first."
              }
            }
          })
          return { stopReason: 'end_turn' }
        }

        const safeSessionId = session.sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')
        const outputPath = join(session.cwd, `pi-session-${safeSessionId}.html`)

        let resultPath = ''
        try {
          const result = await session.proc.exportHtml(outputPath)
          resultPath = result.path
        } catch (e: any) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: `Export failed: ${String(e?.message ?? e)}`
              }
            }
          })
          return { stopReason: 'end_turn' }
        }

        if (!resultPath) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'Export failed: no output path returned by pi.'
              }
            }
          })
          return { stopReason: 'end_turn' }
        }

        const uri = `file://${resultPath}`

        // Emit a short prefix + a resource link. Many clients concatenate chunks into a single
        // assistant message, so this avoids the "link + duplicate plain text" look.
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Session exported: '
            }
          }
        })

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'resource_link',
              name: `pi-session-${safeSessionId}.html`,
              uri,
              mimeType: 'text/html',
              title: 'Session exported'
            }
          }
        })

        return { stopReason: 'end_turn' }
      }

      if (cmd === 'autocompact') {
        const mode = (args[0] ?? 'toggle').toLowerCase()
        let enabled: boolean | null = null
        if (mode === 'on' || mode === 'true' || mode === 'enable' || mode === 'enabled') enabled = true
        else if (mode === 'off' || mode === 'false' || mode === 'disable' || mode === 'disabled') enabled = false

        if (enabled === null) {
          // toggle: read current state and invert.
          const state = (await session.proc.getState()) as any
          const current = Boolean(state?.autoCompactionEnabled)
          enabled = !current
        }

        await session.proc.setAutoCompaction(enabled)

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: `Auto-compaction ${enabled ? 'enabled' : 'disabled'}.`
            }
          }
        })

        return { stopReason: 'end_turn' }
      }
    }

    // Extension commands are Pi command handlers, not model prompts. The RPC resolves
    // after the handler, including child agents and extension UI requests, finishes.
    // They cannot use the normal agent_settled lifecycle because command-only handlers
    // do not start a parent agent loop.
    if (images.length === 0 && message.trimStart().startsWith('/')) {
      const trimmed = message.trim()
      const space = trimmed.indexOf(' ')
      const commandName = space === -1 ? trimmed.slice(1) : trimmed.slice(1, space)
      try {
        const piCommands = await session.proc.getCommands(PI_COMMANDS_TIMEOUT_MS)
        const { raw } = toAvailableCommandsFromPiGetCommands(piCommands, {
          enableSkillCommands: true,
          includeExtensionCommands: true
        })
        const isExtensionCommand = raw.some(command => command.source === 'extension' && command.name === commandName)
        if (isExtensionCommand) {
          const result = await session.runExtensionCommand(message)
          return { stopReason: result === 'cancelled' ? 'cancelled' : 'end_turn' }
        }
      } catch {
        // Discovery is best-effort. Fall through for older Pi RPC implementations.
      }
    }

    const result = await session.prompt(message, images, promptToSessionTitle(params.prompt) ?? undefined)
    return { stopReason: result as StopReason }
  }

  async cancel(params: CancelNotification): Promise<void> {
    const session = this.sessions.maybeGet(params.sessionId)
    if (!session || session.isClosed) return
    await session.cancel()
  }

  async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
    if (typeof params.cwd === 'string' && !isAbsolute(params.cwd)) {
      throw RequestError.invalidParams(`cwd must be an absolute path: ${params.cwd}`)
    }

    // ACP: filter by cwd if provided.
    // Zed currently sends `{}` (no cwd), so we default to the last session cwd to
    // emulate pi's `/resume` picker (project-scoped).
    const all = listPiSessions()

    const effectiveCwd = (params as any).cwd ?? this.lastSessionCwd
    const filtered = effectiveCwd ? all.filter(s => s.cwd === effectiveCwd) : all

    // Cursor-based pagination: the cursor is the numeric offset of the next page.
    // A cursor we never issued must be rejected rather than silently restarting.
    let start = 0
    if (params.cursor !== undefined && params.cursor !== null) {
      if (!/^[0-9]+$/u.test(params.cursor)) {
        throw RequestError.invalidParams(`Unknown cursor: ${params.cursor}`)
      }
      start = Number.parseInt(params.cursor, 10)
    }

    const PAGE_SIZE = 50
    const page = filtered.slice(start, start + PAGE_SIZE)

    const sessions: SessionInfo[] = page.map(s => ({
      sessionId: s.sessionId,
      cwd: s.cwd,
      title: s.title,
      updatedAt: s.updatedAt
    }))

    const nextCursor = start + PAGE_SIZE < filtered.length ? String(start + PAGE_SIZE) : null

    return { sessions, nextCursor, _meta: {} }
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    if (!isAbsolute(params.cwd)) {
      throw RequestError.invalidParams(`cwd must be an absolute path: ${params.cwd}`)
    }

    // If the client is re-loading a session that is already active, tear down the existing
    // pi subprocess so we can start fresh and re-advertise commands reliably.
    // (Some clients may call session/load when restoring from history.)
    this.sessions.close(params.sessionId)

    this.lastSessionCwd = params.cwd

    const stored = this.findStoredSession(params.sessionId)
    if (!stored) {
      throw RequestError.sessionNotFound(params.sessionId)
    }

    const enableSkillCommands = getEnableSkillCommands(params.cwd)
    const additionalDirectories = normalizeAdditionalDirectories(params.additionalDirectories, params.cwd)
    this.closedSessions.delete(params.sessionId)
    const session = await this.restoreSession(params.sessionId, {
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      additionalDirectories
    })
    const proc = session.proc
    let configuration: Awaited<ReturnType<typeof getSessionConfiguration>>
    try {
      configuration = await getSessionConfiguration(proc)
    } catch (err) {
      this.sessions.close(session.sessionId)
      throw err
    }
    const { configOptions, modes } = configuration

    // Policy: within a single ACP connection (one Zed window), keep only one live pi subprocess.
    // (Tests sometimes stub out `this.sessions`, so guard the call.)
    if (this.protocolVersion === 1) (this.sessions as any).closeAllExcept?.(session.sessionId)

    // (Optional) ensure mapping stays fresh.
    this.store.upsert({
      sessionId: params.sessionId,
      cwd: params.cwd,
      sessionFile: stored.sessionFile
    })

    // Replay full conversation history.
    const data = (await proc.getMessages()) as any
    const messages = Array.isArray(data?.messages) ? data.messages : []
    // A toolResult message carries only the output; the call's arguments live on the assistant
    // message's toolCall block with the same id. Keep them so replayed tool calls show what ran.
    const toolInputs = new Map<string, unknown>()

    for (const m of messages) {
      const role = String(m?.role ?? '')

      if (role === 'user') {
        const text = normalizePiMessageText(m?.content)
        if (text) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text }
            }
          })
        }
      }

      if (role === 'assistant') {
        for (const block of Array.isArray(m?.content) ? m.content : []) {
          if (block?.type === 'toolCall' && typeof block.id === 'string') {
            toolInputs.set(block.id, block.arguments)
          }
        }
        const text = normalizePiAssistantText(m?.content)
        if (text) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text }
            }
          })
        }
      }

      if (role === 'toolResult') {
        const toolName = String((m as any)?.toolName ?? 'tool')
        const toolCallId = String((m as any)?.toolCallId ?? crypto.randomUUID())
        const toolInput = toolInputs.get(toolCallId)
        const isError = Boolean((m as any)?.isError)
        const isBash = isBashTool(toolName)

        if (isBash) {
          const text = bashResultText(m)
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId,
              title: bashCommand(toolInput) ?? bashCommand(m) ?? toolName,
              kind: 'execute',
              status: isError ? 'failed' : 'completed',
              rawInput: toolInput ?? null,
              content: bashTerminalContent(toolCallId),
              _meta: bashTerminalInfoMeta(toolCallId, params.cwd)
            }
          })

          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: isError ? 'failed' : 'completed',
              _meta: {
                ...(text ? bashTerminalOutputMeta(toolCallId, text) : {}),
                ...bashTerminalExitMeta(toolCallId, bashExitCode(m, isError))
              }
            }
          })
          continue
        }

        // Create a synthetic ACP tool call to render historic tool usage.
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId,
            title: toolName,
            kind: toToolKind(toolName),
            status: isError ? 'failed' : 'completed',
            locations: toToolCallLocations(toolName, toolInput, params.cwd),
            rawInput: toolInput ?? null,
            rawOutput: m
          }
        })

        const text = toolResultToText(m)
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId,
            status: isError ? 'failed' : 'completed',
            content: text ? [{ type: 'content', content: { type: 'text', text } }] : null,
            rawOutput: m
          }
        })
      }
    }

    const response = {
      configOptions,
      modes,
      _meta: {
        piAcp: {
          startupInfo: null
        }
      }
    }

    this.publishAvailableCommands(session, params.cwd, enableSkillCommands)

    return response
  }

  async deleteSession(params: DeleteSessionRequest): Promise<DeleteSessionResponse> {
    await this.restoringSessions.get(params.sessionId)?.catch(() => {})

    // Stopping the running turn first lets the ACP prompt settle as `cancelled` instead of
    // failing when its pi process disappears underneath it.
    const live = this.sessions.maybeGet(params.sessionId)
    if (live) await live.cancelForClose().catch(() => {})
    this.sessions.close(params.sessionId)

    const stored = this.store.get(params.sessionId)
    const piSession = findPiSession(params.sessionId)

    // Per ACP session/delete semantics, deleting a session that does not
    // exist (or is already gone) should succeed idempotently.
    // https://agentclientprotocol.com/protocol/v2/session-delete#semantics
    if (!stored && !piSession) {
      return {}
    }

    const sessionFile = stored?.sessionFile ?? piSession?.sessionFile

    if (sessionFile) {
      try {
        if (existsSync(sessionFile)) unlinkSync(sessionFile)
      } catch {
        // best-effort cleanup
      }
    }

    this.store.delete(params.sessionId)

    return {}
  }

  async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
    if (!isAbsolute(params.cwd)) {
      throw RequestError.invalidParams(`cwd must be an absolute path: ${params.cwd}`)
    }

    this.sessions.close(params.sessionId)
    this.lastSessionCwd = params.cwd

    const stored = this.findStoredSession(params.sessionId)
    if (!stored) {
      throw RequestError.sessionNotFound(params.sessionId)
    }

    const additionalDirectories = normalizeAdditionalDirectories(params.additionalDirectories, params.cwd)
    this.closedSessions.delete(params.sessionId)
    const session = await this.restoreSession(params.sessionId, {
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      additionalDirectories
    })

    let configuration: Awaited<ReturnType<typeof getSessionConfiguration>>
    try {
      configuration = await getSessionConfiguration(session.proc)
    } catch (err) {
      this.sessions.close(session.sessionId)
      throw err
    }

    const { configOptions, modes } = configuration

    this.store.upsert({ sessionId: params.sessionId, cwd: params.cwd, sessionFile: stored.sessionFile })
    if (this.protocolVersion === 1) (this.sessions as any).closeAllExcept?.(session.sessionId)

    // Unlike session/load, resume does not replay history; only the session
    // surface (usage, commands) is published.
    this.publishAvailableCommands(session, params.cwd, getEnableSkillCommands(params.cwd))

    return { configOptions, modes }
  }

  async forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
    if (params.cursorId) {
      throw RequestError.invalidParams('Forking at a cursor is not supported by pi-acp')
    }

    const stored = this.findStoredSession(params.sessionId)
    if (!stored) {
      throw RequestError.sessionNotFound(params.sessionId)
    }

    const cwd = params.cwd || stored.cwd
    const additionalDirectories = normalizeAdditionalDirectories(params.additionalDirectories, cwd)

    // pi can duplicate the active branch into a new session (`clone`), but only
    // through a live process. Do it in a throwaway process so the source
    // session's subprocess is left untouched.
    const scratch = await PiRpcProcess.spawn({
      cwd,
      sessionPath: stored.sessionFile,
      piCommand: process.env.PI_ACP_PI_COMMAND
    })

    let state: any
    try {
      await scratch.clone()
      state = await scratch.getState()
    } finally {
      try {
        scratch.dispose()
      } catch {
        // best effort
      }
    }

    const sessionId = typeof state?.sessionId === 'string' ? state.sessionId : null
    const sessionFile = typeof state?.sessionFile === 'string' ? state.sessionFile : null

    if (!sessionId || !sessionFile) {
      throw RequestError.internalError({}, 'pi clone did not return a new session')
    }

    this.store.upsert({ sessionId, cwd, sessionFile })

    const session = await this.restoreSession(sessionId, {
      cwd,
      mcpServers: params.mcpServers,
      additionalDirectories
    })

    let configuration: Awaited<ReturnType<typeof getSessionConfiguration>>
    try {
      configuration = await getSessionConfiguration(session.proc)
    } catch (err) {
      this.sessions.close(session.sessionId)
      throw err
    }

    const { configOptions, modes } = configuration
    if (this.protocolVersion === 1) (this.sessions as any).closeAllExcept?.(session.sessionId)
    this.publishAvailableCommands(session, cwd, getEnableSkillCommands(cwd))

    return { sessionId, configOptions, modes }
  }

  async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
    // Closing an unknown or already-closed session is a no-op per ACP semantics.
    const live = this.sessions.maybeGet?.(params.sessionId)
    if (live) await live.cancelForClose()
    this.sessions.close(params.sessionId)
    this.closedSessions.add(params.sessionId)
    return {}
  }

  async logout(_params: LogoutRequest): Promise<LogoutResponse> {
    // pi keeps credentials in its own config (`~/.pi/agent/auth.json`) and has no
    // RPC logout. Deleting them here would silently break the pi CLI, so this is
    // intentionally a no-op; `auth.logout` is not advertised.
    return {}
  }

  private publishAvailableCommands(
    session: PiAcpSession,
    cwd: string,
    enableSkillCommands: boolean,
    preFetched?: unknown
  ): void {
    // Identity check, not just presence: after a close + resume the id exists again
    // but points at a different session, and stale updates must not leak to it.
    const isActive = () => this.sessions.maybeGet(session.sessionId) === session

    setTimeout(() => {
      void (async () => {
        if (!isActive()) return
        await session.publishContextUsage()
        if (!isActive()) return

        try {
          const pi = (preFetched ?? (await session.proc.getCommands(PI_COMMANDS_TIMEOUT_MS))) as any
          if (!isActive()) return
          const { commands } = toAvailableCommandsFromPiGetCommands(pi, {
            enableSkillCommands,
            includeExtensionCommands: true
          })

          // Sent from a timer after the response, so a client that already left must not crash pi-acp.
          await this.conn
            .sessionUpdate({
              sessionId: session.sessionId,
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: mergeCommands(commands, builtinAvailableCommands())
              }
            })
            .catch(() => {})
          return
        } catch {
          // fall back to file-based commands
        }

        if (!isActive()) return
        await this.conn
          .sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: mergeCommands(toAvailableCommands(loadSlashCommands(cwd)), builtinAvailableCommands())
            }
          })
          .catch(() => {})
      })()
    }, 0)
  }

  /** Kept for callers that switch models directly; ACP exposes this via `session/set_config_option`. */
  /** Id of the last assistant message emitted for a session (ACP v2). */
  lastMessageId(sessionId: string): string | null {
    return this.sessions.maybeGet(sessionId)?.lastMessageId ?? null
  }

  async unstable_setSessionModel(params: { sessionId: string; modelId: string }): Promise<void> {
    const session = await this.restoreSession(params.sessionId)
    await setSessionModel(session.proc, params.modelId)
    await emitConfigOptionsUpdate(this.conn, session.sessionId, session.proc)
    await session.publishContextUsage()
  }

  async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
    const session = await this.restoreSession(params.sessionId)

    const mode = params.modeId
    if (typeof mode !== 'string' || mode.length === 0) {
      throw RequestError.invalidParams('Expected nonempty string modeId')
    }

    // Only advertised levels are valid ACP mode ids. An empty list means pi
    // could not enumerate levels, so validation is skipped rather than guessed.
    const availableModes = await session.proc.getAvailableThinkingLevels()
    if (availableModes.length > 0 && !availableModes.includes(mode)) {
      throw RequestError.invalidParams(`Unknown modeId: ${mode}`)
    }

    await session.proc.setThinkingLevel(mode)

    await emitConfigOptionsUpdate(this.conn, session.sessionId, session.proc)

    return {}
  }

  async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
    const session = await this.restoreSession(params.sessionId)
    const configId = String(params.configId)
    let modelChanged = false

    if (typeof params.value !== 'string') {
      throw RequestError.invalidParams(`Expected string value for config option: ${configId}`)
    }

    if (configId === MODEL_CONFIG_ID) {
      await setSessionModel(session.proc, params.value)
      modelChanged = true
    } else if (configId === THOUGHT_LEVEL_CONFIG_ID) {
      if (params.value.length === 0) {
        throw RequestError.invalidParams('Expected nonempty thinking level')
      }

      await session.proc.setThinkingLevel(params.value)
    } else {
      throw RequestError.invalidParams(`Unknown config option: ${configId}`)
    }

    const configOptions = await emitConfigOptionsUpdate(this.conn, session.sessionId, session.proc)
    // A different model can mean a different context window; refresh it immediately.
    if (modelChanged) await session.publishContextUsage()
    return { configOptions }
  }
}

async function getThinkingState(
  proc: PiRpcProcess,
  pre?: { state?: any | null }
): Promise<{
  availableModes: Array<{
    id: string
    name: string
    description?: string | null
  }>
  currentModeId: string
}> {
  const state = pre?.state ?? (await proc.getState())
  const available = await proc.getAvailableThinkingLevels()
  const current: unknown =
    state && typeof state === 'object' && 'thinkingLevel' in state ? state.thinkingLevel : undefined
  if (typeof current !== 'string' || current.length === 0 || !available.includes(current)) {
    throw new Error('pi returned a thinking level absent from available levels')
  }

  return {
    currentModeId: current,
    availableModes: available.map(id => ({
      id,
      name: `Thinking: ${id}`,
      description: null
    }))
  }
}

async function getSessionConfiguration(
  proc: PiRpcProcess,
  pre?: { state?: any | null; availableModels?: any | null }
): Promise<{
  configOptions: SessionConfigOption[]
  models: {
    availableModels: AdvertisedModel[]
    currentModelId: string
  } | null
  modes: {
    availableModes: Array<{
      id: string
      name: string
      description?: string | null
    }>
    currentModeId: string
  }
}> {
  const state = pre?.state ?? (await proc.getState())
  const [models, modes] = await Promise.all([getModelState(proc, { ...pre, state }), getThinkingState(proc, { state })])

  return {
    configOptions: buildConfigOptions({ models, modes }),
    models,
    modes
  }
}

function buildConfigOptions(state: {
  models: {
    availableModels: AdvertisedModel[]
    currentModelId: string
  } | null
  modes: {
    availableModes: Array<{
      id: string
      name: string
      description?: string | null
    }>
    currentModeId: string
  }
}): SessionConfigOption[] {
  const configOptions: SessionConfigOption[] = [
    {
      type: 'select',
      id: THOUGHT_LEVEL_CONFIG_ID,
      category: 'thought_level',
      name: 'Thinking',
      description: 'Set the reasoning effort for this session',
      currentValue: state.modes.currentModeId,
      options: state.modes.availableModes.map(mode => ({
        value: mode.id,
        name: mode.name,
        description: mode.description ?? null
      }))
    }
  ]

  if (state.models?.availableModels.length) {
    configOptions.unshift({
      type: 'select',
      id: MODEL_CONFIG_ID,
      category: 'model',
      name: 'Model',
      description: 'Select the model for this session',
      currentValue: state.models.currentModelId,
      options: groupModelsByProvider(state.models.availableModels)
    })
  }

  return configOptions
}

/**
 * Group the model selector by provider, so clients render one section per
 * provider with the model's own display name underneath. Group order follows
 * pi's model order. A single provider stays flat: a lone header adds no
 * information and flat options work in every client.
 */
function groupModelsByProvider(models: AdvertisedModel[]): SessionConfigSelectOptions {
  const groups = new Map<string, SessionConfigSelectOption[]>()

  for (const model of models) {
    let options = groups.get(model.provider)
    if (!options) {
      options = []
      groups.set(model.provider, options)
    }
    if (options.some(option => option.value === model.modelId)) continue
    options.push({ value: model.modelId, name: model.name, description: model.description ?? null })
  }

  if (groups.size <= 1) return [...groups.values()].flat()
  return [...groups].map(([provider, options]) => ({ group: provider, name: provider, options }))
}

async function getModelState(
  proc: PiRpcProcess,
  pre?: { state?: any | null; availableModels?: any | null }
): Promise<{
  availableModels: AdvertisedModel[]
  currentModelId: string
} | null> {
  // Ask pi for available models.
  let availableModels: AdvertisedModel[] = []

  const data =
    pre?.availableModels ??
    (await (async () => {
      try {
        return (await proc.getAvailableModels()) as any
      } catch {
        return null
      }
    })())

  const models: PiModelRef[] = Array.isArray(data?.models) ? data.models : []
  availableModels = models
    .map(m => {
      const provider = String(m?.provider ?? '').trim()
      const id = String(m?.id ?? '').trim()
      if (!provider || !id) return null
      return advertisedModel(provider, id, m?.name)
    })
    .filter(Boolean) as AdvertisedModel[]

  // Ask pi what model is currently active.
  let currentModelId: string | null = null

  const state =
    pre?.state ??
    (await (async () => {
      try {
        return (await proc.getState()) as any
      } catch {
        return null
      }
    })())

  const model = state?.model
  if (model && typeof model === 'object') {
    const provider = String((model as any).provider ?? '').trim()
    const id = String((model as any).id ?? '').trim()
    if (provider && id) {
      currentModelId = `${provider}/${id}`
      // A catalog that lacks the model pi is actually running would offer no such option.
      if (!availableModels.some(m => m.modelId === currentModelId)) {
        availableModels.push(advertisedModel(provider, id, (model as any).name))
      }
    }
  }

  if (!availableModels.length && !currentModelId) return null

  // Fallback if current model is unknown: use first in list.
  if (!currentModelId) currentModelId = availableModels[0]?.modelId ?? 'default'

  return {
    availableModels,
    currentModelId: currentModelId ?? availableModels[0]?.modelId ?? 'default'
  }
}

async function emitConfigOptionsUpdate(
  conn: AcpClientConnection,
  sessionId: string,
  proc: PiRpcProcess
): Promise<SessionConfigOption[]> {
  const { configOptions, modes } = await getSessionConfiguration(proc)

  await conn.sessionUpdate({
    sessionId,
    update: { sessionUpdate: 'current_mode_update', currentModeId: modes.currentModeId }
  })
  await conn.sessionUpdate({
    sessionId,
    update: {
      sessionUpdate: 'config_option_update',
      configOptions
    }
  })

  return configOptions
}

interface PiModelRef {
  provider?: unknown
  id?: unknown
  name?: unknown
}

/**
 * Clients may reject a model whose display name is blank or equal to its option
 * value (JetBrains IDEs drop the whole selector in that case), so always derive
 * a distinct one.
 */
function advertisedModel(provider: string, id: string, rawName: unknown): AdvertisedModel {
  const modelId = `${provider}/${id}`
  const displayName = String(rawName ?? '').trim() || id
  return {
    modelId,
    provider,
    // Under its provider group a model shows its own name; only a name that would
    // duplicate the option value falls back to the pi model id.
    name: displayName === modelId ? id : displayName,
    description: null
  }
}

/** Accepts the "provider/id" values we advertise, or a bare model id. */
async function setSessionModel(proc: PiRpcProcess, requestedModelId: string): Promise<void> {
  const requested = requestedModelId.trim()

  // Provider and model ids may both contain slashes, so match whole advertised values
  // (trimmed as getModelState advertises them) instead of guessing where to split.
  const key = (v: unknown) => String(v ?? '').trim()
  const match = (models: Array<PiModelRef | null>): PiModelRef | undefined =>
    models.find(m => m && `${key(m.provider)}/${key(m.id)}` === requested) ??
    // A provider/model value must not resolve to another provider's model with the same id.
    (requested.includes('/') ? undefined : models.find(m => m && key(m.id) === requested)) ??
    undefined

  let catalogError: unknown
  let found: PiModelRef | undefined
  try {
    const data = (await proc.getAvailableModels()) as { models?: unknown } | null
    found = match(Array.isArray(data?.models) ? (data.models as Array<PiModelRef | null>) : [])
  } catch (err) {
    catalogError = err
  }

  if (found) {
    await proc.setModel(String(found.provider), String(found.id))
    return
  }

  if (catalogError && !requested.includes('/')) throw catalogError

  // Not advertised by pi. Split at the first slash so the rejection still comes
  // from pi rather than from a guess made here.
  const separator = requested.indexOf('/')
  if (separator < 1 || separator === requested.length - 1) {
    throw RequestError.invalidParams(`Unknown modelId: ${requestedModelId}`)
  }

  await proc.setModel(requested.slice(0, separator), requested.slice(separator + 1))
}

function isSemver(v: string): boolean {
  return /^\d+\.\d+\.\d+(?:[-+].+)?$/.test(v)
}

function compareSemver(a: string, b: string): number {
  // Very small comparator for x.y.z (ignores pre-release/build beyond making them "not greater" unless base differs)
  const pa = a
    .split(/[.-]/)
    .slice(0, 3)
    .map(n => Number(n))
  const pb = b
    .split(/[.-]/)
    .slice(0, 3)
    .map(n => Number(n))
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0
    const db = pb[i] ?? 0
    if (da > db) return 1
    if (da < db) return -1
  }
  return 0
}

const PI_VERSION_TIMEOUT_MS = 2000

/**
 * Whether to look up the latest pi on npm during session/new. Uses pi's own switches for its
 * version check, with pi's rules: any PI_SKIP_VERSION_CHECK, or PI_OFFLINE set to 1/true/yes.
 */
export function isUpdateCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.PI_SKIP_VERSION_CHECK) return false
  return !['1', 'true', 'yes'].includes(env.PI_OFFLINE?.toLowerCase() ?? '')
}

/** Version of the pi that sessions run (honoring PI_ACP_PI_COMMAND), or null if it can't be read. */
function getInstalledPiVersion(): string | null {
  const cmd = getPiCommand(process.env.PI_ACP_PI_COMMAND)
  // Windows cmd launchers need shell escaping, as in PiRpcProcess.spawn.
  const run = shouldUseShellForPiCommand(cmd) ? crossSpawn.sync : spawnSync
  try {
    const res = run(cmd, ['--version'], { encoding: 'utf-8', timeout: PI_VERSION_TIMEOUT_MS })
    if (res.status !== 0) return null
    const version = (String(res.stdout ?? '').trim() || String(res.stderr ?? '').trim()).replace(/^v/i, '')
    return version || null
  } catch {
    return null
  }
}

function buildUpdateNotice(installed: string): string | null {
  // Best-effort update check against npm registry.
  // Important: keep it fast to not slow down session/new.
  try {
    if (!isSemver(installed)) return null

    const latestRes = spawnSync('npm', ['view', '@earendil-works/pi-coding-agent', 'version'], {
      encoding: 'utf-8',
      timeout: 800
    })
    const latest = String(latestRes.stdout ?? '')
      .trim()
      .replace(/^v/i, '')

    if (!latest || !isSemver(latest)) return null
    if (compareSemver(latest, installed) <= 0) return null

    return `New version available: v${latest} (installed v${installed}). Run: \`npm i -g @earendil-works/pi-coding-agent\``
  } catch {
    return null
  }
}

/** Like pi: `.agents/skills` in cwd and each parent, up to the git root (or the filesystem root outside a repo). */
function projectAgentsSkillDirs(cwd: string): string[] {
  const ancestors: string[] = []
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    ancestors.push(dir)
    if (dirname(dir) === dir) break
  }
  const gitRoot = ancestors.findIndex(dir => existsSync(join(dir, '.git')))
  const searched = gitRoot === -1 ? ancestors : ancestors.slice(0, gitRoot + 1)
  return searched.map(dir => join(dir, '.agents', 'skills'))
}

function buildStartupInfo(opts: {
  cwd: string
  fileCommands: ReturnType<typeof loadSlashCommands>
  /** pi's own command list, when it answered; its skills and prompts are merged in. */
  piCommands?: unknown
  piVersion: string | null
  updateNotice: string | null
  additionalDirectories?: string[]
}): string {
  void opts.fileCommands
  const piCommandInfo = toAvailableCommandsFromPiGetCommands(opts.piCommands, {
    enableSkillCommands: true,
    includeExtensionCommands: true
  }).raw

  const md: string[] = []

  // pi version header (already probed once for session/new).
  if (opts.piVersion) {
    md.push(`pi v${opts.piVersion}`)
    md.push('---')
    md.push('')
  }

  const addSection = (title: string, items: string[]) => {
    const cleaned = items.map(s => s.trim()).filter(Boolean)
    if (!cleaned.length) return

    md.push(`## ${title}`)
    for (const item of cleaned) md.push(`- ${item}`)
    md.push('')
  }

  // Context
  const contextItems: string[] = []
  const contextPath = join(opts.cwd, 'AGENTS.md')
  if (existsSync(contextPath)) contextItems.push(contextPath)
  addSection('Context', contextItems)

  // Additional workspace roots (ACP additionalDirectories)
  addSection('Additional workspace roots', opts.additionalDirectories ?? [])

  // Skills
  const skillsItems: string[] = []

  const pushSkillFromRoot = (root: string) => {
    try {
      // Direct .md files in root
      for (const e of readdirSync(root)) {
        const p = join(root, e)
        try {
          const st = statSync(p)
          if (st.isFile() && e.toLowerCase().endsWith('.md')) {
            skillsItems.push(p)
          }
        } catch {
          // ignore
        }
      }

      // Recursive SKILL.md under subdirectories
      const stack: string[] = [root]
      while (stack.length) {
        const dir = stack.pop()!
        let entries: string[] = []
        try {
          entries = readdirSync(dir)
        } catch {
          continue
        }

        for (const name of entries) {
          // Skip obvious noise
          if (name === 'node_modules' || name === '.git') continue
          const p = join(dir, name)
          let st
          try {
            st = statSync(p)
          } catch {
            continue
          }
          if (st.isDirectory()) {
            stack.push(p)
          } else if (st.isFile() && name === 'SKILL.md') {
            skillsItems.push(p)
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // Global skills
  // Use getAgentDir() so this respects PI_CODING_AGENT_DIR overrides.
  const globalSkillsDir = join(getAgentDir(), 'skills')
  pushSkillFromRoot(globalSkillsDir)

  // Also support ~/.agents/skills (pi skill discovery)
  const legacyAgentsSkillsDir = join(homedir(), '.agents', 'skills')
  pushSkillFromRoot(legacyAgentsSkillsDir)

  // Project skills (.pi/skills)
  const projectSkillsDir = join(opts.cwd, '.pi', 'skills')
  pushSkillFromRoot(projectSkillsDir)

  // .agents/skills from cwd up to the git root, like pi.
  for (const dir of projectAgentsSkillDirs(opts.cwd)) {
    if (dir !== legacyAgentsSkillsDir) pushSkillFromRoot(dir)
  }

  // pi reports the skills it actually loaded (trust, settings and packages already applied),
  // so merge its list in on top of the filesystem scan instead of replacing it.
  for (const command of piCommandInfo) {
    if (command.source !== 'skill') continue
    skillsItems.push(piCommandPath(command) ?? String(command.name ?? ''))
  }

  addSection('Skills', skillsItems)

  // Prompts
  const promptsItems: string[] = []
  const promptsDir = join(getAgentDir(), 'prompts')
  try {
    const prompts = readdirSync(promptsDir).filter(f => f.endsWith('.md'))
    for (const f of prompts) promptsItems.push(`/${basename(f, '.md')}`)
  } catch {
    // ignore
  }
  for (const command of piCommandInfo) {
    if (command.source === 'prompt' && typeof command.name === 'string') promptsItems.push(`/${command.name}`)
  }
  addSection('Prompts', promptsItems)

  // Extensions
  const extItems: string[] = []
  const extDir = join(getAgentDir(), 'extensions')
  try {
    const exts = readdirSync(extDir).filter(f => f.endsWith('.ts') || f.endsWith('.js'))
    for (const f of exts) extItems.push(join(extDir, f))
  } catch {
    // ignore
  }

  // Also show npm packages from pi settings (global + project)
  const settingsPaths = [join(getAgentDir(), 'settings.json'), join(opts.cwd, '.pi', 'settings.json')]
  for (const settingsPath of settingsPaths) {
    try {
      const settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) as any
      const pkgs: string[] = Array.isArray(settings?.packages) ? settings.packages : []
      for (const pkg of pkgs) {
        const s = String(pkg)
        if (s.startsWith('npm:')) {
          extItems.push(`${s}\n  - index.ts`)
        } else {
          extItems.push(s)
        }
      }
    } catch {
      // ignore
    }
  }

  addSection('Extensions', extItems)

  if (opts.updateNotice) {
    md.push('---')
    md.push(opts.updateNotice)
    md.push('')
  }

  // Do NOT include themes (per request).
  return md.join('\n').trim() + '\n'
}
