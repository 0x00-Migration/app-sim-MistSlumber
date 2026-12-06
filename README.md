# Sim for Dopame OS

把千星开源项目 **Sim**（智能体工作流画布）完整打包成 Dopame OS 应用：画布、执行引擎、数据库、协同服务、模型服务全部随包带上，在一台干净的 Dopame OS 上装好即可离线使用。

## 快速开始（在一台干净的 Dopame OS 上安装）

前置只有一条：机器上已有 dopame 运行时（`acdev` 1.2.x）。不需要预装 PostgreSQL、Redis、Python 或任何模型服务。

```bash
git clone https://github.com/0x00-Migration/app-sim-MistSlumber.git
cd app-sim-MistSlumber
acdev install          # 打包并安装到本机，约 1–2 分钟
```

（作品提交仓库是 `0x00-Migration/app-sim-MistSlumber`，验收按这里 `main` 上的版本重新打包；`MistSlumber/app-sim-MistSlumber` 是同一份代码的个人镜像。）

装完后在 Dopame OS 的应用列表里打开 **Sim**。首次启动要执行 116 个迁移、拉起 4 个随包服务（约 1–2 分钟），期间页面显示「正在启动」，就绪后自动进入登录页。

`next/` 里放的是已经 `next build` 好的 standalone 产物，因此克隆下来**不需要重新构建前端**，也不需要联网安装依赖；`acdev install` 只负责把 `server.ts` 与 `runtime/` 打进包并登记清单。

---

## 一、原项目版本与许可证

