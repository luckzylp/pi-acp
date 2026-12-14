import type { AvailableCommand } from '@agentclientprotocol/sdk/unstable'

export type PiRpcCommandInfo = {
  name?: unknown
  description?: unknown
  source?: unknown
  location?: unknown
  path?: unknown
  sourceInfo?: { path?: unknown } | null
}

/** File that defines a command, when pi names a real one (`builtin:`/`<…>` name a source, not a file). */
export function piCommandPath(command: PiRpcCommandInfo): string | null {
  const raw = typeof command.path === 'string' ? command.path : command.sourceInfo?.path
  if (typeof raw !== 'string' || !raw.trim()) return null
  return /^(builtin:|<)/.test(raw) ? null : raw
}

/** pi namespaces skill commands as `skill:<name>`. */
export const SKILL_COMMAND_PREFIX = 'skill:'

export function isSkillCommandName(name: string): boolean {
  return name.startsWith(SKILL_COMMAND_PREFIX)
}

/**
 * Skills are advertised with a `$` sigil (Codex convention) so they read
 * differently from ordinary slash commands in the client's command list.
 */
export function toSkillCommandName(name: string): string {
  return isSkillCommandName(name) ? `$${name.slice(SKILL_COMMAND_PREFIX.length)}` : name
}

/**
 * Parse a `$skill args` prompt — or `/$skill args`, since ACP clients prepend
 * `/` to the advertised command name — into the skill name and the remaining text.
 */
export function parseSkillCommand(text: string): { skill: string; rest: string } | null {
  const match = /^\/?\$([^\s]+)(?:\s+([\s\S]*))?$/u.exec(text.trim())
  if (!match) return null

  const skill = match[1]
  if (!skill) return null

  return { skill, rest: (match[2] ?? '').trim() }
}

function describeFallback(c: PiRpcCommandInfo): string {
  const source = typeof c.source === 'string' ? c.source : ''
  const location = typeof c.location === 'string' ? c.location : ''

  const parts: string[] = []
  if (source) parts.push(source)
  if (location) parts.push(location)

  return parts.length ? `(${parts.join(':')})` : '(command)'
}

export function toAvailableCommandsFromPiGetCommands(
  data: unknown,
  opts?: { enableSkillCommands?: boolean; includeExtensionCommands?: boolean }
): {
  commands: AvailableCommand[]
  raw: PiRpcCommandInfo[]
} {
  const enableSkillCommands = opts?.enableSkillCommands ?? true
  const includeExtensionCommands = opts?.includeExtensionCommands ?? false

  const root: any = data
  const commandsRaw: PiRpcCommandInfo[] = Array.isArray(root?.commands)
    ? root.commands
    : Array.isArray(root?.data?.commands)
      ? root.data.commands
      : []

  const out: AvailableCommand[] = []

  for (const c of commandsRaw) {
    const name = typeof c?.name === 'string' ? c.name.trim() : ''
    if (!name) continue

    const source = typeof c?.source === 'string' ? c.source : ''
    if (!includeExtensionCommands && source === 'extension') continue

    if (!enableSkillCommands && isSkillCommandName(name)) continue

    const desc = typeof c?.description === 'string' ? c.description.trim() : ''

    out.push({
      name: toSkillCommandName(name),
      description: desc || describeFallback(c),
      // pi doesn't report which commands take arguments. Without an input, Zed sends the command
      // as soon as it is picked, leaving no chance to type any.
      input: { hint: 'optional arguments' }
    })
  }

  return { commands: out, raw: commandsRaw }
}
