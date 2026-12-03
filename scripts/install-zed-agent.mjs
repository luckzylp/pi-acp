#!/usr/bin/env node
/**
 * Install this build into Zed's external-agent registry so Zed runs the local
 * build instead of the previously installed copy.
 *
 * Zed installs registry agents with `npm install <pkg>@0.0.0 - <version>` on every
 * launch, so the install has to survive npm's reification:
 *
 *   npm   <dir>/node_modules/pi-acp/{...}   only `dist/` is swapped, npm's manifest
 *                                           and dependency tree are left untouched
 *   flat  <dir>/{package.json,dist,...}     the directory is the package
 *
 * Swapping `dist/` instead of the whole package is what makes the npm layout stable:
 * npm re-extracts a package whose on-disk manifest disagrees with the registry copy,
 * and rewrites the manifest if it disagrees with the version Zed pins. Nothing here
 * touches either, so npm finds a consistent tree and keeps the files. The build must
 * therefore carry its own copy of the SDK that the published package will not have
 * (see PI_ACP_BUNDLE_SDK in tsup.config.ts); use `--build` to produce one.
 */
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir, platform } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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

function timestamp() {
  return new Date().toISOString().replace(/[:.]/gu, '-')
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
const build = flag('build')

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

// Zed pins the version it knows about; that pin is also the npm spec it replays.
function registryVersion(dir) {
  const registryJson = join(dir, '..', '..', 'registry.json')
  if (!existsSync(registryJson)) return null
  try {
    const registry = JSON.parse(readFileSync(registryJson, 'utf-8'))
    const agents = Array.isArray(registry.agents) ? registry.agents : Object.values(registry.agents ?? {})
    return agents.find(entry => entry?.id === PACKAGE_NAME)?.version ?? null
  } catch {
    return null
  }
}

const stampVersion = flag('no-stamp') ? null : (option('stamp-version') ?? registryVersion(target))
const npmSpec = stampVersion ? `${PACKAGE_NAME}@0.0.0 - ${stampVersion}` : null

function detectLayout(dir) {
  if (layoutOption !== 'auto') return layoutOption
  if (existsSync(join(dir, 'node_modules', PACKAGE_NAME, 'package.json'))) return 'npm'
  // A flat install is the package itself; anything else is a fresh Zed registry dir,
  // where Zed installs with `npm install` and would ignore flat files.
  return existsSync(join(dir, 'dist', 'index.js')) ? 'flat' : 'npm'
}

const layout = detectLayout(target)
const packageDir = layout === 'npm' ? join(target, 'node_modules', PACKAGE_NAME) : target
const nodeModulesDir = join(target, 'node_modules')
const executable = join(packageDir, 'dist', 'index.js')
const provenanceFile = join(target, 'pi-acp.local.json')

console.log(`pi-acp ${pkg.version} -> ${packageDir}`)
console.log(`layout: ${layout}${layoutOption === 'auto' ? ' (detected)' : ''}`)

if (build) {
  console.log('building (PI_ACP_BUNDLE_SDK=1)')
  const result = spawnSync('npm', ['run', 'build'], {
    cwd: projectRoot,
    encoding: 'utf-8',
    shell: platform() === 'win32',
    env: { ...process.env, PI_ACP_BUNDLE_SDK: '1' }
  })
  if (result.status !== 0) fail(`build failed:\n${result.stderr || result.stdout}`)
}

if (!existsSync(executable) && !existsSync(join(projectRoot, 'dist', 'index.js'))) {
  fail('dist/index.js is missing. Run `npm run build` first (or use `npm run install:zed`).')
}

// npm resolves the SDK through pi-acp's own dependency tree; it is pinned to the
// version the *published* package declares, not the one this build imports.
function assertSelfContainedBuild() {
  const dist = readFileSync(join(projectRoot, 'dist', 'index.js'), 'utf-8')
  if (!/from\s+['"]@agentclientprotocol\/sdk/u.test(dist)) return
  if (layout !== 'npm') return
  fail(
    'this build imports @agentclientprotocol/sdk at runtime; the registry install only guarantees ' +
      "the published package's SDK version. Install with `npm run install:zed` (bundles the SDK)."
  )
}

function runNpmInstall(dir) {
  console.log(`npm install ${npmSpec}`)
  const result = spawnSync('npm', ['install', npmSpec, '--save-exact'], {
    cwd: dir,
    encoding: 'utf-8',
    shell: platform() === 'win32'
  })
  if (result.status !== 0) fail(`npm install failed:\n${result.stderr || result.stdout}`)
}

// Zed only swaps files over a tree npm already installed; an empty directory has to
// be brought to the standard install state first.
function ensureBaseInstall(dir) {
  if (layout !== 'npm') return
  if (existsSync(join(dir, 'node_modules', PACKAGE_NAME, 'package.json'))) return
  if (!npmSpec) fail('no registry pin found for a fresh install; pass --stamp-version <version>')
  mkdirSync(dir, { recursive: true })
  runNpmInstall(dir)
}

// Older versions of this script wrote the version stamp and dependency overrides that
// npm treats as a manifest mismatch; undo them so the tree is plain again.
function restoreNpmManifest() {
  if (layout !== 'npm') return
  const manifestPath = join(packageDir, 'package.json')
  if (!existsSync(manifestPath)) return
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'))
  const stamped = manifest._piAcp !== undefined || manifest.private === true
  if (!stamped) return
  delete manifest._piAcp
  delete manifest.private
  if (stampVersion) manifest.version = stampVersion
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  console.log('restored the npm-managed package.json')
}

function clearDependencyOverrides(dir) {
  const rootPkgPath = join(dir, 'package.json')
  if (!existsSync(rootPkgPath)) return
  const rootPkg = JSON.parse(readFileSync(rootPkgPath, 'utf-8'))
  if (!rootPkg.overrides?.[PACKAGE_NAME]) return
  delete rootPkg.overrides[PACKAGE_NAME]
  if (Object.keys(rootPkg.overrides).length === 0) delete rootPkg.overrides
  writeFileSync(rootPkgPath, JSON.stringify(rootPkg, null, 2) + '\n')
  console.log('removed stale dependency overrides')
}

// --- production dependency closure, only needed for the flat layout ---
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

function copyDist(destination) {
  mkdirSync(destination, { recursive: true })
  rmSync(join(destination, 'dist'), { recursive: true, force: true })
  cpSync(join(projectRoot, 'dist'), join(destination, 'dist'), { recursive: true })
  chmodSync(join(destination, 'dist', 'index.js'), 0o755)
}

function writePackageFiles(destination) {
  copyDist(destination)
  for (const file of ['README.md', 'LICENSE']) {
    if (existsSync(join(projectRoot, file))) cpSync(join(projectRoot, file), join(destination, file))
  }

  // A flat install is the package itself, so it needs metadata npm never wrote.
  const installed = {
    ...pkg,
    version: stampVersion ?? pkg.version,
    private: true,
    _piAcp: {
      localVersion: pkg.version,
      installedFrom: projectRoot,
      installedAt: new Date().toISOString(),
      layout
    }
  }
  writeFileSync(join(destination, 'package.json'), JSON.stringify(installed, null, 2) + '\n')

  if (platform() === 'win32') {
    writeFileSync(join(destination, 'pi-acp.cmd'), '@echo off\r\nnode "%~dp0dist\\index.js" %*\r\n')
  } else {
    const shim = join(destination, 'pi-acp')
    writeFileSync(shim, '#!/bin/sh\nexec node "$(dirname "$0")/dist/index.js" "$@"\n')
    chmodSync(shim, 0o755)
  }
}

function copyDependencies(destinationRoot) {
  for (const rel of productionDependencies()) {
    const from = join(projectRoot, 'node_modules', rel)
    const to = join(destinationRoot, rel)
    if (!existsSync(from)) continue
    // Replace rather than merge: a merge would leave stale files from an older
    // version of the same package (e.g. the pre-2.0 SDK layout).
    rmSync(to, { recursive: true, force: true })
    cpSync(from, to, { recursive: true, dereference: true })
  }
}

function backupDist(dir) {
  if (!existsSync(join(dir, 'dist'))) return null
  const backupDir = join(dir, `.pi-acp-backup-${timestamp()}`)
  mkdirSync(backupDir, { recursive: true })
  cpSync(join(dir, 'dist'), join(backupDir, 'dist'), { recursive: true })
  pruneBackups(dir, backupDir)
  return backupDir
}

function pruneBackups(dir, keep) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('.pi-acp-backup-')) continue
    const full = join(dir, entry.name)
    if (full === keep) continue
    rmSync(full, { recursive: true, force: true })
  }
}