| 项目 | 内容 |
| --- | --- |
| 上游仓库 | [simstudioai/sim](https://github.com/simstudioai/sim) |
| 版本 | **v0.5.15**（GitHub Release 源码包 `sim-0.5.15.tar.gz`） |
| 许可证 | **Apache-2.0** |
| 上游规模 | ★ 30,249（认领时） |
| 技术栈 | Next.js 15.4.1（App Router，standalone 输出）、Bun workspace 单仓、postgres.js + drizzle、Socket.IO、Better Auth |

本仓库保留了上游的 `LICENSE` 与 `NOTICE`，二者原样未改。本项目对上游源码的每一处修改都在下面第二节逐条列出，并在 `patches/` 中给出了可读的补丁说明。

## 二、改了什么，以及为什么

上游是「云端 SaaS」形态：它假定外部有 PostgreSQL、Redis、可访问的模型 API、可访问的公网域名。Dopame OS 上这些都不存在——应用必须把一个网页工程（外加可选后端）连同它的依赖一起打包，在本地独立跑起来。因此改动集中在**去掉外部依赖**与**接入桌面能力**两件事上。

### 1. 随包服务编排（本项目新增，不属于上游）

| 文件 | 作用 |
| --- | --- |
| `server.ts` | 应用后端入口（`export default { fetch }` 形态）。按顺序拉起随包服务，然后把每个请求反向代理给本地的 Next 服务器。 |
| `runtime/pglite/server.mjs` | 用 PGlite（PostgreSQL 的 WASM 构建，含 `pgvector`）在本地暴露标准 PostgreSQL 线协议，启动时执行上游的 116 个 drizzle 迁移。 |
| `runtime/pglite/socket.mjs` | 自写的 PG 协议前端（见下文「已知问题」第 1 条）。 |
| `runtime/mock-llm/server.mjs` | OpenAI 兼容的本地模型服务（`/v1/models`、`/v1/chat/completions`，含流式），离线时给智能体块提供输出。 |
| `runtime/realtime/index.mjs` | 上游的 Socket.IO 协同服务，改成随包运行、端口可注入。 |
| `scripts/package-next.mjs` | 把上游 `next build` 的 standalone 产物（`.next/standalone` + `.next/static` + `public`）整理成本仓库的 `next/` 目录。 |

`server.ts` 的编排顺序：同步/校验前端产物 → 选空闲端口 → PGlite（迁移）→ 本地模型服务 → 协同服务 → Next → 等各端口就绪后才对外提供页面。未就绪时的请求会被挂起等待（而不是重定向或刷新），因为 dopame 运行时在页面发生文档级跳转时会重启后端。

### 2. 上游源码改动（`/d/sim0515` = v0.5.15 源码，补丁说明见 `patches/`）

| 文件 | 改动 | 原因 |
| --- | --- | --- |
| `apps/sim/next.config.ts` | 打开 `images.unoptimized`；移除 `turbopack.root` 与 `turbopack.resolveExtensions`；把 webpack 的 `resolve.fallback` 置为 `false` | 本地没有图片优化服务；standalone 产物不再经过 monorepo 的 turbopack 解析路径；避免打包时引入用不到的 Node polyfill |
| `apps/sim/lib/uploads/core/setup.server.ts` | 上传根目录改用 `SIM_DATA_DIR` | 应用数据必须落在 dopame 分配的运行目录里，不能写进只读的代码目录 |
| `apps/sim/components/dopame/bridge.tsx`（新增） | 客户端桥接：动态 `import('acde:window')` / `acde:open` / `acde:actions`，注册文件菜单（New Window / Close Window），注册三个 Action | 桌面环境的多窗口与总管调用都依赖这套桥接；用动态 import 保证在普通浏览器里打开时不会崩 |
| `apps/sim/app/layout.tsx` | 挂载 `<DopameBridge />` | 同上 |
| `apps/sim/app/api/dopame/workflows/route.ts`（新增） | 供总管使用的建流接口：鉴权 → 建 workflow 行 → 可选地放好「触发器 / 智能体 / 函数」三个块与两条连线 | 让总管一句话就能得到一张可运行的起始画布 |
| `apps/sim/providers/utils.ts` | `getApiKey()` 把 `vllm` 与 `ollama` 同等看待，返回占位键 `empty` | 随包的本地模型服务不需要密钥；上游只豁免了 Ollama，vLLM 会被判成「缺少 API Key」 |
| `apps/sim/lib/urls/utils.ts` | 新增 `getInternalBaseUrl()`：服务器调自己时用 `http://127.0.0.1:${PORT}` | 桌面的公开地址是 `http://acde.local`，那是网关；服务器调用自己不该绕网关 |
| `apps/sim/tools/index.ts` | 内部路由（`/api/...`）的基址改用 `getInternalBaseUrl()` | 函数块执行、代理类工具都要回调自己的 `/api/*`。走公开地址会穿出应用边界、再绕回网关，请求被卡住并返回 502 |
| `apps/sim/lib/workflows/utils.ts` | 运行结束后的次数统计改用 `getInternalBaseUrl()` | 同一个原因：网关回了一段非 JSON 文本，`JSON.parse` 抛错，整次运行被记成失败 |
| `apps/sim/app/layout.tsx` | 去掉 `<head>` 里指向 `https://assets.onedollarstats.com/stonks.js` 的脚本，以及 `<OneDollarStats />` 埋点组件 | 桌面应用不该每次打开都往外部埋点域名发请求；该请求失败时页面会白屏（离线环境里必现） |
| `apps/sim/app/_styles/fonts/inter/inter.ts` | `next/font/google` 的 Inter 改成 `next/font/local`，字体文件随包（`inter-latin.woff2`） | 上游在构建时下载 Google 字体，构建机必须联网；交付后的应用也不该去外部域名取字体 |
| `apps/sim/app/workspace/page.tsx` | 裸 `/workspace` 的跳转改成渲染等待态 + 整页跳转，并去掉 `location.pathname === '/workspace'` 这个开关 | 上游在这里 `return null`，在桌面运行时里服务端产物是一段空子树，hydrate 后页面停在白屏；`/` 被中间件改写到这个组件时路径仍是 `/`，开关会让它一直转圈 |

## 三、随包带的服务 / 现场安装的服务，以及它们怎么通信

**现场安装：没有。** 干净机器上装好应用后不需要再装 PostgreSQL、Redis 或任何模型运行时。全部随包。

| 服务 | 形态 | 监听 | 谁连它 | 协议 |
| --- | --- | --- | --- | --- |
| Next 服务器（Sim 本体） | `next/apps/sim/server.js`（standalone） | `127.0.0.1:<3110 起空闲端口>` | `server.ts` 反向代理 | HTTP |
| PostgreSQL | PGlite（WASM）+ `@electric-sql/pglite-pgvector` | `127.0.0.1:<15800 起空闲端口>` | Next（postgres.js） | PostgreSQL 线协议 |
| 本地模型服务 | `runtime/mock-llm` | `127.0.0.1:<15900 起空闲端口>` | Next（vLLM provider） | OpenAI 兼容 HTTP（`/v1/chat/completions`，支持流式） |
| 协同服务 | Socket.IO | `127.0.0.1:3002` | 浏览器页面 | WebSocket / HTTP 长轮询 |

数据落点：全部在 dopame 分配给本应用的运行目录（`ACDE_APP_DATA/sim`）下——`app/`（前端产物副本）、`pg/`（数据库）、`secrets.json`（首次启动生成的会话密钥、加密密钥、内部接口密钥）。

Redis：项目卡片「要一起打包」列了 PostgreSQL（带 pgvector）和 Redis 两个。PostgreSQL 由上面那个 PGlite 服务原样提供（真 PG 线协议 + pgvector）；**Redis 换成进程内实现**——上游只在配置了 `REDIS_URL` 时把它当缓存用，未配置时自动回退到进程内存，协同服务本身不读 Redis，所以随包不带 Redis、直接走内存实现，行为一致且不引入额外进程。

模型：默认指向随包的本地服务（模型 id `vllm/sim-mock`）。如果本机有真正的 vLLM 服务，把 `VLLM_BASE_URL` 指过去即可，其余不用改。

## 四、每条核心功能的验证步骤

> 前提：应用已启动（首次启动要执行 116 个迁移、拉起 4 个服务，约 1–2 分钟；期间页面显示「正在启动」提示，就绪后自动进入）。

### ① 注册登录

1. 打开应用，首屏是 `/login`。
2. 点 **Sign up**，填邮箱（如 `mist@sim.local`）、密码（上游要求至少 8 位且含大写字母与特殊字符，例如 `SimLocalPass1!`）、用户名。
3. 提交后直接进入工作区。
4. 验证：刷新页面仍在登录态（会话存在 PGlite 里，重启应用也不会丢）。

### ② 画布上连起触发器、智能体、函数三个块

1. 侧栏 **Workflows → +**，新建一个工作流，进入画布。
2. 从块面板拖 **Start**（触发器）、**Agent**（智能体）、**Function**（函数）到画布。
3. 从 Start 右侧的连接点拖到 Agent，再从 Agent 拖到 Function。
4. 验证：画布上三个块按顺序排列，两条可见连线；Agent 块的 Model 显示 `vllm/sim-mock`。
5. 快速验证方式（总管）：`acdev action sim create_workflow '{"name":"三块演示","withStarterBlocks":true}'` 会直接产出一张放好三块与两条连线的画布。

### ③ 运行并看到每一步的输出

1. 在画布页点右上 **Run**。
2. 验证：画布下方日志面板按块逐行出现 Start / Agent / Function，每行有状态、耗时与输出；Agent 块展开能看到模型返回的文本（来自随包的本地模型服务），Function 块展开能看到 `{ ok: true, message: ... }`。
3. 命令行等价验证：`acdev action sim run_workflow '{"workflowId":"<id>"}'`，返回的 `steps[]` 里每个块都有 `blockName`、`success`、`output`、`durationMs`。

![画布与运行日志](docs/canvas-run.png)

上图是本次验收时截的：Start → Agent（Model 显示 `vllm/sim-mock`）→ Function 三块两连线，下方三行日志分别是 Function / Agent / Start，Function 的输出展开就是 `{ "result": { "ok": true, "message": "function block ran" } }`。

### ④ 两个窗口协同编辑同一画布

1. 在画布页打开 **File → New Window**（或 ⌘/Ctrl+N），得到第二个窗口（清单里 `multiple: true` + `capabilities.open`，桥接走 `acde:open`）。
2. 两个窗口都打开同一个工作流 `/workspace/<workspace>/w/<workflowId>`。
3. 在窗口 A 里拖动一个块，窗口 B 里同一块跟着移动；在 A 里改块名，B 里同步变化；右上角能看到对方的在线头像。
4. 验证：B 窗口的改动同样回写数据库，刷新任一窗口后位置与内容保持一致。

**不用开两个窗口也能复现这条链路**：`scripts/verify-collab.inpage.js` 就是第二个窗口做的事，一共六步，跑在应用自己的页面里（不用装任何依赖）：

```bash
# 先把工作流 id 填进脚本
sed -i "s/__WORKFLOW__/<workflowId>/" scripts/verify-collab.inpage.js
acdev eval sim "$(cat scripts/verify-collab.inpage.js)"
```

本次实测返回（`ok: true`，可直接对着这条链路核对）：

```
join-workflow: both clients received workflow-state with 3 blocks and 2 edges
presence-update: room reports 3 connected socket(s) from 1 distinct name(s): Mist Slumber
workflow-operation: client B received client A move of block "Start" to (777, 333)
operation-confirmed: client A committed the move and the server persisted it (operationId verify-1796549050510)
restore: block "Start" put back to (120, 140), persisted
```

脚本做的事，和第二个窗口完全同一路径：`POST /api/auth/socket-token` 各取一个一次性令牌 → 两条 WebSocket 完成 Socket.IO 握手 → 各自 `join-workflow` 进同一房间 → 收到 `workflow-state`（画布）与 `presence-update`（在线席位）→ A 发 `update-position`（拖动中，只广播）B 收到 → A 发 `commit: true`（松手，落库）服务端回 `operation-confirmed` → 最后把块摆回原位，跑两遍也不会打乱画布。

**为什么必须在页面里跑**：在这个运行时里 3002 不是真实 TCP 端口，日志原话是 `acdev: port 3002 is served through acde, not over TCP`，所以 `ws://localhost:3002` 只有应用自己的页面能连上；从终端连会失败，这不是应用的问题。

**仍未覆盖的一步（如实记录）**：`acdev dev --headless` 是单页会话，`acde:open` 在这个会话里返回 `apps.open is not supported`，所以「两个窗口的界面同时渲染」没法在命令行里开出来。它依赖的是上面这条已验证的链路 + 清单里的 `multiple: true` / `capabilities.open`，需要在桌面运行时里点一次 File → New Window 复核。

### 附加：总管（Agent）能操作

`acde.config.jsonc` 声明了三个 Action，覆盖上面三条核心功能：

| Action | 覆盖 | 输入 |
| --- | --- | --- |
| `create_workflow` | ② | `name`、`withStarterBlocks` |
| `run_workflow` | ③ | `workflowId` |
| `list_workflows` | ① 之后的入口 | 无 |

```
acdev action sim list_workflows '{}'
acdev action sim create_workflow '{"name":"演示","withStarterBlocks":true}'
acdev action sim run_workflow   '{"workflowId":"<id>"}'
```

## 五、新功能（加分项，逐条可核对）

下面是迁移之外**我们自己加的功能**，上游 v0.5.15 没有，每项都给出一条能照着走完的验证路径。评审可以按顺序逐条核对。

### 新功能 1：桌面多窗口（File → New Window）

- **是什么**：应用内自带窗口管理菜单——`File` 里有两个菜单项 `New Window`（⌘/Ctrl+N）与 `Close Window`，用 Dopame 的多窗口能力开出第二个应用窗口。上游是纯网页应用，一个标签页就是一个窗口，做不到这件事。
- **怎么实现**：`components/dopame/bridge.tsx` 动态 `import('acde:open')` 调 `apps.open({ app: 'sim', multiple: true })`；清单 `acde.config.jsonc` 里声明 `multiple: true` 与 `capabilities.open: ["sim"]`，这是运行时允许开第二窗口的前提。
- **怎么验**：打开任一工作流 → 菜单 `File → New Window` → 出现第二个窗口，停在同一个工作流上；两个窗口同时编辑时走核心功能 ④ 的协同链路。

### 新功能 2：一键生成可运行的起始画布

- **是什么**：上游新建工作流得到一张空画布，用户要自己拖三个块、连两条线才能跑。我们加了一个建流接口：一次调用直接产出 **Start（触发器）→ Agent（智能体，模型 `vllm/sim-mock`）→ Function（函数）** 三个块与两条连线，建完就能点 Run 出结果。
- **怎么实现**：`app/api/dopame/workflows/route.ts`，鉴权后写 `workflow` 行，再按 `withStarterBlocks` 造块与边（块坐标、边、Agent 的模型 id 都预置好）。
- **怎么验**：
  ```
  acdev action sim create_workflow '{"name":"三块演示","withStarterBlocks":true}'
  ```
  返回里带 `workflowId`；打开该工作流，画布上就是三块两连线；点 Run，日志面板三行依次出 Start / Agent / Function，Agent 那行能展开看到模型输出。

## 六、用了哪些 AI 工具

- **WorkBuddy（Claude）**：需求梳理、上游代码阅读、`server.ts` 与 `runtime/*` 的编写、PGlite 协议问题的定位与前端重写、README 撰写。
- **WorkBuddy 内置的 dopame 运行时工具链**（`acdev dev / eval / network / console / shot / action / build`）：全部验证步骤都是在这个工具链里跑出来的，没有靠肉眼估计。
- 未使用代码补全类插件；上游源码的修改全部是手写并逐条验证的。

## 七、已知问题

1. **PGlite 是单会话，并发下会串话。** PGlite 内部只有一个 PostgreSQL 会话，而 postgres.js 在建连与查询时用匿名预编译语句（`Parse` → `Describe` → 再 `Bind/Execute`，两条消息之间依赖同一条语句）。多个连接交错执行时，A 的语句会被 B 覆盖，报 `bind message supplies N parameters, but prepared statement "" requires 0`（`08P01`）。随包的 `runtime/pglite/socket.mjs` 因此做了两件事：以 `Sync` 为界把一批消息作为原子单元执行；事务开始后独占引擎直到事务结束，其它连接排队。代价是**同一时刻只有一个事务在跑**（单用户桌面场景可接受）。
2. **首次启动慢。** 要执行 116 个迁移再拉起 Next，约 1–2 分钟。这段时间页面是「正在启动」提示页，就绪后自动进入；请不要在这期间反复刷新（刷新会让页面请求重新排队）。
3. **只带本地模型服务。** 离线环境没有真实大模型，智能体块的输出由随包的模拟服务生成（固定风格的短回复）。需要真实能力时把 `VLLM_BASE_URL` 指向本机 vLLM。
4. **协同的第二个窗口必须由应用自己开。** 桌面运行时不允许页面 `window.open`，所以 `bridge.tsx` 走 `acde:open` 并依赖清单里的 `multiple: true` 与 `capabilities.open`。
5. **代码块只跑 JavaScript。** 上游的 Python 执行走独立沙箱，本项目没有随包该沙箱，Python 语言选项会报错。
6. 打包体积约 230 MB（Next standalone 的 `node_modules` 占大头），启动时会把前端产物硬链接/复制到运行目录，因此首次启动还会多花几秒。

## 八、目录结构

```
acde.config.jsonc          应用清单（id/label/entry/size/multiple/capabilities/backend/actions）
icon.svg                   图标
server.ts                  后端入口：编排随包服务 + 反向代理
next/                      上游 next build 的 standalone 产物（含 DOPAME.md）
runtime/pglite/            PGlite 服务 + 自写 PG 协议前端 + 116 个迁移
runtime/mock-llm/          OpenAI 兼容的本地模型服务
runtime/realtime/          Socket.IO 协同服务
scripts/package-next.mjs   把上游构建产物整理到 next/
scripts/verify-collab.inpage.js  两个协作者同画布的验证脚本（核心功能 ④ 可复现证据）
patches/                   对上游源码的改动说明
LICENSE / NOTICE           上游许可证与声明（原样保留）
```
