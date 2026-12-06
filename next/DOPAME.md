# Sim standalone server

Entry: `apps/sim/server.js`

Built with `next build` (Docker-style standalone output) from upstream **v0.5.15**,
then copied here by `bun run package:next` (`scripts/package-next.mjs`).

## 构建来源

1. 取上游 `sim-0.5.15` 源码，应用 `patches/` 里的改动（见该目录 README）。
2. `bun install && bun run build`（Next standalone 输出到 `.next/standalone`）。
3. `SIM_UPSTREAM=<上游源码目录> bun run package:next` 把 `.next/standalone` +
   `.next/static` + `public` 整理到本目录。

## 交付产物里额外打过的两处补丁

`apps/sim/.next/server/chunks/98064.js`（以及 `47307.js`）与上游源码里
`providers/utils.ts`、`tools/index.ts` 的改动一一对应：

- 本地模型（`vllm`）免密钥：`getApiKey()` 对 `vllm` 返回占位键 `empty`。
- 内部 `/api/*` 路由直连本地监听：`new URL(..., base)` 的 base 改为
  `http://127.0.0.1:${process.env.PORT}`，不再走 `NEXT_PUBLIC_APP_URL`
  （否则请求会穿出应用边界、绕回桌面网关，卡住后返回 502）。

这两处补丁是在 `next build` 之后直接打在编译产物上的，目的是避免为了一行改动
重跑整个 Next 构建。**重新构建时**：源码里已经包含同样的改动（见 `patches/`），
只要按上面三步用打过补丁的源码构建，产物自带这两处行为，不需要再手工改 chunk。
