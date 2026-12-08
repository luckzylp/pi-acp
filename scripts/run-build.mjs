import { spawn } from 'node:child_process'

// `.cmd` shims need a shell on Windows; POSIX runs npm directly.
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

/**
 * `npm run build`, so the smoke scripts exercise the same bundle a client launches.
 * Resolves only on a zero exit code and rejects on spawn errors too (a bare
 * `spawn('npm')` used to emit an unhandled ENOENT event on Windows).
 */
export function runBuild(cwd = process.cwd()) {
  return new Promise((resolve, reject) => {
    const proc = spawn(npm, ['run', 'build'], {
      stdio: 'inherit',
      cwd,
      shell: process.platform === 'win32'
    })
    proc.on('error', reject)
    proc.on('exit', code => (code === 0 ? resolve() : reject(new Error(`build failed: ${code}`))))
  })
}
