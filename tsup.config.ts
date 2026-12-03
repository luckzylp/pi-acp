import { defineConfig } from 'tsup'

// Zed's registry install reconciles the dependency tree against the published manifest,
// so a build installed there must not need a newer SDK than the published package
// declares. Bundling it in keeps the installed copy self-contained.
const bundleSdk = process.env.PI_ACP_BUNDLE_SDK === '1'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  clean: true,
  dts: false,
  splitting: false,
  minify: false,
  noExternal: bundleSdk ? [/^@agentclientprotocol\/sdk/] : undefined,
  banner: {
    js: '#!/usr/bin/env node'
  }
})
