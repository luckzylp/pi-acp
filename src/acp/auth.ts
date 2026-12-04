import type { AuthMethod } from '@agentclientprotocol/sdk/unstable'

export const PI_SETUP_METHOD_ID = 'pi_terminal_login'

/**
 * Zed (and some other clients) currently support "Terminal Auth" via an extension field
 * in AuthMethod._meta, rather than the ACP `type/args/env` shape.
 *
 * We include BOTH for maximum compatibility:
 *  - `_meta["terminal-auth"]`: used by Zed to render the "Authenticate" banner + button.
 *  - `type/args/env`: the ACP shape clients use to launch the login flow themselves.
 */
export function getAuthMethods(opts?: {
  supportsTerminalAuthMeta?: boolean
  clientSupportsTerminalAuth?: boolean
}): AuthMethod[] {
  const supportsTerminalAuthMeta = opts?.supportsTerminalAuthMeta ?? true
  // ACP: only advertise `type: "terminal"` when the client says it can launch it.
  const clientSupportsTerminalAuth = opts?.clientSupportsTerminalAuth ?? false

  const method: any = {
    id: PI_SETUP_METHOD_ID,
    name: 'Launch pi in the terminal',
    description: 'Start pi in an interactive terminal to configure API keys or login'
  }

  if (clientSupportsTerminalAuth) {
    // ACP terminal auth fields
    method.type = 'terminal'
    method.args = ['--terminal-login']
    method.env = {}
  }

  if (supportsTerminalAuthMeta) {
    // Best-effort launch spec for Zed's terminal-auth banner.
    // Zed expects a full command+args (see mistral-vibe implementation).
    const launch = terminalAuthLaunchSpec()

    method._meta = {
      ...(method._meta ?? {}),
      'terminal-auth': {
        ...launch,
        label: 'Launch pi'
      }
    }
  }

  return [method as AuthMethod]
}

export function terminalAuthLaunchSpec(argv: readonly string[] = process.argv): {
  command: string
  args: string[]
} {
  const argv0 = argv[0] || 'node'
  const argv1 = argv[1]

  // `node /path/to/dist/index.js` (or the npm bin shim): keep interpreter + script.
  // A compiled single-file binary has no script argument, so it falls through.
  const script = argv1 && /\.(js|mjs|cjs)$/iu.test(argv1) ? argv1 : null
  if (script) return { command: argv0, args: [script, '--terminal-login'] }

  // Compiled binary: process.execPath is the executable itself, which is also the
  // reliable path to use when the binary is not on the client's PATH.
  return { command: process.execPath || argv0, args: ['--terminal-login'] }
}
