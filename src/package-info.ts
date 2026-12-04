// Bundlers inline this JSON, so the version is correct in a compiled binary too
// (where there is no package.json on disk next to the entry point).
import pkgJson from '../package.json' with { type: 'json' }

export const packageInfo: { name: string; version: string } = {
  name: typeof pkgJson.name === 'string' ? pkgJson.name : 'pi-acp',
  version: typeof pkgJson.version === 'string' ? pkgJson.version : '0.0.0'
}