function backupExisting(dir) {
  if (!existsSync(dir)) return null
  if (readdirSync(dir).length === 0) return null

  const backupDir = `${dir}.bak-${timestamp()}`
  renameSync(dir, backupDir)
  return backupDir
}

function writeProvenance(backupDir) {
  const record = {
    localVersion: pkg.version,
    installedFrom: projectRoot,
    installedAt: new Date().toISOString(),
    layout,
    ...(backupDir ? { backup: backupDir } : {})
  }
  writeFileSync(provenanceFile, JSON.stringify(record, null, 2) + '\n')
}

// The invariant this script exists to maintain: Zed's install is a no-op.
function assertSurvivesNpmInstall(dir) {
  if (layout !== 'npm') return
  const digest = () => createHash('sha256').update(readFileSync(executable)).digest('hex')
  const before = digest()
  runNpmInstall(dir)
  if (digest() !== before) fail('npm install replaced the local build; the tree was not left in a consistent state')
  console.log('npm install replay: local build kept')
}

if (dryRun) {
  console.log(`registry pin:   ${stampVersion ?? '(not found)'}`)
  console.log(`would install:  ${executable}`)
  console.log(`would back up:  ${existsSync(packageDir) ? packageDir : '(nothing)'}`)
  process.exit(0)
}

assertSelfContainedBuild()

// --- replace, keeping a backup of whatever was there ---
ensureBaseInstall(target)
let backupDir = null
try {
  if (layout === 'npm') {
    backupDir = backup ? backupDist(packageDir) : null
    restoreNpmManifest()
    clearDependencyOverrides(target)
    copyDist(packageDir)
  } else {
    backupDir = backup ? backupExisting(packageDir) : null
    if (!backupDir && existsSync(packageDir)) rmSync(packageDir, { recursive: true, force: true })
    writePackageFiles(packageDir)
    copyDependencies(nodeModulesDir)
  }
} catch (error) {
  if (error?.code === 'EBUSY' || error?.code === 'EPERM' || error?.code === 'EACCES') {
    fail(`could not replace ${packageDir}: ${error.message}. Close Zed (or any running pi-acp thread) and retry.`)
  }
  throw error
}
if (backupDir) console.log(`backup: ${backupDir}`)
writeProvenance(backupDir)

assertSurvivesNpmInstall(target)

// --- smoke test: the installed copy must answer ACP initialize ---
function smokeTest() {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [executable], {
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
if (backupDir) console.log(`rollback:  cp -a "${backupDir}/dist/." "${join(packageDir, 'dist')}/"`)
