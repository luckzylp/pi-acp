import { ndJsonStream } from '@agentclientprotocol/sdk/unstable'
import { agentProtocolRouter } from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { createV1AgentApp } from './acp/v1-app.js'
import { createV2AgentApp } from './acp/v2/app.js'
import { getPiCommand, shouldUseShellForPiCommand } from './pi-rpc/command.js'
import { packageInfo } from './package-info.js'

// CLI conveniences. Everything else is ACP over stdio, so unknown flags are ignored.
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  process.stdout.write(`${packageInfo.version}\n`)
  process.exit(0)
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  process.stdout.write(
    [
      'pi-acp — ACP adapter for the pi coding agent',
      '',
      'Usage:',
      '  pi-acp                  speak ACP over stdio (launched by an ACP client)',
      '  pi-acp --terminal-login launch pi in this terminal for login/setup',
      '  pi-acp --version        print the adapter version',
      '  pi-acp --help           print this help',
      ''
    ].join('\n')
  )
  process.exit(0)
}

// Terminal Auth entrypoint. The ACP client launches the agent with `--terminal-login`.
if (process.argv.includes('--terminal-login')) {
  const { spawnSync } = await import('node:child_process')
  const cmd = getPiCommand(process.env.PI_ACP_PI_COMMAND)
  const res = spawnSync(cmd, [], {
    stdio: 'inherit',
    env: process.env,
    shell: shouldUseShellForPiCommand(cmd)
  })

  if ((res as any).error && (res as any).error.code === 'ENOENT') {
    process.stderr.write(
      `pi-acp: could not start pi (command not found: ${cmd}). Install it via \`npm install -g @earendil-works/pi-coding-agent\` or ensure \`pi\` is on your PATH.\n`
    )
    process.exit(1)
  }

  process.exit(typeof res.status === 'number' ? res.status : 1)
}

const writable = new WritableStream<Uint8Array>({
  write(chunk) {
    return new Promise<void>(resolve => {
      if ((process.stdout as any).destroyed || !process.stdout.writable) return resolve()

      try {
        process.stdout.write(chunk, err => {
          void err
          resolve()
        })
      } catch {
        // Common: ERR_STREAM_DESTROYED ("Cannot call write after a stream was destroyed").
        resolve()
      }
    })
  }
})

const readable = new ReadableStream<Uint8Array>({
  start(controller) {
    process.stdin.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)))
    process.stdin.on('end', () => controller.close())
    process.stdin.on('error', err => controller.error(err))
  }
})

const stream = ndJsonStream(writable, readable)

const v1 = createV1AgentApp()
const v2 = createV2AgentApp()

// Serve both protocol versions on one stdio connection: the router reads the
// first `initialize` and dispatches to the matching implementation.
const router = agentProtocolRouter().withV1(v1.app).withV2(v2.app)
router.connect(stream)

function shutdown() {
  try {
    v1.getAgent()?.dispose()
    v2.getAgent()?.dispose()
  } catch {
    // ignore
  }
  try {
    process.exit(0)
  } catch {
    // ignore
  }
}

process.stdin.on('end', shutdown)
process.stdin.on('close', shutdown)

process.stdin.resume()
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

// Avoid crashing if the client closes stdout early.
process.stdout.on('error', () => {
  try {
    process.exit(0)
  } catch {
    // ignore
  }
})
