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
    '## 怎么重新构建这个目录',
    '',
    '上游源码 = `simstudioai/sim` v0.5.15 叠加 `patches/` 里的改动。构建必须在',
    '`apps/sim` 下用 webpack（不要加 `--turbopack`，`next.config.ts` 里已经去掉了',
    'turbopack 的 monorepo 路径设置）：',
    '',
    '```bash',
    'cd <upstream>/apps/sim',
    'DOCKER_BUILD=1 \\',
    'DATABASE_URL="postgresql://user:pass@localhost:5432/dummy" \\',
    'NEXT_PUBLIC_APP_URL="http://acde.local" \\',
    'BETTER_AUTH_SECRET="build-placeholder-secret-0000000000" \\',
    'NEXT_TELEMETRY_DISABLED=1 bunx next build',
    '',
    'cd <this repo>',
    'SIM_UPSTREAM=<upstream> bun run package:next',
    '```',
    '',
    '- `DOCKER_BUILD=1` 才会打开 `output: "standalone"`；`DATABASE_URL` 等三个变量',
    '  是构建期给 `@sim/db` 与 Better Auth 求值用的假值，运行期由 `server.ts` 覆盖。',
    '- 字体已经改成随包的 `next/font/local`（`app/_styles/fonts/inter/inter-latin.woff2`），',
    '  所以构建不再需要访问 fonts.googleapis.com。',
    '- 产物里不需要再手工改 chunk：`getApiKey()` 豁免 `vllm`、内部 `/api/*` 走',
    '  `http://127.0.0.1:${PORT}` 这两处改动都在源码里（见 `patches/`），重新构建',
    '  会自动带上。',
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
