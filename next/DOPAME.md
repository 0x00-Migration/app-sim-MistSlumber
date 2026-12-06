# Sim standalone server

Entry: apps/sim/server.js

Built with `next build` (Docker-style standalone output) from the upstream
source, then copied here by `bun run package:next`.

## 怎么重新构建这个目录

上游源码 = `simstudioai/sim` v0.5.15 叠加 `patches/` 里的改动。构建必须在
`apps/sim` 下用 webpack（不要加 `--turbopack`，`next.config.ts` 里已经去掉了
turbopack 的 monorepo 路径设置）：

```bash
cd <upstream>/apps/sim
DOCKER_BUILD=1 \
DATABASE_URL="postgresql://user:pass@localhost:5432/dummy" \
NEXT_PUBLIC_APP_URL="http://acde.local" \
BETTER_AUTH_SECRET="build-placeholder-secret-0000000000" \
NEXT_TELEMETRY_DISABLED=1 bunx next build

cd <this repo>
SIM_UPSTREAM=<upstream> bun run package:next
```

- `DOCKER_BUILD=1` 才会打开 `output: "standalone"`；`DATABASE_URL` 等三个变量
  是构建期给 `@sim/db` 与 Better Auth 求值用的假值，运行期由 `server.ts` 覆盖。
- 字体已经改成随包的 `next/font/local`（`app/_styles/fonts/inter/inter-latin.woff2`），
  所以构建不再需要访问 fonts.googleapis.com。
- 产物里不需要再手工改 chunk：`getApiKey()` 豁免 `vllm`、内部 `/api/*` 走
  `http://127.0.0.1:${PORT}` 这两处改动都在源码里（见 `patches/`），重新构建
  会自动带上。
