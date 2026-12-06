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

## 新增的文件

| 文件 | 作用 |
| --- | --- |
| `new/bridge.tsx` | 放到 `apps/sim/components/dopame/bridge.tsx`：客户端桥接（文件菜单、多窗口、三个 Action） |
| `new/api-dopame-workflows/route.ts` | 放到 `apps/sim/app/api/dopame/workflows/route.ts`：总管建流接口，可一次放好「触发器 / 智能体 / 函数」三块与两条连线 |

## 为什么要改这几处

1. **没有图片优化服务**：Next 的 `next/image` 默认要走 `/_next/image` 优化，standalone 部署时没有 sharp，直接关掉。
2. **构建环境不同**：上游在 monorepo 里用 turbopack 解析跨包路径；我们只取 standalone 产物，这两个选项会让产物指向源码路径。
3. **只读代码目录**：dopame 的应用代码目录不保证可写，上传必须落到 `ACDE_APP_DATA` 下。
4. **桌面能力**：多窗口与总管调用都要通过 `acde:*` 模块，这些模块只在 dopame 的页面运行时里存在，因此用动态 `import()` 并 try/catch，保证普通浏览器打开时不崩。
5. **离线模型**：随包的本地模型服务不需要密钥；上游只豁免了 Ollama，vLLM 会被判成「缺少 API Key」而让智能体块直接失败。
6. **内部自调用**：函数块、代理类工具、运行结束后的次数统计都要回调自己的 `/api/*`。走 `NEXT_PUBLIC_APP_URL`（桌面里是 `http://acde.local`）会穿出应用边界、再绕回桌面网关，请求被卡住并返回 502 或一段非 JSON 的纯文本，随后 `JSON.parse` 抛错，整次运行被记成失败。为此加了 `getInternalBaseUrl()`，内部调用直连 `http://127.0.0.1:${PORT}`。
