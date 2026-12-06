// Copies Sim's `next build` standalone output into this repo's `next/`
// directory (which acdev ships through `backend.files`) and adds the static
// assets and public files the standalone server expects next to itself.
import { cp, rm, mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'

const repoRoot = path.resolve(import.meta.dirname, '..')
const upstream = process.env.SIM_UPSTREAM || path.resolve(repoRoot, '..', 'sim0515')
const simApp = path.join(upstream, 'apps', 'sim')
const standalone = path.join(simApp, '.next', 'standalone')
const target = path.join(repoRoot, 'next')

if (!existsSync(path.join(standalone, 'server.js')) && !existsSync(path.join(standalone, 'apps', 'sim', 'server.js'))) {
  console.error(`no standalone build at ${standalone}; run the build first`)
  process.exit(1)
}

const appDir = existsSync(path.join(standalone, 'apps', 'sim', 'server.js'))
  ? path.join(standalone, 'apps', 'sim')
  : standalone
const relApp = path.relative(standalone, appDir)

await rm(target, { recursive: true, force: true })
await mkdir(target, { recursive: true })
await cp(standalone, target, { recursive: true, verbatimSymlinks: true })

const staticDir = path.join(simApp, '.next', 'static')
if (existsSync(staticDir)) {
  await cp(staticDir, path.join(target, relApp, '.next', 'static'), { recursive: true })
}

const publicDir = path.join(simApp, 'public')
if (existsSync(publicDir)) {
  await cp(publicDir, path.join(target, relApp, 'public'), { recursive: true })
}

// Next's standalone server.js does not read a port file; the supervisor passes
// PORT, and this marker only documents where the entry lives for the README.
await writeFile(
  path.join(target, 'DOPAME.md'),
  [
    '# Sim standalone server',
    '',
    `Entry: ${path.join(relApp, 'server.js').replace(/\\/g, '/')}`,
    '',
    'Built with `next build` (Docker-style standalone output) from the upstream',
    'source, then copied here by `bun run package:next`.',
    '',
  ].join('\n')
)

async function dirSize(dir) {
  let total = 0
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) total += await dirSize(full)
    else if (entry.isFile()) total += (await stat(full)).size
  }
  return total
}

console.log(`packaged ${target} (${(await dirSize(target) / 1024 / 1024).toFixed(1)} MB)`)
console.log(`standalone entry: ${path.join(relApp, 'server.js')}`)
