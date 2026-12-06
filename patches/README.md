# 对上游 Sim 源码的改动

上游：`simstudioai/sim` v0.5.15（Apache-2.0）。下面每个 `.patch` 都是 `diff -u <上游原文件> <本项目使用的文件>`，
可直接 `patch -p0` 回放到 v0.5.15 源码上；`new/` 里是上游没有、由本项目新增的文件。

## 修改的文件

| 补丁 | 文件 | 改了什么 |
| --- | --- | --- |
| `next.config.ts.patch` | `apps/sim/next.config.ts` | `images.unoptimized: true`；去掉 `turbopack.root` 与 `turbopack.resolveExtensions`；webpack `resolve.fallback` 全部置 `false` |
| `lib_uploads_core_setup.server.ts.patch` | `apps/sim/lib/uploads/core/setup.server.ts` | 上传根目录改为 `SIM_DATA_DIR` |
| `app_layout.tsx.patch` | `apps/sim/app/layout.tsx` | 挂载 `<DopameBridge />` |
| `providers_utils.ts.patch` | `apps/sim/providers/utils.ts` | `getApiKey()` 把 `vllm` 与 `ollama` 一样豁免（返回占位键 `empty`） |
| `tools_index.ts.patch` | `apps/sim/tools/index.ts` | 内部 `/api/…` 路由的基址改用 `getInternalBaseUrl()`（本地监听），不再走 `NEXT_PUBLIC_APP_URL` |
| `lib_urls_utils.ts.patch` | `apps/sim/lib/urls/utils.ts` | 新增 `getInternalBaseUrl()`：服务器调自己时用 `http://127.0.0.1:${PORT}` |
| `lib_workflows_utils.ts.patch` | `apps/sim/lib/workflows/utils.ts` | 运行结束后的运行次数上报（`/api/workflows/<id>/stats`）改走 `getInternalBaseUrl()` |
| `app_workspace_page.tsx.patch` | `apps/sim/app/workspace/page.tsx` | 裸 `/workspace` 改为渲染等待态 + `location.replace` 整页跳转，并去掉 `pathname === '/workspace'` 开关 |
| `app_styles_fonts_inter.ts.patch` | `apps/sim/app/_styles/fonts/inter/inter.ts` | `next/font/google` 的 Inter 改成 `next/font/local`，字体文件随包 |

## 新增的文件

| 文件 | 作用 |
| --- | --- |
| `new/bridge.tsx` | 放到 `apps/sim/components/dopame/bridge.tsx`：客户端桥接（文件菜单、多窗口、三个 Action） |
| `new/api-dopame-workflows/route.ts` | 放到 `apps/sim/app/api/dopame/workflows/route.ts`：总管建流接口，可一次放好「触发器 / 智能体 / 函数」三块与两条连线 |
| `new/inter-latin.woff2` | 放到 `apps/sim/app/_styles/fonts/inter/inter-latin.woff2`：随包的 Inter 拉丁变量字形（上游从 Google 下载的那个） |

## 为什么要改这几处

1. **没有图片优化服务**：Next 的 `next/image` 默认要走 `/_next/image` 优化，standalone 部署时没有 sharp，直接关掉。
2. **构建环境不同**：上游在 monorepo 里用 turbopack 解析跨包路径；我们只取 standalone 产物，这两个选项会让产物指向源码路径。
3. **只读代码目录**：dopame 的应用代码目录不保证可写，上传必须落到 `ACDE_APP_DATA` 下。
4. **桌面能力**：多窗口与总管调用都要通过 `acde:*` 模块，这些模块只在 dopame 的页面运行时里存在，因此用动态 `import()` 并 try/catch，保证普通浏览器打开时不崩。
5. **离线模型**：随包的本地模型服务不需要密钥；上游只豁免了 Ollama，vLLM 会被判成「缺少 API Key」而让智能体块直接失败。
6. **内部自调用**：函数块、代理类工具、运行结束后的次数统计都要回调自己的 `/api/*`。走 `NEXT_PUBLIC_APP_URL`（桌面里是 `http://acde.local`）会穿出应用边界、再绕回桌面网关，请求被卡住并返回 502 或一段非 JSON 的纯文本，随后 `JSON.parse` 抛错，整次运行被记成失败。为此加了 `getInternalBaseUrl()`，内部调用直连 `http://127.0.0.1:${PORT}`。
7. **不要往外部埋点域名发请求**：上游 `<head>` 里硬编码了一个 `https://assets.onedollarstats.com/stonks.js`（`defer`），并在 `useEffect` 里初始化 OneDollarStats。桌面应用每次打开都往外发请求，且该请求失败时页面会停在白屏——验收环境更不该有这种外部依赖，因此整段去掉。
8. **字体不要联网**：上游 `next/font/google` 在构建时下载 Inter，构建机必须能访问 Google；交付后的应用也不该去外部域名取字体。改成 `next/font/local` + 随包的 `inter-latin.woff2`，构建与运行都不联网。
9. **裸 `/workspace` 会白屏**：上游这个页在面对未加载完的会话时 `return null`，服务端产物就是一段空子树，桌面运行时里 hydrate 后不再接管，页面停在白屏；而且中间件把 `/` 送给它时 `window.location.pathname` 仍是 `/`，页面里那个 `pathname === '/workspace'` 的开关会让跳转永不触发。改为始终渲染等待态、用 `location.replace` 整页跳到具体工作区，并去掉路径开关。
