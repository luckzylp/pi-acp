#!/usr/bin/env node
/**
 * Build a single-file native executable with Bun.
 *
 *   node scripts/build-native.mjs                        # host platform → dist-native/pi-acp
 *   node scripts/build-native.mjs --target=bun-linux-x64 --outfile=dist-native/pi-acp-linux-x64
 *
 * `bun build --compile` embeds the Bun runtime, so the result needs neither Node
 * nor node_modules on the target machine. The adapter still spawns the external
 * `pi` executable, which is installed separately.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function flag(name, fallback) {
  const prefix = `--${name}=`
  const hit = process.argv.slice(2).find(arg => arg.startsWith(prefix))
  return hit ? hit.slice(prefix.length) : fallback
}

const target = flag('target', '')
const isWindowsHost = process.platform === 'win32'
const defaultOutfile = `dist-native/pi-acp${isWindowsHost && !target.includes('linux') && !target.includes('darwin') ? '.exe' : ''}`
const outfile = resolve(root, flag('outfile', defaultOutfile))

const { version } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf-8'))

mkdirSync(dirname(outfile), { recursive: true })

const args = ['build', 'src/index.ts', '--compile', '--outfile', outfile]
if (target) args.push(`--target=${target}`)

console.log(`building pi-acp ${version}${target ? ` for ${target}` : ''} → ${outfile}`)
execFileSync('bun', args, { cwd: root, stdio: 'inherit' })
