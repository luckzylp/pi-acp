#!/usr/bin/env node
/**
 * Install this build into Zed's external-agent registry so Zed runs the local
 * build instead of the previously installed copy.
 *
 * The registry layout differs by platform and by how the agent was installed:
 *
 *   flat  <dir>/{package.json,dist,node_modules}      (directory is the package)
 *   npm   <dir>/node_modules/pi-acp/{...}             (npm install <pkg>)
 *
 * `--layout auto` (default) keeps whichever layout already exists and falls back
 * to `flat` for a fresh install.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  chmodSync
} from 'node:fs'
import { homedir, platform } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf-8'))
const PACKAGE_NAME = pkg.name ?? 'pi-acp'

const args = process.argv.slice(2)

function flag(name) {
  return args.includes(`--${name}`)
}

function option(name, fallback) {
  const index = args.indexOf(`--${name}`)
  if (index >= 0 && args[index + 1] && !args[index + 1].startsWith('--')) return args[index + 1]
  return fallback
}

function fail(message) {
  console.error(`pi-acp install: ${message}`)
  process.exit(1)
}

function defaultTarget() {
  const home = homedir()
  switch (platform()) {
    case 'win32':
      return join(
        process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'),
        'Zed',
        'external_agents',
        'registry',
        'npx',
        PACKAGE_NAME
      )
    case 'darwin':
      return join(home, 'Library', 'Application Support', 'Zed', 'external_agents', 'registry', 'npx', PACKAGE_NAME)
    default:
      return join(
        process.env.XDG_DATA_HOME ?? join(home, '.local', 'share'),
        'zed',
        'external_agents',
        'registry',
        'npx',
        PACKAGE_NAME
      )
  }
}

const target = resolve(option('target') ?? process.env.PI_ACP_ZED_AGENT_DIR ?? defaultTarget())
const layoutOption = option('layout', 'auto')
const dryRun = flag('dry-run')
const backup = !flag('no-backup')
const smoke = !flag('no-smoke')

// --- safety: never wipe something that is not a dedicated agent directory ---
function assertSafeTarget(dir) {
  const home = resolve(homedir())
  const parts = dir.split(sep).filter(Boolean)

  if (dir === resolve('/') || /^[A-Za-z]:\\?$/u.test(dir)) fail(`refusing to install into a filesystem root: ${dir}`)
  if (dir === home) fail(`refusing to install into the home directory: ${dir}`)
  if (parts.length < 3) fail(`refusing to install into a shallow path: ${dir}`)
  if (home.startsWith(dir + sep)) fail(`refusing to install into a parent of the home directory: ${dir}`)
}

assertSafeTarget(target)

// --- locate the package directory that actually holds the agent ---
function detectLayout(dir) {
  if (layoutOption !== 'auto') return layoutOption
  if (existsSync(join(dir, 'node_modules', PACKAGE_NAME, 'package.json'))) return 'npm'
  return 'flat'
}

const layout = detectLayout(target)
const packageDir = layout === 'npm' ? join(target, 'node_modules', PACKAGE_NAME) : target
const nodeModulesDir = join(target, 'node_modules')

console.log(`pi-acp ${pkg.version} -> ${packageDir}`)
console.log(`layout: ${layout}${layoutOption === 'auto' ? ' (detected)' : ''}`)

if (!existsSync(join(projectRoot, 'dist', 'index.js'))) {
  fail('dist/index.js is missing. Run `npm run build` first (or use `npm run install:zed`).')
}

// --- production dependency closure, copied so the install works offline ---
function productionDependencies() {
  const result = spawnSync('npm', ['ls', '--omit=dev', '--all', '--parseable'], {
    cwd: projectRoot,
    encoding: 'utf-8',
    shell: platform() === 'win32'
  })
  if (result.status !== 0) fail(`npm ls failed:\n${result.stderr || result.stdout}`)

  return result.stdout
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(Boolean)
    .filter(dir => dir !== projectRoot)
    .map(dir => relative(join(projectRoot, 'node_modules'), dir))
    .filter(rel => rel && !rel.startsWith('..'))
}

const deps = productionDependencies()

function writePackageFiles(destination) {
  mkdirSync(destination, { recursive: true })

  cpSync(join(projectRoot, 'dist'), join(destination, 'dist'), { recursive: true })
  for (const file of ['README.md', 'LICENSE']) {
    if (existsSync(join(projectRoot, file))) cpSync(join(projectRoot, file), join(destination, file))
  }

  // Keep the published metadata, but pin the local version marker so a later
  // `npm install` in the same directory does not silently downgrade it.
  const installed = {
    ...pkg,
    private: true,
    _piAcp: { installedFrom: projectRoot, installedAt: new Date().toISOString(), layout }
  }
  writeFileSync(join(destination, 'package.json'), JSON.stringify(installed, null, 2) + '\n')

  // Convenience launchers, in case Zed or a user runs the directory directly.
  if (platform() === 'win32') {
    writeFileSync(join(destination, 'pi-acp.cmd'), '@echo off\r\nnode "%~dp0dist\\index.js" %*\r\n')
  } else {
    const shim = join(destination, 'pi-acp')
    writeFileSync(shim, '#!/bin/sh\nexec node "$(dirname "$0")/dist/index.js" "$@"\n')
    chmodSync(shim, 0o755)
  }
  chmodSync(join(destination, 'dist', 'index.js'), 0o755)
}

function copyDependencies(destinationRoot) {
  for (const rel of deps) {
    const from = join(projectRoot, 'node_modules', rel)
    const to = join(destinationRoot, rel)
    if (!existsSync(from)) continue
    // Replace rather than merge: a merge would leave stale files from an older
    // version of the same package (e.g. the pre-2.0 SDK layout).
    rmSync(to, { recursive: true, force: true })
    cpSync(from, to, { recursive: true, dereference: true })
  }
}

function backupExisting(dir) {
  if (!existsSync(dir)) return null
  if (readdirSync(dir).length === 0) return null

  const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
  const backupDir = `${dir}.bak-${stamp}`
  renameSync(dir, backupDir)
  return backupDir
}

if (dryRun) {
  console.log('dry run: no files were written')
  console.log(`would back up: ${existsSync(packageDir) ? packageDir : '(nothing)'}`)
  console.log(`would write:   ${packageDir}`)
  console.log(`dependencies:  ${deps.length} package(s)`)
  process.exit(0)
}

// --- replace, keeping a backup of whatever was there ---
let backupDir = null
if (backup) {
  backupDir = backupExisting(packageDir)
  if (backupDir) console.log(`backup: ${backupDir}`)
} else if (existsSync(packageDir)) {
  rmSync(packageDir, { recursive: true, force: true })
}

try {
  mkdirSync(packageDir, { recursive: true })
  writePackageFiles(packageDir)
  copyDependencies(nodeModulesDir)
} catch (error) {
  if (error?.code === 'EBUSY' || error?.code === 'EPERM' || error?.code === 'EACCES') {
    fail(`could not replace ${packageDir}: ${error.message}. Close Zed (or any running pi-acp thread) and retry.`)
  }
  throw error
}

// --- smoke test: the installed copy must answer ACP initialize ---
function smokeTest() {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [join(packageDir, 'dist', 'index.js')], {
      cwd: packageDir,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    let buffer = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`no initialize response within 10s\n${stderr}`))
    }, 10_000)

    child.stdout.on('data', chunk => {
      buffer += String(chunk)
      for (const line of buffer.split(/\r?\n/u)) {
        if (!line.trim()) continue
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (message.id !== 1) continue
        clearTimeout(timer)
        child.kill()
        if (message.error) reject(new Error(`initialize failed: ${JSON.stringify(message.error)}`))
        else resolvePromise(message.result)
      }
    })
    child.stderr.on('data', chunk => (stderr += String(chunk)))
    child.on('error', err => {
      clearTimeout(timer)
      reject(err)
    })

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: {} }
      }) + '\n'
    )
  })
}

if (smoke) {
  try {
    const result = await smokeTest()
    const info = result?.agentInfo ?? {}
    console.log(
      `smoke test: ok (${info.name ?? 'pi-acp'} ${info.version ?? '?'}, protocol v${result?.protocolVersion})`
    )
  } catch (error) {
    fail(`installed copy does not run: ${error.message}`)
  }
}

const size = (() => {
  let total = 0
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else total += statSync(full).size
    }
  }
  walk(packageDir)
  return (total / 1024 / 1024).toFixed(1)
})()

console.log(`installed: ${packageDir} (${size} MB)`)
if (backupDir) console.log(`rollback:  rm -rf "${packageDir}" && mv "${backupDir}" "${packageDir}"`)
