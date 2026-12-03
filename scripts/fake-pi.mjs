#!/usr/bin/env node
// Deterministic stand-in for `pi --mode rpc`, used by the ACP conformance suite
// in CI so the adapter can be tested without model credentials or network.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import * as readline from 'node:readline'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'

const args = process.argv.slice(2)

if (args.includes('--print')) {
  process.stdout.write('Fake session title\n')
  process.exit(0)
}

const agentDir = process.env.PI_CODING_AGENT_DIR
  ? resolve(process.env.PI_CODING_AGENT_DIR)
  : join(homedir(), '.pi', 'agent')

const SESSIONS_DIR = join(agentDir, 'sessions')
const MODEL = { provider: 'fake', id: 'fake-model', name: 'Fake Model' }

let thinkingLevel = 'medium'
let sessionName = null
let streaming = false
let promptCount = 0
let pendingTimers = []

const sessionArgIndex = args.indexOf('--session')
const providedSessionFile = sessionArgIndex >= 0 ? args[sessionArgIndex + 1] : undefined

function encodeCwd(cwd) {
  return `--${cwd.replace(/[^A-Za-z0-9]/gu, '-')}--`
}

const cwd = process.cwd()
let sessionFile =
  providedSessionFile ??
  join(SESSIONS_DIR, encodeCwd(cwd), `${new Date().toISOString().replace(/[:.]/gu, '-')}_${randomUUID()}.jsonl`)

let sessionId = (() => {
  const base = basename(sessionFile).replace(/\.jsonl$/u, '')
  const match = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu.exec(base)
  return match ? match[1] : base
})()

function ensureSessionFile() {
  if (existsSync(sessionFile)) return
  mkdirSync(dirname(sessionFile), { recursive: true })
  writeFileSync(
    sessionFile,
    JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd }) + '\n'
  )
}

ensureSessionFile()

// Stand in for pi's MCP extension: connect every server the ACP client sent and
// perform the MCP initialize handshake, which is what the TCK observes.
const mcpConfigPath = process.env.PI_ACP_MCP_CONFIG
if (mcpConfigPath && existsSync(mcpConfigPath)) {
  try {
    for (const entry of JSON.parse(readFileSync(mcpConfigPath, 'utf-8'))) {
      const config = entry?.config
      if (!config?.command) continue
      const child = spawn(config.command, config.args ?? [], {
        cwd,
        env: { ...process.env, ...(config.env ?? {}) },
        stdio: ['pipe', 'ignore', 'ignore'],
        shell: process.platform === 'win32'
      })
      child.on('error', () => {})
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-pi', version: '0.0.0' } }
        }) + '\n'
      )
      process.on('exit', () => {
        try {
          child.kill()
        } catch {
          // ignore
        }
      })
    }
  } catch {
    // ignore malformed bridge config
  }
}

function appendEntry(entry) {
  appendFileSync(
    sessionFile,
    JSON.stringify({ id: randomUUID().slice(0, 8), parentId: null, timestamp: new Date().toISOString(), ...entry }) +
      '\n'
  )
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function respond(command, id, data) {
  send({ type: 'response', command, ...(id ? { id } : {}), success: true, data })
}

function emit(event) {
  send(event)
}

const rl = readline.createInterface({ input: process.stdin })

rl.on('line', line => {
  if (!line.trim()) return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }

  const { type, id } = message

  switch (type) {
    case 'prompt': {
      const text = String(message.message ?? '')
      appendEntry({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } })
      promptCount += 1
      respond('prompt', id, {})
      streaming = true

      const reply = `Fake reply ${promptCount}: ${text.slice(0, 40)}`
      pendingTimers = [
        setTimeout(() => emit({ type: 'agent_start' }), 0),
        setTimeout(() => {
          emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: reply } })
        }, 5),
        setTimeout(() => {
          appendEntry({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } })
          emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } })
          emit({ type: 'turn_end' })
          emit({ type: 'agent_end' })
          emit({ type: 'agent_settled' })
          streaming = false
          pendingTimers = []
        }, 10)
      ]
      break
    }

    case 'abort': {
      for (const timer of pendingTimers) clearTimeout(timer)
      pendingTimers = []
      respond('abort', id, {})
      emit({ type: 'agent_end' })
      emit({ type: 'agent_settled' })
      streaming = false
      break
    }

    case 'clone': {
      const newId = randomUUID()
      const newFile = join(dirname(sessionFile), `${new Date().toISOString().replace(/[:.]/gu, '-')}_${newId}.jsonl`)
      mkdirSync(dirname(newFile), { recursive: true })
      const lines = readFileSync(sessionFile, 'utf-8').split(/\r?\n/u)
      const header = JSON.parse(lines[0] ?? '{}')
      lines[0] = JSON.stringify({ ...header, id: newId, cwd, timestamp: new Date().toISOString() })
      writeFileSync(newFile, lines.join('\n'))
      sessionFile = newFile
      sessionId = newId
      respond('clone', id, { cancelled: false })
      break
    }

    case 'get_state': {
      respond('get_state', id, {
        model: MODEL,
        thinkingLevel,
        isStreaming: streaming,
        isCompacting: false,
        steeringMode: 'all',
        followUpMode: 'one-at-a-time',
        sessionFile,
        sessionId,
        ...(sessionName ? { sessionName } : {}),
        autoCompactionEnabled: true,
        messageCount: 0,
        pendingMessageCount: 0
      })
      break
    }

    case 'get_available_models': {
      respond('get_available_models', id, {
        models: [
          {
            provider: MODEL.provider,
            id: MODEL.id,
            name: MODEL.name,
            reasoning: true,
            input: ['text'],
            contextWindow: 200000,
            maxTokens: 8192
          }
        ]
      })
      break
    }

    case 'get_available_thinking_levels':
      respond('get_available_thinking_levels', id, { levels: ['low', 'medium', 'high'] })
      break

    case 'set_thinking_level':
      thinkingLevel = String(message.level ?? thinkingLevel)
      respond('set_thinking_level', id, {})
      break

    case 'set_model':
      respond('set_model', id, {})
      break

    case 'set_session_name':
      sessionName = String(message.name ?? '')
      appendEntry({ type: 'session_info', name: sessionName })
      respond('set_session_name', id, {})
      break

    case 'get_commands':
      respond('get_commands', id, { commands: [] })
      break

    case 'get_session_stats':
      respond('get_session_stats', id, {
        sessionId,
        sessionFile,
        totalMessages: 0,
        cost: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        contextUsage: { used: 0, size: 200000 }
      })
      break

    case 'get_messages': {
      const messages = []
      for (const line of readFileSync(sessionFile, 'utf-8').split(/\r?\n/u)) {
        if (!line.trim()) continue
        try {
          const entry = JSON.parse(line)
          if (entry?.type === 'message') messages.push(entry.message)
        } catch {
          // ignore malformed lines
        }
      }
      respond('get_messages', id, { messages })
      break
    }

    case 'compact':
      respond('compact', id, { tokensBefore: 0, summary: '' })
      break

    case 'export_html':
      respond('export_html', id, { path: join(tmpdir(), 'fake-pi-export.html') })
      break

    case 'set_auto_compaction':
    case 'set_steering_mode':
    case 'set_follow_up_mode':
    case 'switch_session':
      respond(type, id, {})
      break

    default:
      if (id) respond(String(type), id, {})
      break
  }
})
