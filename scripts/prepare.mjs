#!/usr/bin/env node
/**
 * `prepare` runs both in a checkout (`npm install`) and for git installs
 * (`npm install -g github:<owner>/<repo>`).
 *
 * npm does not install devDependencies for a global git install, so the bundler is
 * missing there. `dist/index.js` is committed for exactly that case: build when the
 * bundler is available, otherwise use the committed bundle as-is.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const bundlerBin = join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tsup.cmd' : 'tsup')
const bundled = join(root, 'dist', 'index.js')

if (!existsSync(bundlerBin)) {
  if (!existsSync(bundled)) {
    console.error(
      'pi-acp: cannot build: tsup is not installed and dist/index.js is missing.\n' +
        'Run `npm install` and `npm run build` in a checkout.'
    )
    process.exit(1)
  }

  console.log('pi-acp: tsup is not installed (git install), using the committed dist/index.js')
  process.exit(0)
}

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
// `.cmd` shims need a shell on Windows; POSIX runs npm directly.
const result = spawnSync(npm, ['run', 'build'], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32'
})

if (result.error) {
  console.error(`pi-acp: build failed to start: ${result.error.message}`)
  process.exit(1)
}

process.exit(result.status ?? 1)
