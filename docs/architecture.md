# 总体架构

> 状态：M1 服务端核心、M2 前端核心与 M3（插件服务端与浏览器中的插件界面）已实现，M4 的会议与讨论板面板尚未实现。本文描述完整架构；当前可用接口、前端结构与验收映射见 [development.md](development.md)。

pi-pane 是 pi 的轻量 Web 界面。服务端为每个打开的主会话拉起一个 `pi --mode rpc` 子进程，把聊天流转发给浏览器；子代理、会议等功能由插件通过通用接口显示，pi-pane 本身不实现这些业务。

插件接口和 pane 协议以 [plugin-api.md](plugin-api.md) 为准，图片占位符见 [image-placeholders.md](image-placeholders.md)。pi-pane 不依赖 pi-agora；agora 如何映射到插件接口见 pi-agora 仓库的 `docs/integration.md`。

## 设计约束

- **基座是 pi**（`@earendil-works/pi-coding-agent` 1.5.0 及以上的正式版），不重写 Agent 运行时、Provider、压缩。
- **每个主会话一个 `pi --mode rpc` 子进程**。一个会话的工具卡死或崩溃只影响它自己。只实现这一种会话驱动，保留 `SessionDriver` 接口。
- **界面只是界面**：pi-pane 不认识“子代理”“会议”，只提供会话树、面板、动作、表单、通知这些通用接口。
- **轻量**：前端打包目标 300 KiB（gzip，不含图片资源）以内；不做终端、Git、文件编辑器等功能（见“明确不做”）。
- **只在本机使用**：只监听 `127.0.0.1`。
- **三平台**：Windows、macOS、Linux 同时支持。和平台有关的部分放在共享包 `pi-hostkit` 里（见“平台支持”）。

## pi 版本与定位

- 支持的 pi 版本没有上限：不低于 1.5.0 的正式版都能运行，再分“已测过”和“未测过”。低于 1.5.0、预发布版和版本号解析不了的 pi 不支持，判断由 hostkit 的 `locatePi` 给出（`supported` 与 `unsupportedReason`）。本文中“依据”指向的文件以 1.5.0 为准，路径相对于 pi 的包目录；之后版本行为不同的地方在相应位置注明。
- 已测名单是 `packages/server/pi-versions.json`，格式为 `{ "tested": { "1.5": "1.5.0", ... } }`：键是次版本线，值是在三平台 CI 上实际通过的确切版本（只写 `x.y.z`），同一次版本线上的补丁版本都算已测过。判断是否已测过时，版本号按 SemVer 2.0.0 解析（是否受支持仍由 hostkit 判断），带构建元数据的正式版（如 `1.7.0+build.5`）按它的次版本线判断，预发布版不算已测过。服务端启动时读这个文件（`packages/server/src/pi-version.ts`），CI 读同一个文件，见 [development.md 的“CI 与平台边界”](development.md#ci-与平台边界)。
- pi 未测过时 pi-pane 照常运行，终端打一行警告，浏览器顶部显示一条常驻横幅，写明 pi 版本和“未测过”。横幅的 `source` 为 `pane`（插件 id 的保留名）、`id` 为 `pi-version`，经连接和重连时的 `banners` 帧送到浏览器，内容变化时推 `banner` 帧，界面上的来源标为 pi-pane。插件横幅多时它也不被折叠（见 [plugin-api.md 的“横幅”](plugin-api.md#横幅)）。它不持久化，每次启动按当时的 pi 重新判断。
- 未测过时还调用 hostkit 的 `checkPiRules`，用 hostkit 的差分测试向量当场比对这个 pi 的路径规则和参数解析。核对可能要等子进程，所以在 `locatePi` 之后放到后台进行，不推迟取实例锁、恢复会话和监听端口。核对结束前，横幅和终端警告写明正在核对；结束后服务端替换横幅，推给已登录的浏览器。结果不是 `ok`（`mismatch` 或 `unverifiable`，核对抛错也按 `unverifiable` 处理）时，横幅标题加上一句“会话写锁依赖的参数解析可能和这个版本的 pi 不一致”，展开后列出前 5 项不一致的内容，终端补打一行同样内容的警告。pi-pane 不因此拒绝运行。已测过的版本不做这项核对。启动在核对开始后失败（如实例锁已被占用）时，hostkit 没有取消核对的接口，核对在后台跑完，结果直接丢弃；服务端关闭后才结束的核对也不再更新横幅。
- 定位用 hostkit 的 `locatePi`：先看 `~/.pi/pane/config.json` 的 `piPath`（pi 包目录或 `cli.js` 的路径），再看 pi 官方安装脚本（`install.sh`、`install.ps1`）的安装目录（默认 `~/.pi/agent/install`，由其中的 `current-version` 指定当前版本），最后看全局 npm 根目录（`npm root -g`）下的 `@earendil-works/pi-coding-agent`。查找顺序、版本检查和 Windows 上调用 `npm` 的方式以 [pi-hostkit 设计文档的“定位 pi”](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md#定位-pi)为准。
- 入口是 `package.json` 的 `bin.pi`（1.5.x 到 1.10.x 中为 `dist/bundle/cli.js`）。pi 不支持或找不到 pi 时，pi-pane 拒绝启动，在终端说明原因（版本过低、预发布版或无法识别的版本号）。
- pi 1.5.0 到 1.10.0 都要求 Node.js 22.19 及以上（`package.json` 的 `engines`），pi-pane 自己要求 Node.js 24 及以上，用同一个 Node.js（`process.execPath`）运行 pi。

## 组件

```text
浏览器（web）
   │ HTTP 命令 + 一条 WebSocket（只连 http://127.0.0.1:<port>）
   ▼
pi-pane 服务端（server）
 ├─ 请求来源校验、静态文件、WebSocket 事件分发
 ├─ 会话托管：SessionDriver（每个主会话一个 pi RPC 子进程）
 │    └─ 子进程里加载用户自己的 pi 扩展 + pane-bridge 扩展
 ├─ 只读会话读取：不拉起进程，直接解析会话文件
 ├─ 扩展 UI 适配：pi 原生 select/confirm/input/editor 等 → 浏览器
 ├─ 附件与图片缓存
 └─ 插件宿主（M3）：加载可信的服务端插件（如 pi-agora 的 pane 插件）
```

| 包 | 职责 |
| --- | --- |
| `packages/server` | 服务端：会话托管、RPC 驱动、只读解析、请求来源校验、WebSocket、附件；插件宿主属于 M3 |
| `packages/web` | Vite + Preact 前端：会话树（主会话与插件节点）、聊天视图、输入框与图片占位符、斜杠命令、扩展对话框、模型与思考级别；插件的会话视图、面板、待处理区、横幅与通知 |
| `packages/bridge-extension` | 加载进每个主会话的 pi 扩展（pane-bridge），见“pane-bridge” |
| `packages/plugin-api` | `@pi-pane/plugin-api`：插件接口和 pane 协议当前版本（v2）的 TypeScript 类型，按 [plugin-api.md](plugin-api.md) 导出；插件把它作为 peer 依赖 |
| `pi-hostkit`（外部依赖） | 平台相关的共享实现，见“平台支持” |

前端使用 Vite + Preact，以控制打包体积；模块职责与运行时约束见 [development.md 的“前端结构”](development.md#前端结构)。

## 平台支持

pi-pane 和 pi-agora 的核心都依赖共享包 [pi-hostkit](https://github.com/PosvdM/pi-hostkit)（独立仓库，两者互不依赖）。**它的权威定义是 pi-hostkit 仓库的 [`docs/design.md`](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md)**，本文只说明 pi-pane 用到哪些部分：

| hostkit 功能 | pi-pane 中的用途 |
| --- | --- |
| RPC JSONL 传输 | 读写 pi 子进程的 stdin/stdout，按 LF 切分，不用 Node.js `readline`（依据：pi `docs/rpc.md` 的“Framing”） |
| 进程树终止 | 关闭会话、空闲回收、pi-pane 退出时终止 pi 及其后代进程，流程按 [pi-hostkit 设计文档的“进程树终止”](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md#进程树终止)执行，pi-pane 不另写 |
| 单实例锁 | 同一个 `PI_PANE_HOME` 只运行一个 pi-pane 服务端 |
| 会话写锁 | 同一会话文件同时只有一个托管写者，与 pi-agora 共用同一协议，见“会话写锁” |
| 目录权限 | `~/.pi/pane/plugins/<id>/` 等目录只允许当前用户访问 |
| 路径规范化 | 工作目录和会话文件路径的比较、分组、哈希 |
| 进程身份记录 | 记录托管进程的 PID、创建时间等，防止 PID 复用时误杀 |

## 会话托管

### 拉起

服务端用 pi-hostkit 的 `spawnWriter` 拉起 pi：以 `process.execPath` 经启动门闩运行 pi 的 JS 入口，不经 shell；pi 的进程身份写入会话写锁的共享记录后才加载（见 [pi-hostkit 设计文档的“启动门闩”](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md#启动门闩)）。pi 的参数如下：

```text
node <pi>/dist/bundle/cli.js --mode rpc
  --session <sessionFile>          # 绝对路径：已有会话，或 pi-pane 预先分配的新会话路径
  -e <pane-bridge 扩展路径>
```

- 始终带 `--session <路径>`，不让 pi 自己选文件名：pi-pane 必须在 pi 打开会话文件之前持有它的写锁（见“会话写锁”）。路径必须是不依赖 pi 环境的绝对路径（不用 `~` 或相对路径），`spawnWriter` 按 pi 的参数规则核对它就是持锁的文件（见 pi-hostkit 设计文档的[“取得锁之后”](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md#取得锁之后)）。
- **新建会话**：按 pi-hostkit 设计文档[“取得锁的时机”](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md#取得锁的时机)的情况 ②，pi-pane 在会话目录下预先分配一个新文件路径，取得该路径的写锁后以 `--session <该路径>` 拉起；文件不存在时 pi 新建会话并沿用这个路径。不用 `--session-id` 或不带 `--session` 让 pi 自己生成路径。
- **Fork 为新会话**（从只读视图）：P0 实测发现 pi 的 `SessionManager.forkFrom()` 会在源文件无尾换行或尾部截断时修改源文件（末尾追加换行，并将截断行永久留在文件中间），违背对源文件的只读承诺。因此只读查看要 fork 时，pi-pane 先将源文件复制到临时目录，再在进程内对临时副本调用 `SessionManager.forkFrom(副本, cwd, sessionDir)` 生成新文件。`forkFrom()` 把传入的路径写进新文件会话头的 `parentSession`，会话列表读取这个字段（依据：`dist/core/session-manager.js` 的 `forkFrom()` 与会话列表读取）；所以在取得新文件的写锁并拉起 pi 之前，将新文件会话头的 `parentSession` 修正为规范化后的原始源文件路径；只修改新生成的文件，原始源文件保持只读。随后取得新文件的写锁，以 `--session <新文件>` 拉起，并清理临时副本。这是 pi-hostkit 设计文档[“取得锁的时机”](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md#取得锁的时机)的情况 ⑤（先写后锁），取锁失败时不拉起并告诉用户。不用 `--fork` 参数。M1 自动测试验证源文件字节不变，且新会话的父路径指向真实源文件。

- **不加 `-ne`**：主会话加载用户自己配置的 pi 扩展、技能、MCP，和在终端里运行 pi 一样。pi-agora 的扩展也是这样进入主会话的。
- **不加 `--approve`**：项目资源是否加载按用户的信任决定，见“项目信任”。
- `cwd` 作为 spawn 参数传入；Windows 上 `windowsHide: true`；进程组和进程树的设置按 hostkit 的进程树终止要求。
- 拉起后调用 RPC `get_state` 取 `sessionId`、`sessionFile`、模型和 thinking，再调用 `get_entries` 建立会话模型（依据：pi `docs/rpc-commands.md`）。
- 不使用 pi 导出的 `RpcClient`：它的公开声明里没有回应扩展 UI 请求的接口（依据：`dist/modes/rpc/rpc-client.d.ts`），pi-pane 用 hostkit 的 JSONL 传输自己实现。

### 会话列表

会话列表直接读 pi 的会话存储，pi-pane 不复制会话数据，终端里创建的会话也能在列表里打开。

侧栏的会话列表就是主会话树（`source = "pane"`），与插件的树一起由服务端推送驱动（`packages/web/src/lib/tree.ts`）：

- 浏览器在每次 WebSocket 建立后取主会话树和各插件树的快照，再从快照游标订阅变更；断线重连时按游标续订，游标过期时服务端推 `reset`，浏览器重取快照。
- 服务端的会话目录（`session-catalog.ts`）在读取存储目录、登记会话的状态、名称或条目变化时通知主会话树，主会话树向订阅的浏览器推送节点的增删改。所以终端以外的变化（另一个标签页新建会话、插件保活、后台会话结束）不依赖当前打开的会话也会出现在侧栏。
- 主会话树的会话节点附带 `paneSession`（`web-api.ts` 的 `PaneSessionNodeInfo`）：会话文件、目录、内容修改时间、是否已写入存储、是否没有标题。侧栏只显示已写入存储、已有消息或当前打开的会话，尚未写入的空会话不占位置。新会话写入首条消息后，节点的消息数变化随即推送。
- 终端里新建的会话要等下一次读取存储目录才出现：侧栏的刷新按钮、取主会话树快照和 `GET /api/sessions` 都会重新读取。
- 重叠的存储目录读取可能逆序完成，服务端只提交比已提交读取更晚发起的结果，较早的读取不会回退名称、消息数和时间（#18）。

前端的 `GET /api/sessions`（`PaneSessionList`）、插件的 `MainSessionsApi` 与主会话树使用同一份会话目录（`packages/server/src/session-catalog.ts`）：每次读取存储目录后，把每一行转换为只含所需字段的 `StoredSession`，已在服务端登记的会话再叠加实时状态。两处取值相同的字段如下。

| 字段 | 来源 | `PaneSessionListItem` | `MainSessionInfo` 与树节点 |
| --- | --- | --- | --- |
| 名称 | 登记会话已读到名称时用实时名称，否则用存储目录；都按 `normalizeSessionName` 去除两端空白，空值视为未设置 | `name`，未设置时省略 | 标题优先使用名称 |
| 首条文本标题 | 登记会话已读到名称时取模型条目中的首条用户文本，否则用存储目录的 `firstUserText`；按 `titleFromText` 生成短标题（见表后说明） | `title`，生成结果为空时为空字符串，由前端显示占位文字 | 没有名称时的标题，生成结果为空时回退为会话 id |
| 消息数 | 登记会话为模型中 `message` 条目数（与 pi 目录的计数规则相同），否则用存储目录 | `messageCount` | `messageCount` |
| 托管 | 登记会话是否有 pi 进程（写者句柄存在，包括启动和停止过程中） | `hosted` | `hosted`；`availability` 为 `online` 或 `archived` |
| 状态 | 登记会话的模型状态 | `status`，未登记时省略 | `status`，未登记时为 `idle` |
| 文件与目录 | 登记会话的当前文件和 `cwd`，否则用存储目录 | `sessionFile`、`cwd` | `sessionFile`、`cwd` |
| 修改时间 | 存储目录的时间与登记会话最后一个带时间戳条目的时间中较新的；都没有时为登记时间 | `modifiedAt`（只用存储目录） | 节点 `paneSession.modifiedAt`，`sortKey` 按它从新到旧排列 |

首条文本标题由 `session-title.ts` 的 `titleFromText` 生成：去掉图片标签 `[Image #n]`，取第一个非空行，连续空白压成一个空格，超过 40 个 Unicode 字符时截断并加“…”（按码点计，不拆开代理对）。只发了图片等情况下结果为空，侧栏显示“（空会话）”，会话视图的标题栏显示“新会话”。会话视图的标题栏与侧栏同一来源：优先取主会话树中该会话的节点（名称或首条文本变化时随树更新），树中还没有该节点时取快照视图的 `title`（服务端按同一份会话目录和同一规则生成，与快照只带最后一页条目无关）。生成标题只影响显示，不改写 pi 的会话文件；会话有名称时直接用名称。

两处有意保留的差异：

- **时间：** 修改时间只随会话内容变化，侧栏按它排序，打开或订阅会话不会改变侧栏顺序。树的 `lastActivityAt` 取存储目录时间与登记会话最近活动时间（收到事件、订阅、保活变化）中较新的值，用于选出快照中的热节点。`createdAt` 与 `parentSessionFile` 只在列表中提供。
- **范围：** 列表按存储目录中的文件逐个列出，登记会话按 `fileKey` 匹配，尚未写入存储的新会话不出现。树和 `MainSessionsApi.get` 按会话 id 合并，包含尚未写入存储的登记会话，插件可以在首次写入前取得并保活它。

快照视图（`GET /api/sessions/:id/snapshot`）的 `title` 是会话名称，没有名称时是首条文本标题，两者都为空时为空字符串，取值与上表的名称和首条文本标题相同，只读打开、没有运行态 `state` 时也带名称。快照视图的 `hosted` 表示写者是否接受输入，决定输入框能否发送，与列表的托管含义不同。列表不下发 `allMessagesText` 等消息全文。

- 存储位置按 pi 的规则确定（依据：pi `docs/sessions.md`、`docs/settings.md`）：环境变量 `PI_CODING_AGENT_SESSION_DIR` 优先，其次是项目 `.pi/settings.json` 和 agent 目录（默认 `~/.pi/agent`，可由 `PI_CODING_AGENT_DIR` 覆盖）下 `settings.json` 的 `sessionDir`，项目设置覆盖全局设置。相对路径按会话的 `cwd` 解析；`~`、`~/`、`file://` URL 和 Windows 上的 `/c/...` 写法按 pi 的 `normalizePath` 展开（`store.ts` 的 `expandPiPath()`）。
- 这些规则按 pi 子进程的环境和工作目录计算，传给 pi 的 `--session-dir` 与终端 pi 在同一 `cwd` 下的取值相同：
  - 主目录（默认 agent 目录和 `~` 的展开）与 pi 子进程里的 `os.homedir()` 相同（`store.ts` 的 `piHomeDir()`）：Windows 上取 `USERPROFILE`，其他平台取 `HOME`，变量存在就用它的值，其他平台上空字符串也照用。传给 pi 的环境里没有这个变量时，其他平台取系统账号记录的主目录（`os.userInfo().homedir`）；Windows 上 Node 拉起子进程时从 pi-pane 进程补入 `USERPROFILE`，所以取 pi-pane 进程的主目录。`PI_CODING_AGENT_DIR` 为空时按未设置处理。
  - 环境变量或设置里的会话目录展开后为空字符串时（例如 `HOME` 为空时的 `~`），与 pi 一样按未配置处理，使用默认目录；环境变量非空时不再读设置。
  - `PI_CODING_AGENT_DIR` 是相对路径时，pi 按自己的工作目录解析，pi-pane 同样按会话的 `cwd` 解析（`PiStore.agentDirFor(cwd)`），用它读取全局设置和计算默认会话目录。不针对某个项目的列表根目录按 pi-pane 进程的工作目录解析。
  - 设置文件按 pi 的 `SettingsManager` 读取：不存在或为零字节时是空设置；读取或解析出错、内容不是对象时只舍弃出错的那一层并打印警告，列表和打开请求不因此失败。合并时只跳过项目设置里没有写的 `sessionDir`；写成 `null` 或空字符串也覆盖全局设置，结果是使用默认目录。
  - 不用 pi 导出的 `SettingsManager.create()` 读取：它读取已有的设置文件时加锁文件。
- 都没有配置时，与 pi 一样按 `cwd` 分目录：`<agent 目录>/sessions/--<编码后的 cwd>--/`，编码去掉开头的一个路径分隔符，再把 `/`、`\`、`:` 换成 `-`，例如 `D:\Harness\Pi` 对应 `--D--Harness-Pi--`。pi 没有从包入口导出这个规则，`store.ts` 的 `defaultSessionDir()` 按 pi `dist/core/session-manager.js` 的 `getDefaultSessionDirPath()` 实现（1.5.0–1.10.0 相同），`test/session-dir.test.mjs` 用 pi CLI 新建会话对照，pi 改变规则时该测试失败。
- 新建会话、fork 和拉起 pi 时传给 `--session-dir` 的都是 `PiStore.sessionDir(cwd)` 的结果，终端 pi 在同一 `cwd` 下的 `/resume`、`--continue` 能找到 pi-pane 建的会话，pi 内的 `/new` 也写入同一目录。
- 扩展用 `ctx.switchSession()` 在进程内切换会话后，pi 自己确定的新建目录与上一条规则不同：1.5–1.7 用目标会话文件所在的目录，1.8 起（已核对到 1.10.0）沿用切换前会话的自定义目录（依据：`dist/core/agent-session-runtime.js` 的 `switchSession()`、`dist/core/session-manager.js` 的 `SessionManager.open()`），切到另一项目后 `/new`、fork、clone 会把会话写进源项目的目录。因此每次 `bridgeReady` 时，driver 按会话当前的 `cwd` 计算 `PiStore.sessionDir(cwd)`（`DriverOptions.sessionDirFor`）并随回应返回，pane-bridge 在 `session_start` 处理器结束前覆盖当前会话管理器实例的 `getSessionDir()` 和 1.8 起的 `getCustomSessionDir()`（`packages/bridge-extension/src/session-dir.ts`）。pi 的运行时只通过这两个公开方法读取新建目录，覆盖后各版本的新会话都写入 `PiStore.sessionDir(cwd)`。`test/session-dir.test.mjs` 覆盖跨项目切换后的 `/new` 和列表。
- 列表读取根目录（未配置时为 `<agent 目录>/sessions/`）本身和它的各个子目录，直接放在根目录里的会话文件也能列出和打开，托管时继续写原文件，pi-pane 不移动它们。
- 项目的 `.pi/settings.json` 中的 `sessionDir` pi 在信任判断之前就读取（依据：pi `docs/configuration.md`）。pi-pane 对已知的项目目录（打开过或新建过会话的 `cwd`，以及托管的 pi 在进程内切换会话后所在的 `cwd`）另外读取这个设置，把那里的会话一并列出。已知项目写在 `state.json` 的 `knownProjects`，重启后保留；某次写入失败时，项目先留在内存中的登记里，下一次重绑定或打开项目时再写。
  - 打开项目时登记 `cwd` 的真实路径。进程内切换后按 pi 报告的 `cwd` 原样登记，不解引用，也不与已知项目比较真实路径：pi 按未解引用的 `cwd` 筛选专用目录里的会话，目录别名（符号链接、Windows 目录联接）要单独登记，会话头写着别名的会话才能列出；已知项目所在的盘符可能已卸载，重绑定时不访问它们。同一目录按真实路径和别名各登记一次时，`PiStore.list()` 按会话文件的 `fileKey` 去重，同一个文件只列一次。
- 用 pi 导出的 `SessionManager.listAll(sessionDir)` / `SessionManager.list(cwd, sessionDir)` 读取列表（依据：`dist/core/session-manager.d.ts`）。
- 名称从会话元数据读取；托管期间收到 `session_info_changed` 时先更新名称，再通知插件上下文和主会话树。打开、只读刷新、重绑定和在线事件统一去除名称两端空白，并将空值归一化为未设置。名称缓存与普通 RPC 状态对象相互独立，名称刷新不改写该对象，状态查询也不会覆盖较新的名称；只读文件监视同样刷新名称。名称被清空后，标题按上文的首条文本标题规则由首条文本用户消息生成，文本块以空格连接；生成结果为空时插件协议使用会话 id，前端列表使用空字符串。目录、只读、托管记录和前端列表共用 `session-title.ts` 的名称与标题规则。
- `PiStore.list()` 保留 pi 的原目录字段，并提供去除无消息占位语义的 `firstUserText`。占位字面量也可能是真实用户输入，适配层只在歧义时只读复核首条文本，不能按字面量一律删除。
- 按项目（工作目录）分组；每个会话显示名称、最后修改时间、消息数。默认只显示托管中、浏览器里打开着、最近 7 天活动过的会话，其余折叠进各项目下的“历史”，展开时分页加载（与 [plugin-api.md](plugin-api.md#按需加载) 的按需加载规则相同）。
- 插件节点挂在主会话或项目分组下时显示为它的子节点，与主会话一起按 `sortKey` 统一排序；主会话或项目分组是否可展开、“历史（N）”的数目按各插件快照的 `foreignChildCounts` 相加。所属主会话不在主会话树中的插件节点归入“未归属”，其中冷节点的“历史”与普通父节点同一规则（分页游标优先）。插件没有父节点的根节点按插件分组，组名为插件的 `displayName`。

### 只读查看历史会话

打开没有托管的会话时不拉起进程。异步解析、锁探测和 mtime 读取结束后，在登记前重新检查同路径记录和会话 ID；并发打开同一路径时复用已登记的记录，不能覆盖其托管写者：

- 服务端自己只读解析会话 JSONL，旧版本格式（v1、v2）在内存里迁移到 v3，不改写文件。不能用 `SessionManager.open()`：它在文件为空或需要迁移时会调用 `_rewriteFile()` 改写文件（依据：`dist/core/session-manager.js` 第 666–727 行）。
- v2/v3 条目 id 来自文件，具有稳定性；v1 在解析/迁移时派生的 id 不可作为跨进程或迁移前后的持久键（见 [plugin-api.md](plugin-api.md#三种投影)）。
- 末尾未完成的截断行，以及 pi 补换行后留在文件中间的不完整行，跳过并记录诊断，不因此判为文件损坏。在线与离线的叶子计算采用统一规则；P0 的一致性结论限于文件重新打开语义，不保证运行中导航后尚未追加条目时两者叶子相同。
- 只读视图监视文件的修改时间，变化时发 `resync` 重新解析。异步读取提交前核对文件映射、模型及 epoch、启动归属，并确认仍未托管且未关闭；跨越启动或切换的旧读取不能重置新绑定的模型。
- 用户第一次在只读视图里发送消息时，服务端按“会话写锁”的规则拉起进程，之后转为托管会话。

### 会话写锁

写锁的协议、共享记录 `SessionLockRecord`、取得和释放的时机、取得锁之后的遗留写者清理**以 [pi-hostkit 设计文档的“会话写锁”](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md#会话写锁)为准**，本文不重复定义。pi-agora daemon 使用同一协议，所以两者不会同时托管一个会话文件。

- pi-pane 使用 hostkit 规定的共享目录 `~/.pi/hostkit/locks/`（三个平台相同；Windows 上锁本身是命名 mutex，目录里只有记录），不在自己的数据目录里另存锁状态。
- pi-pane 在以下位置调用写锁（编号对应 pi-hostkit 设计文档[“取得锁的时机”](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md#取得锁的时机)表中的情况）：

| 场景 | hostkit 情况 | pi-pane 的做法 |
| --- | --- | --- |
| 打开已有会话 | ① | 拉起 pi 之前取得写锁 |
| 新建会话 | ② | 预先分配路径、取得写锁后以 `--session <路径>` 拉起（见“拉起”） |
| 从只读视图 Fork | ⑤ | 在 pi-pane 进程里对临时副本调用 `forkFrom()` 创建新文件、修正新文件的 `parentSession` 后取得写锁，再拉起（见“拉起”） |
| 进程内切换到已有会话 | ③ | 见“会话切换” |
| 进程内 new、fork、clone | ④ | 见“会话切换” |
| 关闭、回收 | — | 确认 pi 进程树已退出后释放 |
| 取得锁之后 | — | 首次拉起和目标切换共用恢复检查：按 hostkit 清理遗留 pi，再检查每份 StopReport，报告不完整时不登记新 writer |

- 恢复失败、抛错或报告含失败的 snapshot/verify、无法确认的残留时，不登记新 writer。错误、旧记录及报告保存在 pane 数据目录的 `recovery/<会话路径哈希>.json`；该文件同时是持久隔离标记，阻止首次拉起和目标切换，重启服务端也不自动清除，`assumeNoWriter` 不能绕过它。
- hostkit 恢复成功但 pane 拒绝报告时，pane 保留内核锁及旧 writer 身份，共享记录为 `stopping`，直到宿主退出。hostkit 的 `recoverPreviousWriter()` 返回 `failed` 或抛错时已经自行释放内核锁，pane 不声称仍持有该锁。此时共享记录未被恢复流程改写，仍保留旧写者；其他宿主虽然能取得内核锁，但必须自行执行 hostkit 恢复检查，不能直接调用 `spawnWriter()` 成为新写者。跨宿主保护依赖该恢复契约，pane 自己的隔离标记仅约束使用同一数据目录的 pane。

**维护者解除隔离**：

1. 停止使用该数据目录的 pane 服务，等待宿主退出，以释放可能保留的内核锁。不要在运行中的服务上直接删除隔离标记。
2. 从 `recovery/<会话路径哈希>.json` 读取 `sessionFile`、`previous.host.identity`、`previous.writer` 和 `reports`，保留诊断副本。对照 `~/.pi/hostkit/locks/` 中对应会话的共享记录，保存该记录和相关停止报告；诊断中的会话路径必须与要恢复的文件一致。
3. 独立核查旧宿主、writer 及报告中的残留进程：按 PID、创建时间、runId、instanceId 核对身份，检查报告覆盖范围内的进程树或容器，确认没有仍在写该文件的进程。仅凭 PID 不存在或根进程退出不足以解除隔离。若共享记录指向另一个活跃宿主，先与该宿主协调停止；身份或残留状态无法确认时保持隔离。
4. 确认所有相关写者已退出、保存诊断后，仅移除对应的 pane `recovery/<会话路径哈希>.json`。不要删除或伪造 hostkit 共享记录来跳过恢复检查。
5. 重启 pane，再次打开会话。首次发送仍执行正常的取锁与恢复检查；若再次隔离，保留新报告并继续核查，不使用强制忽略开关。
- 写锁被另一个托管写者持有时，会话以只读方式打开（`readonlyReason = "externalWriter"`），显示持有者（如“由 pi-agora 托管”），提供“Fork 为新会话”。
- 终端里直接运行的 pi 不参与写锁，pi-pane 无法确认它是否在写。打开会话前文件在最近 60 秒内被修改过时，pi-pane 提示“该会话可能正在别处运行”，提供“只读打开”和“Fork 为新会话”两个选项。强制与外部写者同时写入不支持。
- pi-pane 打开之后终端里才开始写同一文件的情况检测不到，列入剩余风险。

### 会话切换

托管中的 pi 进程可能被切换到别的会话文件：pi-pane 自己发出的 RPC `new_session`、`fork`、`clone`，或扩展命令调用的 `newSession`、`fork`、`switchSession`。pane-bridge 监听切换事件，经回连通道请服务端取锁并回报（依据：`dist/core/extensions/types.d.ts` 的 `SessionBeforeSwitchEvent`、`SessionShutdownEvent`、`SessionStartEvent`）。取锁时机按 pi-hostkit 设计文档[“取得锁的时机”](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md#取得锁的时机)的情况 ③ 和 ④。

**切换到已有会话（③）**：pi-pane 的斜杠命令不发 `switch_session`（`/resume` 打开 pi-pane 的会话列表，另起进程打开），所以这种切换只会由扩展命令发起。pane-bridge 在 `session_before_switch`（`reason: "resume"`，带 `targetSessionFile`）里同步请服务端取得目标文件的写锁；拿不到时返回 `{ cancel: true }`，切换不发生，浏览器收到通知“目标会话正被别处托管”。

**新建或分叉（④）**：新文件的路径由 pi 生成，最早在 `session_shutdown` 的 `targetSessionFile` 里出现，pane-bridge 这时请服务端取得新路径的锁；带叶子的 fork 和 clone 会先写出新文件再取锁。新文件名带新生成的会话 id，实际不会冲突，但仍要处理取锁失败：

- **pi-pane 自己发起**：斜杠命令 `/new`、`/fork`、`/clone` 走 RPC `new_session`、`fork`、`clone`，不经过扩展命令。发送前控制队列暂停向该进程发送其他输入，等切换结果出来后再恢复。
- **扩展命令发起**：pi-pane 事先不知道，只能在 `session_shutdown` 时取锁。
- **取锁失败**（两种发起方式相同）：服务端不再向该进程发送任何输入，在新会话的 `session_start` 之后按 hostkit 的流程停止该进程，把会话标为 `interrupted`，并提示用户“新会话的文件正被别处托管，已停止”。

**切换成功后**（收到新会话的 `session_start`，带 `previousSessionFile`）：

1. 服务端调用 `get_state` 取新的 `sessionId` 和 `sessionFile`，再用 `get_entries` 重建会话模型。目标已只读打开时，复用目标记录和模型，向已有订阅发 `resync`，保留订阅、客户端计数、保活及活动时间；进程事件、退出回调及活动控制队列随写者迁移到该目标记录，旧会话使用空队列。目标本身正在处理控制操作时拒绝重绑定并停止切换写者，避免两条控制队列并行驱动同一进程。
2. 控制队列等新的 pane-bridge 实例就绪后才恢复（见“会话替换后的重绑定”）。新会话节点变为托管中，进程的事件流更换 epoch；旧文件的写锁按 hostkit 在新会话的 `session_start` 之后释放；旧会话节点变为未托管，保留在树中，可以只读查看。
3. 正在查看旧会话的标签页收到 `pane_session_replaced`，显示“此会话的进程已切换到 <新会话>”和“打开新会话”按钮，然后转为只读视图。旧会话此后是普通的历史会话：快照不带切换信息，刷新或从侧栏重新打开时与其他未托管的会话一样，可以查看，发送时重新托管。发出这次请求的标签页按服务端记录的请求去向跟随新会话，见下文“请求的去向与跟随”。

**切换没有发生**（被扩展取消，没有等到新会话的 `session_start`，且 `get_state` 的 `sessionFile` 仍是旧文件）：服务端释放已取得的目标锁，恢复控制队列。RPC 已确认的控制结果与这一步清理分别处理；状态查询或释放失败时记录 `pane_diagnostic`，保留尚未释放的锁并停止写者，确认进程退出后才释放。清理故障不覆盖已确认的 RPC 响应，同一 requestId 仍返回真实控制结果。

`reason: "reload"` 不换会话文件，只更换 epoch 并重建模型。

**请求的去向与跟随**：一个控制请求最后落到哪个会话，以服务端的记录为准，浏览器不自行推断，也不把在途记录从一个会话搬到另一个会话。

- 服务端：控制请求的幂等记录（`control.ts` 的 `RequestLedger`）登记请求发往的会话，记录在请求结束后保留 24 小时；读去向与执行请求用同一个过期判断（`sweep`），过期的请求既不再去重，也不再报告去向。冷启动（会话没有写者时执行的任何控制命令，包括设置名称、压缩）和 `new_session`、`fork`、`clone` 执行期间，原会话记下这个请求（`sessions.ts` 中 `HostedSession.switching`），之后的重绑定把记录的去向改为切换到的会话（`retarget`）。同一请求引起多次切换时，去向随每次重绑定更新，最后是最终的会话。例如新建、还没有消息的会话直接执行 `/new`：先冷启动换成 pi 的会话 id，再切换到新会话。下列情况清除 `switching`：pi 拒绝或 RPC 失败、扩展取消了切换、写者退出、切换命令成功响应后 15 秒（`SWITCH_SETTLE_MS`）内没有重绑定。扩展自行引起的切换不对应任何请求。
- `GET /api/requests/:requestId` 返回 `PaneRequestLanding` `{sessionId, settled}`。`sessionId` 是请求最后落到的会话；`settled` 为 true 表示请求已结束，且没有会话还在等它引起的重绑定，此后去向不会再变。服务端没有这个请求的记录时（不是控制请求、没有收到、结束超过 24 小时，或服务端重启过）返回 `{sessionId: null, settled: true}`。这个接口与其他 `/api/*` 接口一样做请求来源校验（见“请求来源校验”），只返回这两个字段，不返回请求内容和结果。
- 浏览器只跟随本页发出的请求，跟随前核对导航代次（`switches.ts` 的 `Follower`）。规则是结构性的，不按请求类型列举：
  - 一个用户动作只用一个 `requestId`：输入框的一次提交（包括内置命令经 `slash`、`runCommand`、`control`，以及 `/quit` 的第一个关闭请求）发出的控制请求沿用在途记录的 `requestId`。用户确认后重发的请求内容不同，另用新 id，并另有自己的在途记录。
  - 本页在某个会话上发出的每个控制请求都登记。服务端给出的去向与页面因这个请求所在的会话（发起时是原会话，跟随后是跟随到的会话）不同就打开去向。哪些请求会冷启动、会切换会话，只由服务端判断。
  - 同一请求的去向查询各有编号，并各自记下发出时的导航代次：返回时导航代次已变，或已有更新的查询被采用，就丢弃这个结果。去向未定（`settled` 为 false，或查询失败、超过 10 秒未返回）时退避重查，间隔从 1 秒起每次加倍，最长 30 秒，直到去向已定、用户导航离开或登记被淘汰，不依赖替换事件一定送达。
  - `sessionStorage`（`pi-pane.switches`）中的登记只属于写入它的标签页，只用于请求结算前刷新页面的情况。每条带 tabId（`tab.ts`）、原会话、页面因这个请求所在的会话和写入时间。下列任一条件成立就删除：去向已定；超过 24 小时；不是本标签页写的（浏览器“复制标签页”会复制 `sessionStorage`，复制页取得新的 tabId）；页面打开的会话不是它记的所在会话（用户已导航离开，或刷新后不在这个会话上）。

| 情况 | 页面的做法 |
| --- | --- |
| 本页发出任一控制请求 | 在页面内存中记下 `requestId`、原会话和导航代次；在 `sessionStorage` 中记下 tabId、原会话、所在会话和时间 |
| 控制响应到达，成功或失败 | 查询去向，之后才判断结果是否属于用户正在看的视图。去向与所在会话不同时打开去向；去向未定时退避重查 |
| 正在看的会话收到 `pane_session_replaced` | 对本页在当前视图上、去向还没定的请求查询去向，同样跟随 |
| 去向查询返回 | 发出时的导航代次已变，或更新的查询已被采用：丢弃。否则按上面跟随；去向已定后删除 `sessionStorage` 中的登记，不再重查 |
| 用户在跟随前后手动打开别的会话 | 导航代次已变：迟到的响应、之后的替换事件和去向查询都不再带走页面；`sessionStorage` 中不在新会话上的登记删除，以后回到原会话也不复活 |
| 请求结算前刷新页面 | 打开会话时，本标签页记在这个会话上、未过期的登记查询去向并跟随；其他登记删除 |
| 复制标签页 | 复制来的登记 tabId 不同，删除，复制页不跟随 |
| 其他标签页或扩展引起的切换 | 不跟随，只显示横幅和“打开新会话” |
| 已经跟随过、用户从侧栏回到原会话或刷新后停在原会话 | 停在原会话，原会话照常可以发送 |

每次 `await` 之后都重新核对视图：控制请求、结算时的去向查询等异步步骤返回后，视图已不是原会话时不在当前视图弹窗或重发。

提交的内容在没有送达时放回去向会话，见“取回草稿的交付”。

### 项目信任

RPC 模式不显示 pi 内置的信任提示。启动阶段交给 `project_trust` 处理器的上下文也不是 RPC 的扩展 UI：非 interactive 模式下 `hasUI` 为 false，`ctx.ui.confirm` 直接返回 `false`，`select`/`input` 返回 `undefined`（依据：`dist/main.js` 第 599–629 行、`dist/cli/project-trust.js`）。所以信任询问不能走 `ctx.ui`。

pi 决定信任的顺序（依据：`dist/core/project-trust.js` 的 `resolveProjectTrusted`、`dist/core/extensions/runner.js` 第 109–136 行的 `emitProjectTrustEvent`）：

1. 命令行 `--approve`/`--no-approve`；
2. 目录里没有需要信任的项目资源时，返回 `ProjectTrustStore.get(cwd) ?? true`：已有保存决定时使用该决定（包括父目录继承的决定），否则视为信任；此分支不调用 `project_trust` 处理器；
3. 按扩展加载顺序调用 `project_trust` 处理器，第一个返回 `"yes"` 或 `"no"` 的生效，`"undecided"` 交给下一个；
4. `trust.json` 里保存的决定；
5. `defaultProjectTrust`：`"always"` 加载，`"never"` 不加载，`"ask"` 在 RPC 下因为没有 UI 而不加载。

**主方案：拉起前在浏览器询问**

- 拉起一个会话之前，服务端用 pi 导出的 `hasTrustRequiringProjectResources(cwd)` 和 `ProjectTrustStore`（依据：`dist/index.d.ts` 第 28 行）判断该目录是否有需要信任的资源、是否已有保存的决定。注意：没有资源的目录，如果 `trust.json` 里记的是 false，同样当作不信任。有资源且没有保存的决定时，浏览器显示“是否信任项目 <cwd>？”，选项为“信任”“不信任”和“记住此选择”。这一步发生在用户打开或新建会话的那个标签页里，用户一定在场。
- 决定不用 `--approve`/`--no-approve` 传给 pi：命令行覆盖对该进程内所有目录生效，进程内切换到别的项目时也会沿用。服务端把“目录 → `{ trusted, remember }`”放进 pane-bridge 的启动配置（随回连通道的兑换响应下发），比较路径前先做 `realpath`（例如 macOS 上系统临时目录 `event.cwd` 在 `/private/var` 与 `/var` 的符号链接差异）；pane-bridge 的 `project_trust` 处理器只对匹配的目录返回这个决定，返回值按 pi 的类型 `{ trusted: "yes" | "no" | "undecided", remember?: boolean }`（依据：`dist/core/extensions/types.d.ts` 第 558–562 行）；`remember: true` 时由 pi 写入 `trust.json`。
- 用户关闭询问框或没有作答时，处理器返回 `"undecided"`。回答或超时后向全部已连接的浏览器广播 `{type:"project_trust_resolved",id}`，关闭其他标签页的同一询问框。
- 同一 pi-pane 运行期间对同一目录的回答缓存在服务端内存里（未勾选“记住”时只对本次运行有效），重新拉起时不再询问。

**补充：进程内切换到新目录**

进程内切换会话进入一个新的工作目录时，pi 会再次触发 `project_trust`，而这个目录事先不知道。pane-bridge 的处理器经回连通道请服务端在浏览器询问。询问期间会话切换会被阻塞，最长会卡 60 秒（处理器超时）。因此 pane 必须提前预判信任状态、及时弹出询问，不能让用户干等；60 秒内没有回应、没有浏览器连接或回连不可用时返回 `"undecided"`。

**`"undecided"` 不等于不加载**

pane-bridge 返回 `"undecided"`，或它的决定被更早加载的扩展抢先，最终结果由上面顺序的其余步骤决定：其他处理器可能返回 `"yes"`，`trust.json` 里可能已有 yes，`defaultProjectTrust` 可能是 `"always"`，这些情况都会加载项目资源。所以 pi-pane 不推测结果：pane-bridge 在每次 `session_start` 时调用 `ctx.isProjectTrusted()`（依据：pi `docs/extensions.md`）把实际结果报给服务端，会话视图按实际结果显示“项目资源已加载”或“未加载”；与用户的选择不一致时加注“由其他扩展或已保存的设置决定”。

其他：

- 不对所有会话统一加 `--approve`。
- 页面上注明：信任只决定是否加载项目的设置和资源，`AGENTS.md` 等上下文文件不受信任控制，始终加载（依据：pi `docs/security.md`）。
- P0 验证结论：`ProjectTrustStore` 预判、pane-bridge 处理器及 `isProjectTrusted()` 的实测结果完全一致。没有资源的目录在 `trust.json` 记为 false 时同样不加载资源；切换会话时路径两端需 realpath 匹配。

### 停止与控制队列

每个托管会话的普通控制操作串行执行，包括发送、切换模型和斜杠命令。`stop`、`close`、`restart` 使用停止优先通道，不等待队首 RPC 的 Promise；同一会话同时只执行一个停止类操作。

两个条件检查各管一件事：

- **epoch**：隔离进程和会话的替换。浏览器的会话命令都带上它看到的 `expectedEpoch`（会话游标的 epoch）。进程重启、切换会话，或只读文件变化触发模型重建后 epoch 不同，服务端拒绝命令（HTTP 409 `epochChanged`），浏览器重新取快照并提示用户，避免按过期状态发送命令。
- **控制状态 revision**：隔离同一会话内状态的变化。服务端为每个托管会话维护控制状态（运行阶段 `idle`/`running`/`compacting`/`stopping`、模型、thinking 级别），任一项变化时 `controlRevision` 加 1；它出现在快照和每条 `pane_status` 事件里。

| 命令 | 必须带 | 冲突（409 `revisionChanged`）后的处理 |
| --- | --- | --- |
| 发送（`prompt`/`steer`/`follow_up`） | `expectedEpoch`、`expectedRevision` | 用哪个 RPC 命令取决于用户看到的运行状态。浏览器重新读取状态：会话已开始运行时让用户选择“追加（steer）”“排队（follow-up）”或“取消”；已经停下时询问是否作为新消息发送。草稿先放回输入框（见下文“取回草稿的交付”），不自动重发；用户确认后按所选方式重新提交输入框内容 |
| 停止 | `expectedEpoch`、`expectedRevision` | 用户看到的那次运行已结束或已在停止时不重复执行，显示当前状态 |
| 关闭会话 | `expectedEpoch`、`expectedRevision` | 重新显示当前状态和 hold 原因，请用户再次确认 |
| 切换模型、thinking | `expectedEpoch`、`expectedRevision` | 另一个标签页刚改过时显示新值，由用户决定是否覆盖 |
| `/compact`、`/new`、`/fork`、`/clone`、`/name`、`/export` | `expectedEpoch`、`expectedRevision` | 重新读取状态后由用户重新发起 |
| 回应扩展 UI 对话框 | `expectedEpoch` | 以对话框的请求 id 为准，已回应或已超时的返回“已处理” |

普通操作在控制队列中执行前比较条件。停止类操作也先检查 epoch、revision 和关闭确认，再取消尚未执行的排队操作（`controlPreempted`）；启动中的操作收到取消信号，迟到的进程在发送输入前被停止。已发送的 RPC 不伪造取消结果，仍记录真实响应；进程停止而未收到响应，或停止失败后主动终结本地等待时，记为 `rpcResultUnknown`。
- **准入上限**：每会话最多排队 64 项，超过时返回 HTTP 429 `controlQueueLimit`；停止优先通道不占普通队列。全服务最多保留 256 项未完成的普通请求，停止类请求另保留 16 项额度，超过时返回 HTTP 429 `pendingLimit`。达到上限不删除已有 pending 幂等记录，同 requestId 的查询和结果重放仍可使用。停止期间的新操作返回 `controlStopping`。
- **停止（取消）**：会话视图的“停止”按钮。服务端进入 `stopping` 状态，先发 `clear_queue`，把返回的 steering 和 follow-up 文本按原顺序放回输入框（放在现有草稿之前，用空行分隔，见下文“取回草稿的交付”），再发 `abort`。P0 实测证明：只发 `abort` 时排队消息留在队列里、不会自动执行，而且排队的 agora 通知之后会重复落盘，所以 pane 不提供只发 abort 的操作（不提供“只停止当前回复”菜单项）。
- **队列里的图片**：`clear_queue` 只返回文字。服务端记录每条排队消息的草稿（含图片节点），停止时找回对应草稿后整条放回输入框。技能和提示模板在入队前由 pi 展开，队列文字可能与发送文字完全不同，因此服务端维护 pi 队列的镜像（`packages/server/src/queue-mirror.ts`），按队列项身份关联草稿：`queue_update` 时按“新增在队尾、开始处理的用户消息删除同文字最早项”对齐；steer、follow-up（含带 `delivery` 的 prompt）的响应 `disposition` 为 `queued` 时，本次请求期间新增的队列项中文字或图片标记与发送文字相符的唯一项、或唯一的新增项认领草稿，扩展同时入队导致归属不明时，全部新增项成为同一分组的候选。停止前对镜像取快照（`clear_queue` 会先发出空的 `queue_update`），清出的文字按“快照后缀 + 扩展在快照之后追加的项”对应，取追加项最少的对齐方式，steering 在前、followUp 在后。归属不明的原草稿放在 `uncertainDrafts` 中交出一次，其候选位置只放回实际文字：一是候选分组中至少有一个候选被清出，二是需要假定有追加项才能对齐、且对应位置的文字既不是发送时的编码文字、也不带该草稿的图片标记。这类草稿可能已经发送，也可能仍在队列中，交给用户检查，不自动丢弃。镜像无法确认时依次按完整编码文字、图片随机标记（见 [image-placeholders.md](image-placeholders.md#做法发送时编码message_end-时还原)）查找，都找不到时只放回文字。队列项被消费或清出、写者退出或重绑定时释放对应草稿记录。
- **提交即清空**：在输入框中提交消息或命令（包括 `/quit`）时，输入框立即清空，该会话的草稿存储同步清空；提交的内容存为该会话的在途提交 `localStorage["pi-pane.inflight.<编码后的会话 id>.<时间>-<随机串>"]`，提交期间由本页面持有以该键命名的 Web Lock（`packages/web/src/lib/restored.ts`），输入框带 `aria-busy`，结果处理完（包括放回）后移除。结果分三种：
  - 送达（控制操作成功，或命令在本地完成）：丢弃在途记录，不再改动输入框。等待期间用户切走、切回或重新输入同样的文字，都不受影响。
  - 确定没有执行（服务端拒绝、命令参数错误、用户取消确认等）：内容原样放回原会话，见下文“取回草稿的交付”；输入框中期间新写的内容保留在后面。收到 409 `revisionChanged` 时先放回，再询问送达方式，用户确认后重新提交输入框内容。
  - 结果无法确认（网络中断超过重试期限、`rpcResultUnknown`、服务端内部错误，或等待期间已切到其他会话而原错误同属这几类）：放回并标记为归属不明。提交后、结果返回前刷新或关闭页面时，锁随页面释放；页面启动或输入框挂载时，取回锁已无人持有、写入超过 2 秒的在途记录，同样按归属不明放回，放回这次请求的去向会话（见下文“取回草稿的交付”）。锁仍被持有时（另一标签页仍在等待，或刷新时旧页面尚未释放锁）每秒重查一次，锁释放后记录仍在才取回。浏览器不支持 Web Locks 时，只取回超过 130 秒（大于网络重试期限）的记录。
- **取回草稿的交付**：浏览器把停止或关闭清出的草稿（领取到的服务端记录，或结果中的 `clearedDrafts` 和其后的 `uncertainDrafts`，见“服务端暂存的清出草稿”）、在待取回条中放回的记录、以及没有送达的提交，一律放回所属会话的输入框，不经确认框。停止和关闭的请求绑定在会话上，结果不另带会话 id，浏览器按发起请求时的会话归属交付，不看当前导航：
  - 该会话的输入框在本标签页挂载时直接放回，放在现有草稿之前，并立即写入本页的草稿存储（见下一条）。写入失败时内容留在页面内存中，见本节最后一条。
  - 草稿存储按标签页分键：`localStorage["pi-pane.tabdraft.<编码后的会话 id>.<tabId>"]`，只由该标签页写入，保存即直接写入，不比较、不合并（`packages/web/src/lib/restored.ts`）。会话 id 的编码与下文待放回记录相同。旧版按会话共用的键 `pi-pane.draft.<会话 id>` 前缀不同，任何会话 id 的旧键都不会与新键相同。编辑后延迟 300 毫秒写入；页面隐藏（`visibilitychange` 变为 hidden）和关闭、刷新或离开页面（`pagehide`）时立即写入，这两种情况不触发输入框卸载。同一会话在两个标签页中打开时，一页看不到另一页正在写的草稿，两页的编辑互不覆盖；停止或放回取回的草稿只进入发起操作的一页。挂载或切换会话时读出的草稿不写回。
  - 标签页标识（`packages/web/src/lib/tab.ts`）：tabId 为随机 UUID，保存在 `sessionStorage["pi-pane.tab"]` 中，刷新后不变。页面启动时先确定 tabId，再显示主界面。页面存活期间一直持有 Web Lock `pi-pane.tab.<tabId>`；启动时这个锁被别的页面持有（浏览器“复制标签页”会复制 `sessionStorage`），最多等待 1 秒（刷新时旧页面可能尚未释放锁），仍拿不到就换一个新的 tabId。
  - 收养已关闭标签页的草稿：输入框挂载（打开会话）、页面回到前台（`visibilitychange`）和等到另一个标签页关闭（见下一条）时，扫描本会话其他 tabId 的键，对每个键不等待地试取锁 `pi-pane.tab.<那个 tabId>`。取不到说明那个标签页仍开着，跳过；取得说明它已关闭，在锁内重新读取（可能已被别的标签页收养走），把内容接到本页输入框，收养的内容在前、本页原有内容在后，用空行分隔，先写入本页的键，成功后才删除原键，并提示“已关闭的标签页中这个会话的草稿已放入输入框”。本页写入失败时不删除原键，内容留在页面内存中（照写入失败处理），之后不重复收养同一内容；本页草稿下次写入成功时，在原主的锁内（不等待）核对原键的值仍是收养时读到的那份后删除，取不到锁或值已变化时不删，值变化的原键按新内容重新收养。旧版没有 tabId 的共用键 `pi-pane.draft.<会话 id>` 当作没有主人的键，在锁 `pi-pane.adopt.<编码后的会话 id>` 内同样收养，不提示。刷新中的标签页在旧页面释放锁之后、新页面取得锁之前，它的草稿可能被另一个打开同一会话的标签页收养，这时草稿出现在收养者的输入框中，不会丢失。
  - 等待其他标签页关闭：扫描时因仍开着而跳过的标签页，以及经 `storage` 事件看到新写入本会话草稿键的标签页，本页在它的锁 `pi-pane.tab.<tabId>` 上排一个等待请求（输入框卸载或切换会话时用 `AbortSignal` 撤销）。那个标签页关闭后本页立即取得锁、随即释放，等 3 秒（`ADOPT_SETTLE_MS`）后再扫描收养。用户关闭前台标签页、接替显示的标签页在它释放锁之前就已回到前台时，草稿由此及时收养，不必再切换会话或标签页。那个标签页只是在刷新时，新页面在这 3 秒内重新取得同一个锁，扫描时跳过，草稿留在刷新后的页面中；新页面超过 3 秒才取得锁时草稿被收养到本页，不会丢失。
  - pi-pane 只服务规范源 `http://127.0.0.1:<port>`（见“规范源与监听”），这是安全上下文，Chrome 在其中总有 Web Locks。万一没有 Web Locks，无法判断 tabId 是否被另一个页面使用，也无法判断标签页是否已关闭：每次加载都换新的 tabId，不沿用 `sessionStorage` 中的值，也不收养任何键。草稿不会丢失，之前的键留到有 Web Locks 的页面收养，但刷新后输入框中看不到刷新前的草稿。
  - 未挂载时（响应晚于切换会话或会话正在加载），每批存成一条独立的待放回记录 `localStorage["pi-pane.restored.<编码后的会话 id>.<时间>-<随机串>"]`，逐条标记是否归属不明。键中的会话 id 把字母、数字、`_`、`-` 以外的每个 UTF-16 码元写成 `%` 加 4 位十六进制，编码可逆、不含分隔符“.”、对任意字符串都不出错，按前缀查找时一个会话不会取走另一个会话的记录（例如 `a` 与 `a.b`）。时间取严格大于该会话已有记录的值，本页面先后存入的多批即使在同一毫秒内也能分出先后。该会话的输入框挂载时取走全部记录，后存入的批次在前；其他标签页挂载着该会话输入框时经 `storage` 事件取走。取走时用 Web Lock 在标签页之间串行，输入框写入草稿存储后只删除本次读到的键，不会删掉期间写入的新批次，同一批也不会放回两次。
  - 冷启动换 id 与提交的去向：新建、还没有保存过消息的会话使用 pi-pane 临时分配的会话 id。发出第一条消息时 pi 才启动，用自己生成的会话 id 取代临时 id，页面按“会话切换”中的“请求的去向与跟随”跟随。主会话输入框的在途提交带 `requestId`；记录一直留在发起提交的会话的键下，锁名就是记录的键，会话切换时不搬动记录。没有送达时（`restored.ts` 的 `settleSubmit`），发送页持有锁查询去向，放回去向会话：去向会话的输入框挂在本页时直接放入，否则存为它的待放回记录。服务端没有这个请求的记录时，放回发起提交的会话。查询失败或去向未定（`settled` 为 false）时，发送页把结果写进记录（`end`）后释放锁，交给下一条的取回流程。写入失败（存储写满）而共享存储中已有这条记录时，保留共享副本、不在内存另存一份，结果退回未写明，按无法确认放回；记录只有一份，只会放回一次。错误提示按 `session.ts` 的 `stillHere` 判断：导航代次仍是发起时的值，或是本页因这次请求跟随后的代次，算作同一视图，照常提示；用户已切到别的会话时不提示，内容进入去向会话的待放回记录。
  - 取回无人等待的在途提交（`recoverFlights`）：页面启动、输入框挂载和发送页查不到去向时，扫描本浏览器所有会话的在途记录，不只当前会话。记录写入超过 2 秒（发送页已写明结果的不等）、锁无人持有时，取得锁、重读记录，再按 `requestId` 查询去向并放回；没有 `requestId` 的记录（插件会话的提交、旧版记录）放回发起提交的会话。去向查询失败、超时（10 秒）或未定时退避重查，间隔从 1 秒起每次加倍，最长 30 秒（`LANDING_RETRY_MAX_MS`），不限次数：服务端在请求结束后有限时间内结算去向，记录过期或服务端重启后也返回已定（没有记录），只有服务端一直连不上时才持续重查，每条记录最多每 30 秒查一次，页面关闭即停止。各条记录同时处理，一条记录的查询不挡住其他记录；本页另一次扫描跳过正在处理的记录。记录写明确定没有执行的原样放回，其余按结果无法确认放回并提示。
  - 还没有存档的会话在本浏览器中有草稿、待放回记录或提示时也列在侧栏（`localSessions`），用户能回到它取回内容。在途记录不算：取回后它成为去向会话的待放回记录。
  - 插件会话的输入框（`components/PluginSession.tsx`）使用同一套记录和挂载流程（`components/ComposerDrafts.tsx`），会话 id 换成 `pluginDraftScope(来源, 节点 id)`（`"plugin"`、来源和节点 id 以 NUL 分隔）。主会话的会话 id 是 pi 生成的 UUID，插件 id 也不含 NUL，两类记录不会相同。在途提交的结算见“浏览器中的插件界面”一节 `PluginSession.tsx` 一行。
  - 放回归属不明的草稿时，给该会话记一条提示 `localStorage["pi-pane.notice.<会话 id>"]`（条数为放回时的条数，多次放回累加），输入框上方显示“取回的草稿中有 n 条无法确认是否已经发送，请检查后再决定是否重发”。提示刷新后仍在，只在该会话显示，不随输入框中的编辑增减；用户点“知道了”、用户把输入框清空、或该会话有一条消息送达（只移除提交前已有的提示）时移除。用户删除输入框内容即为放弃。
  - `localStorage` 写入失败（如超出配额）时，草稿、在途提交、待放回记录和提示暂存在页面内存中，读取时优先于 `localStorage`，之后写入成功时清除。该会话的输入框上方显示错误提示，说明草稿只保存到页面关闭前；页面关闭或刷新前由浏览器请用户确认。
  - 会话 id 取自会话文件头，服务端重启后，从会话列表打开原会话仍能取回。迟到的结果不弹框，也不在其他会话中显示提示。
- **超时与抢占**：`abort` 会等会话空闲后才响应。服务端默认等待 10 秒，超时后自动按 hostkit 流程终止进程树。抢占活动控制操作时，即使 `abort` 返回，也停止进程，以结束可能仍挂起的扩展命令及全部 RPC 等待项；停止报告与进程身份复查完成后才释放写锁。已进入桥接事件的目标取锁若在停止后才返回，不登记新的 running writer，等待该停止确认后释放迟到锁；清理无法确认时保留锁并记录诊断。
- **运行记录清理**：每个 handle 的运行记录写入串行执行。停止后才进入持久化队列的写入直接跳过；已进入的写入（包括临时文件 rename）结束后，停止才删除临时文件和运行记录。不等待尚未进入持久化的初始化收尾，迟到初始化也不能重新创建运行记录。
- **stopping 期间**：拒绝新的发送（提示“正在停止”），直到收到 `agent_settled` 或进程退出。进入和离开 `stopping` 都会使 `controlRevision` 加 1。
- 控制操作受理时递增 `controlRevision`，不因此把阶段推测为 `streaming`。运行阶段由 `agent_start`、工具、压缩等实际事件更新；扩展命令或输入处理器返回 `disposition: "handled"`、prompt 预检被拒绝时，空闲会话仍为空闲。手动压缩的 `compaction_end.reason = "manual"` 表示原回合已中止且不会继续生成，无论成功、扩展取消或 provider 失败均回到空闲，不依赖成功 RPC 响应或后续 `agent_settled`。自动压缩仍保持生成阶段，等待实际 `agent_settled`；手动压缩成功响应后另外用 `get_state` 核对状态。已确认成功的控制响应不会因后续快照查询失败而改记为失败。
- 运行结束以 `agent_settled` 为准，不以 `agent_end` 为准：`agent_end` 之后仍可能有重试、压缩恢复或队列消息（依据：pi `docs/json.md`）。

### 关闭与回收

- 用户在界面上关闭会话：按“停止”的顺序先 `clear_queue` 再 `abort`（清出的草稿按“服务端暂存的清出草稿”保存并放回），等运行结束后关闭 stdin，宽限 5 秒后按 hostkit 的流程终止进程树，释放写锁。会话文件不受影响。
- 空闲回收：会话已 settled、没有待回应的扩展 UI 对话框、没有浏览器连接、没有插件 hold，持续 30 分钟后按上一条停止子进程（`idleReclaimMs`，默认 1800000）。再次打开时只读显示，发送时重新拉起。
- 插件 hold：被 hold 的会话不做空闲回收，树节点和会话视图底部显示原因（如“等待子代理”）；用户主动关闭时先列出原因请用户确认。接口见 [plugin-api.md](plugin-api.md#保活)。
- pi-pane 退出时先设置关闭门禁，标记全部会话关闭，并行请求各写者按同样顺序停止；写者停止流程中 `clear_queue` 清出的排队草稿先保存到服务端，再结束进程（见“服务端暂存的清出草稿”）。关闭期间拒绝打开会话，未完成的打开请求也在登记前复查；就绪回调不能把写者迁入已关闭记录。首次发送和 restart 在信任询问及目录读取之前登记在途启动，关闭取消并等待其清理。driver 在取锁及恢复结束后检查取消；未发生关闭超时时释放锁且不 spawn，超时后保留写锁。spawn 已开始时，创建 handle 后立即交给会话管理器，停止无需等待首次持久化或就绪。
- 服务关闭在进程停止后另外排空在途目标取锁及初始化，包括退出回调已经摘下 handle 的写者；目标锁在停止确认后释放。实例共用的关闭屏障还覆盖 open/probe、在途 RPC 和 bridge 身份核查，所有清理事实的生产者结束后才汇总错误。`exited` 只表示退出回调已执行，独立 handle 登记须等缓存的停止结果和排空均成功后才能删除；停止失败即使先于关闭、重绑定或成功重启，也保留到关闭汇总。单个 handle 的 stop 不等待整个初始化，避免与目标锁清理形成循环等待。关闭在排空成功或超时失败后均关闭 HTTP/WebSocket；只有全部生产者排空且没有清理错误时才尝试释放实例锁。清理未确认时关闭有界返回失败并保留实例锁，不把超时当作排空成功。并发及重复关闭调用复用同一 Promise 和结果。pi-pane 被强杀时子进程的清理由 hostkit 负责。

- 本实例取得写锁后的恢复失败、启动清理释放失败及启动时运行记录恢复失败，由实例级清理错误集合保存，关闭时汇总并保留实例锁；记录隔离诊断失败也不能覆盖该错误。启动前已有的 `recovery/` 隔离标记仅列入 `Sessions.recoveryDiagnostics`，CLI 输出其文件名，正常关闭不因此失败；标记仍阻止对应会话自动托管，须按会话写锁节的维护流程处理。

### 服务端暂存的清出草稿

从 pi 队列清出的草稿只在服务端内存和发往浏览器的响应里时，服务端关停或响应没有交到浏览器都会使草稿丢失。因此清出的那一刻先把草稿写入数据目录，服务端记录是这些草稿唯一的权威副本（`packages/server/src/draft-outbox.ts`）。浏览器不把记录自动放进输入框，也不判断何时可以删除服务端副本：发起停止或关闭的页面收到结果时领取对应的记录并放回；其他情况下记录显示在该会话的待取回条中，由用户显式领取（`packages/web/src/lib/saved-drafts.ts`、`packages/web/src/components/SavedDrafts.tsx`）。领取在服务端原子地删除记录，只有第一个领取者拿到内容。

**保存时机**：

- 浏览器的停止或关闭（`stop`、`close`）：`clear_queue` 返回后、发送 `abort` 或结束进程之前保存，记录 id 为该请求的 `requestId`，`reason` 为 `stop` 或 `close`。保存成功时控制结果带 `draftsRecord`（即记录 id），没有草稿或保存失败时省略；结果照常带 `clearedDrafts`、`uncertainDrafts`。保存草稿的会话 id 在发起停止时确定，等待 `clear_queue` 期间进程内切换改写会话 id 也不影响。
- 写者停止流程（`driver.ts` 的停止）：发送 `clear_queue` 前对队列镜像取快照，清出的文字按“停止与控制队列”的规则对应回原草稿（含图片节点和归属不明的草稿），进程结束前保存，记录 id 随机生成。服务端正常关停（Ctrl+C、SIGTERM）时 `reason` 为 `shutdown`；bridge 故障、空闲回收等其他原因为 `exit`。关闭会话时前一步已清空队列，这里清出为空，不重复保存。
- `clear_queue` 结果未知（2 秒超时、传输失败或 pi 拒绝）时，pi 仍可能已经清空队列或在退出前清空：hostkit 在超时后移除等待项，迟到的响应只记诊断。此时按快照中的整个队列取回原草稿，全部作为归属不明的草稿保存并在结果的 `uncertainDrafts` 中交出，宁可让用户删掉重复的内容也不丢失。浏览器停止时随后清空队列镜像；写者停止流程会再发一次 `clear_queue`，这次清出的内容不另存记录：镜像已清空，清出的文字无法对应回原草稿（含图草稿只剩编码标记），而且这些草稿已在停止请求的记录中。
- 没有清出草稿时不写入。保存失败不改变停止结果，记入 `pane_diagnostic` 和服务端错误输出。保存最多等待 2 秒（`CLEARED_SAVE_TIMEOUT_MS`），文件 I/O 挂起时停止继续进行，进程停止和关停期限不受它拖延；保存在后台完成或失败。等待超时的停止结果不带 `draftsRecord`，浏览器直接放回结果中的草稿；后台保存随后完成时，同一批草稿还会出现在待取回条中，重复好过丢失。

**存储格式**：每条记录一个文件 `drafts/<会话 id 的 SHA-256>/<记录 id 的 SHA-256>.json`，内容为 `{version:1, sessionId, id, reason, at, drafts:[{nodes, uncertain}]}`，写临时文件后原子替换，权限 0600。文件名不含会话 id 或 `requestId` 原文。读取时跳过无法解析、版本不符或 `sessionId` 不符的文件，以及 `drafts/` 下的非目录项（如 macOS 的 `.DS_Store`）。保存、领取和清理之间不加锁，只依赖文件系统的原子 rename，一个挂起的文件操作不会拖住其他操作和关停；只有同一条记录的领取在进程内串行，见“领取”。清理删除空的会话目录可能落在保存建目录之后、写临时文件之前，保存遇到 `ENOENT`（macOS 上为 `EINVAL`）时重建目录后重试；临时文件写入后目录不再为空，不会被删除。

**领取**：`POST /api/sessions/:id/drafts/:recordId/claim` 接受 `{requestId}`。服务端把记录文件改名为领取中文件 `<记录文件>.<领取时间>-<随机串>.claiming`，读出内容，刷新其中图片的使用时间，再删除领取中文件，返回 `PaneClaimResult` `{status:"claimed", record}`。同一条记录的领取在进程内串行，只有第一个拿到内容：Windows 上 rename 经已打开的句柄执行，同一文件的两次并发改名都会成功，不能靠 rename 区分领取者；数据目录只由持有实例锁的一个服务端进程使用，进程内串行即可。记录已被领取、已过期或不存在时返回 `{status:"gone"}`。领取经幂等记录执行：响应丢失时浏览器在 120 秒内用同一 `requestId` 重试，得到同一份内容。“放弃”同样是领取，浏览器丢弃取得的内容。

**保留与清理**：未领取的记录保留 30 天。服务端启动时和之后每 60 秒清理过期记录、超过 1 小时的临时文件、领取时间超过 1 小时的领取中文件和空的会话目录；改名保留原文件的修改时间，因此领取中文件按名称中的领取时间计算。删除过期记录后按记录中的会话 id 推送 `drafts_changed`。附件清理（7 天未使用的上传图片）跳过仍被记录、写入中的临时文件或领取中文件引用的图片，因此 30 天内领取的草稿可以原样发送。引用扫描与保存、领取的改名并发时，文件可能在列出目录后、读取前改名为列表中没有的文件：领取把记录改为领取中文件，领取读不出内容时把领取中文件改回记录，保存把临时文件改为记录。扫描发现任何文件在读取前消失，或临时文件尚未写完、无法解析时，重扫该目录，重扫时能看到改名后的文件；领取完成后领取中文件消失引起的重扫是多余的，但图片的使用时间已在删除领取中文件之前刷新。同一目录连续 5 次都有变化（包括中断写入留下、无法解析的临时文件，它在 1 小时后被清理），或读不出引用时，放弃本次附件清理。领取时服务端刷新图片的使用时间，之后按普通期限计算，不依赖浏览器另行 touch。

**浏览器接口**：`GET /api/sessions/:id/drafts` 返回该会话未领取的全部记录 `PaneSavedDraftsList`，不要求会话已在本实例打开，服务端重启后也能按会话 id 读取。读取和领取与其他会话接口一样做请求来源校验。浏览器订阅了某会话时，该会话的记录保存、被领取或过期删除后，服务端经 WebSocket 推送 `{type:"drafts_changed", ref}`，浏览器重新读取列表。订阅生效后服务端立即补推一次，浏览器用 HTTP 读取列表与订阅生效之间发生的增删不会漏掉。

**浏览器的取回**：

- 同步路径：发起停止或关闭的页面收到 `done` 结果。带 `draftsRecord` 时按该 id 领取，领到后按“取回草稿的交付”放回原会话；没领到（其他页面已在待取回条中放回或放弃）时提示“排队中的消息已在其他页面放回或放弃”，不放回；领取失败时提示到待取回列表中查看。提示只在用户仍停留在发起时的会话时显示。不带 `draftsRecord` 时直接放回结果中的草稿。等待结果期间本页面在内存中记下 `requestId`，这条记录不在本页的待取回条中显示。
- 异步路径：结果没有交到发起的页面（页面刷新或关闭、断网超过重试期限）、服务端关停、写者停止时，记录留在服务端，显示在待取回条中。待取回条位于输入框上方，列出该会话所有未领取的记录：来源（“停止时清出”“关闭会话时清出”“服务端关闭前排队”“会话停止时排队”）、保存时间、文字预览、图片数，含归属不明草稿的记录标“可能已发送”。每条有“放回输入框”和“放弃”。“放回输入框”领取成功后按“取回草稿的交付”放回本页输入框，之后就是普通的输入框内容；记录已被其他页面领取时提示“这些消息已在其他页面放回或放弃”。“放弃”先请用户确认，再领取并丢弃内容；确认期间切换了会话时不执行。
- 放回和放弃属于发起时的会话：结果迟到、用户已切换到其他会话时，放回的草稿按“取回草稿的交付”进入原会话，提示不在其他会话中显示。领取期间只禁用该条记录的按钮，同一会话的其他记录和其他会话不受影响。整个领取有 120 秒的总期限，包括进行中的请求：网络中断时用同一 `requestId` 退避重试，服务端仍在执行（`pending`）时每秒查询；期限到时中止进行中的请求，不再发出新请求，提示“领取结果未知”。
- 结果未知的领取：发出领取请求之前，本页把这次领取（会话 id、记录 id、`requestId`、是放回还是放弃、发起时看到的记录内容）记进 `sessionStorage["pi-pane.claims.<tabId>"]`，得到 `claimed`、`gone` 或确定的错误响应后删除。服务端可能已领取并删除记录、只是响应没有交到页面，`drafts_changed` 会让列表去掉这一条，而内容只能用原 `requestId` 从服务端的幂等记录取回（在内存中保留 24 小时）。因此本页有结果未知的领取时，待取回条一直显示这一条（领取中时按钮禁用，之外标“领取结果未知”或“放弃结果未知”），只提供“重试”：沿用原 `requestId` 和原来的操作，放弃不再确认，直到得到确定结果。刷新后从 `sessionStorage` 恢复，同样可以重试；复制的标签页换了新的 tabId，启动时删除从原页复制来的这一项，不会两页重复领取。同步路径的领取结果未知时，同样以停止结果中的草稿显示这一条。
- 只有结果未知（网络中断、请求被中止、响应无法解析、`pending`）才沿用原 `requestId`。收到确定的错误响应时，服务端已对这个 `requestId` 作出回答，若执行过，结果已作为终态缓存，再用它只会得到同一个错误：本页丢掉这次领取，下次领取用新的 `requestId`。
- 同一会话的所有标签页、所有浏览器都显示待取回条。列表在输入框挂载、WebSocket 连接建立或恢复、收到 `drafts_changed`（包括订阅生效后补推的一次）以及本页领取结束时读取，只采用最后一次发起的读取，读取失败时保留已显示的列表。浏览器不在 `localStorage` 中记录服务端草稿的任何状态，只在本标签页的 `sessionStorage` 中记下结果未知的领取。

**草稿可能丢失的路径**：

| 路径 | 处理 |
| --- | --- |
| 停止或关闭成功，结果交到发起页 | 返回结果之前已保存；发起页按 `draftsRecord` 领取并直接放回，其他页面的待取回条随变更通知移除该条 |
| 停止或关闭的结果迟到（已导航到其他会话） | 领取后进入原会话的待放回记录，回到该会话时放回 |
| 结果返回前刷新或关闭发起页 | 记录留在服务端，再次打开该会话时显示在待取回条中，由用户放回 |
| 断网超过 120 秒的网络重试期限 | 控制结果未知，记录留在服务端；连接恢复后待取回条重新读取并显示 |
| 服务端正常关停（Ctrl+C、SIGTERM）后重启 | 写者停止流程清队列并保存 `shutdown` 记录；重新打开该会话时显示在待取回条中 |
| 写者异常退出（bridge 故障等） | 写者停止流程保存 `exit` 记录，显示在待取回条中 |
| 关停或停止时 `clear_queue` 结果未知 | 按队列镜像把全部草稿作为归属不明保存，只保存一条，待取回条标“可能已发送” |
| 保存草稿的文件 I/O 挂起 | 最多等待 2 秒后继续停止；结果不带 `draftsRecord`，发起页直接放回结果中的草稿；关停时挂起期间的草稿不保证保存 |
| 两个标签页打开同一会话 | 两页都显示待取回条；一页放回后另一页的条消失，输入框不变。两页的草稿各存在自己的键中，互不覆盖 |
| 一页停止或放回时，另一页正在打字 | 放回的草稿只进入发起的一页并写入它自己的键；另一页的输入不受影响，两份都在 |
| 输入后立即刷新或关闭页面 | `pagehide` 时立即写入本页的键，不等 300 毫秒的防抖；刷新后沿用 tabId，草稿仍在 |
| 关闭一个标签页（草稿未发送） | 草稿留在它的键中；打开同一会话的其他标签页在它的锁上等待，锁释放 3 秒后收养，挂载输入框或回到前台时也会收养；先写入本页的键再删除原键 |
| 关闭前台标签页，接替显示的页面打开着同一会话 | 接替的页面回到前台时原页可能尚未释放锁，这次跳过；它已在原页的锁上等待，锁释放 3 秒后收养 |
| 复制标签页 | 复制的页面发现原页仍持有锁，换一个新的 tabId，不写原页的键 |
| 没有 Web Locks | 规范源是安全上下文，Chrome 中不会出现；万一出现，每次加载换新 tabId，只写本页的键，不收养，草稿留在原键中不丢失 |
| 两个独立浏览器（不共享 `localStorage` 和 Web Lock） | 两边都显示待取回条；领取在服务端原子执行，只有一边拿到，另一边提示已在其他页面放回或放弃 |
| 记录满 30 天被清理 | 打开该会话的页面收到 `drafts_changed`，待取回条移除该条 |
| 领取后又刷新 | 草稿已写入本页的键，刷新沿用 tabId，草稿仍在；服务端记录已删除，不再出现在待取回条中 |
| 领取的响应丢失或请求挂住 | 120 秒总期限内用同一 `requestId` 重试；期限过后本页的待取回条仍显示这一条，标“领取结果未知”，点“重试”沿用原 `requestId` 得到同一份内容 |
| 领取已执行、响应丢失，随后刷新页面 | 结果未知的领取记在本标签页的 `sessionStorage` 中，刷新后待取回条仍显示这一条，可以重试 |
| 领取得到确定的错误 | 丢掉这次领取的 `requestId`，记录仍在服务端时照常显示，再次领取用新的 `requestId` |
| 记录中的图片超过 7 天未使用 | 被记录引用的图片不清理；领取时刷新使用时间，30 天内领取时图片仍在 |
| `localStorage` 写满 | 领取后与普通输入一致：草稿暂存在页面内存，输入框提示存储空间不足，页面关闭前由浏览器确认 |
| 服务端被强杀（SIGKILL）或断电 | 不在保证范围内，见“剩余风险” |

### 关闭期间的网络入口

`PaneServer.close()` 在返回 Promise 之前同步设置 HTTP/WebSocket 关闭门禁，门禁持续到实例退出。停止与排空期间 HTTP 暂时保持监听：除规范源下的 `GET /api/instance` 外，所有新 HTTP 请求均返回 503 `serverStopping`，不登记幂等操作。保留实例探测便于识别仍在退出的实例；其他只读接口及静态文件也拒绝，避免继续读取会话或触发 blob 缓存重建。请求来源校验仍适用于普通 HTTP 请求。进入网络收尾后停止监听，请求可能直接遭到连接拒绝或断开。

| HTTP/WebSocket 入口 | 停止与排空期间的行为 |
| --- | --- |
| `GET /api/instance` | 返回 200 和当前实例标识；只读且不取得资源。 |
| `GET /api/sessions`、`POST /api/sessions/open` | 返回 503 `serverStopping`，不枚举或打开会话。 |
| `GET /api/trust`、`POST /api/trust/:id` | 返回 503 `serverStopping`，不读取或提交信任决定。 |
| `GET /api/sessions/:id/snapshot`、`GET /api/sessions/:id/history` | 返回 503 `serverStopping`。 |
| `GET /api/requests/:requestId` | 返回 503 `serverStopping`，不查询请求的去向。 |
| `POST /api/sessions/:id/control`、`POST /api/sessions/:id/query`、`POST /api/sessions/:id/ui` | 返回 503 `serverStopping`，不提交控制、RPC 查询或 UI 回应。 |
| `GET /api/sessions/:id/drafts`、`POST /api/sessions/:id/drafts/:recordId/claim` | 返回 503 `serverStopping`，不读取或领取服务端保存的清出草稿。 |
| `GET /api/exports/:id` | 返回 503 `serverStopping`，不读取导出文件。 |
| `POST /api/assets`、`POST /api/assets/touch` | 返回 503 `serverStopping`，不上传或刷新附件。 |
| `GET /api/assets/:hash`、`GET /api/assets/:hash/thumb`、`GET /api/blobs/:hash`、`GET /api/blobs/:hash/thumb` | 返回 503 `serverStopping`，不读取附件或重建缓存。 |
| `POST /bridge/launch`、`POST /bridge/event` | 返回 503 `serverStopping`，不兑换 bridge ticket 或受理新桥接事件；已登记事件按关闭屏障收尾。 |
| 静态文件、未知路径及其他方法 | 返回 503 `serverStopping`。 |
| 关闭期间的新 WebSocket upgrade（包括错误来源或路径） | 返回 HTTP 503；发送完成后销毁 socket，发送错误或超过 1000 毫秒仍未完成时也销毁，不建立新连接。 |
| 关闭前因请求来源校验不通过或非 `/ws` 路径被拒绝的 upgrade | 返回 HTTP 403，使用同一发送后销毁及 1000 毫秒兜底；原始 socket 在任何拒绝前登记，未完成收尾的连接受关闭入口和网络收尾的两次终结覆盖。 |
| `/ws` 握手参数无效等由 `ws` 拒绝的 upgrade | 交给 `ws` 发送相应拒绝响应并销毁；在原始 socket 关闭前仍受登记和两次终结覆盖。 |
| 已进入 upgrade 的 socket、握手完成后迟到的 connection 回调 | 关闭入口销毁全部登记的原始 socket，并终结 `wss.clients` 中的连接；迟到回调直接终结连接，不登记客户端。 |
| WebSocket 的 subscribe、unsubscribe、ping 及其他消息 | 关闭入口终结全部现存连接；迟到消息直接终结连接，不修改订阅。 |

upgrade 入口在检查关闭状态、来源或路径之前，先补挂会销毁 socket 的 `error` 监听并登记原始 socket。登记在 socket 关闭或成功交给 WebSocket 连接处理器时移除；成功交接时由 WebSocket 接管错误处理。拒绝响应的销毁兜底定时器不保持进程存活，并在 socket 关闭时清除。半开客户端收到 FIN 后即使继续保持写侧打开，也不能阻止服务端的网络收尾。

关闭前开始读取 JSON 或 multipart 请求体的请求，在读取完成后、执行副作用之前复查门禁；上传还在异步模块加载后复查。已进入会话/driver/bridge 屏障的工作遵循其既定取消与排空规则。网络收尾开始前再次销毁全部登记的 upgrade socket（包括已拒绝而尚未关闭的连接）并终结全部现存 WebSocket，覆盖停止等待期间的迟到交付；不能仅依赖关闭入口时的客户端快照。成功关闭要求 HTTP/WebSocket 收尾完成且实例锁释放得到确认，客户端无须主动回应 WebSocket 关闭握手。

### 统一关闭屏障

同一实例的 Sessions、driver、BridgeBroker 和 PaneServer 共用 `BridgeBroker.inflight`。`Inflight.run(kind, operation)` 在执行 operation 前同步检查关闭门禁并登记，无论成功、同步抛错或异步拒绝都移除登记。控制操作登记的是底层控制队列的完整 Promise；HTTP 等待返回 pending 不结束登记。

写者在取锁前取得资源 owner，其登记延续至停止和排空完成。owner 的内部操作仍通过同一登记器执行，允许关闭后完成已经受理的启动、迟到取锁、持久化和终止清理；对外的 send、bridge 事件及 UI 回应仍检查全局门禁。owner 在失败时也结束登记，同时把排空失败保存到实例清理错误集合，避免把仍持有的隔离锁当成永不结束的异步工作。目标和初始化有独立登记；初始化在调度 setImmediate 时即登记，不能把尚未进入回调误判为没有工作。

关闭先登记 `sessions.close` owner，封闭门禁、取消启动并并行请求写者停止。其 `settle` 子操作包含所有 stop、局部 drain、启动收尾及独立 handle 收尾；这些等待也在统一 drain 的期限内，不能在限时屏障前另作无期限等待。drain 反复等待登记集合，不能仅依赖 starts、handles、targets 的一次快照。

**关闭期限**：停止和完整排空共用一个实例级预算：`ceil(abortTimeoutMs + graceMs + termGraceMs + 9000)` 毫秒。三项使用固定 hostkit 的默认值 10000、5000、3000，默认预算为 **27000 毫秒**；额外 9000 毫秒包括 clear_queue 的 2000 毫秒、保存清出草稿的 2000 毫秒（`CLEARED_SAVE_TIMEOUT_MS`）和身份核查、持久化及释放的 5000 毫秒。测试的 300/100/100 配置对应 9500 毫秒。预算必须为可用于 Node.js 定时器的正整数，配置之和超过 `2 ** 31 - 1` 毫秒时拒绝启动。此预算从请求停止时开始，停止之后的 drain 仅使用剩余额度。

到期时，`shutdownTimeout` 的消息和 `detail.pending` 列出仍未结束登记的 kind 及登记调用栈来源；登记不删除，也不伪造成功。关闭汇总已有清理失败和超时后进入网络收尾，HTTP/WebSocket 并行关闭，最多再等 **5000 毫秒**。只有排空、清理汇总和网络关闭均通过，才进入实例锁释放的终止阶段；finalize 要求门禁封闭、登记为空且无超时失败闩，释放本身最多等待 **5000 毫秒**。因此在事件循环能运行的前提下，默认服务关闭最多等待 **37000 毫秒**，无论正常、停止拒绝、停止本身挂起或其他登记永久 pending，均有界完成或拒绝。同步代码卡住整个事件循环不属于异步期限的保证范围。

停止失败一旦确定，handle 主动拒绝它全部未完成的 pane 本地 RPC 等待；无响应的控制请求缓存 `rpcResultUnknown`，对应 send、hostkit 及控制队列登记随之结束。此操作不关闭或修改 hostkit 的传输，不断言远端执行成功或失败；底层 Promise 仍观察迟到的清理事实。停止成功时继续等待真实响应或传输关闭，不提前终结 RPC。

关闭超时是本实例的终止失败：保留实例锁、尚未释放的写锁及运行/恢复记录，禁止迟到的停止成功再进入写锁释放或记录删除。创建 handle 前保留的锁也持有强引用。现场留给宿主退出后的下一次启动恢复或维护者处理；同一实例不能通过迟到成功、再次 close 或重新排空改成关闭成功。超时不撤销已经进入的原生操作，已经完成的释放也无法撤回；实例锁释放超时只报告“未确认”，不能宣称仍持锁或已释放。该失败同样由 PaneServer 缓存，不重试成成功。

| 异步入口或资源边界 | 进入关闭屏障的方式 |
| --- | --- |
| `Sessions.recover`：运行记录读取、stopByIdentity、verifyStopped、记录删除 | `sessions.recover` 从入口覆盖完整恢复，清理错误在其结束前登记。 |
| `Sessions.open`：目录和文件读取、fork、probeSessionWriterLock、登记前 stat | `sessions.open` 在首个异步步骤前登记，覆盖 probe 的真实原生取锁及 finally 释放；关闭后的新请求不进入 operation。 |
| `Sessions.command`、首次发送与 restart 的 `start`、空闲 `reclaim` | 分别登记 `sessions.command`、`sessions.start`、`sessions.reclaim`；启动登记含信任与目录准备，控制登记包含排队和真实 RPC 完成。starts 仅另管取消和启动拒绝。 |
| `Sessions.query`、事件触发的 sync、会话 stop；UI 回应 | 通过 driver 的 send、stop 及同步 runSync 门禁；这些上层入口不另外取得锁或执行独立清理。 |
| `RpcSubprocessDriver.start`：身份读取、写锁取得及恢复、spawn、创建 handle 前 release | 先取得 `driver.writer` owner，再登记 start；未创建 handle 的拒绝在清理结束后结束 owner，创建后的 owner 交给 handle 的停止及排空。 |
| `RpcHandle.target`：目标写锁取得、恢复、running update、迟到 release | owner 的 target 子操作登记覆盖完整调用链，迟到释放也在其内部；保留 targets 以供 handle 自身 drain。 |
| `RpcHandle.persist`、bridgeReady 初始化及重绑定的旧锁 release | owner 的 persist、initialize 子操作分别覆盖持久化与完整初始化，initialize 在 setImmediate 执行前登记。 |
| `RpcHandle.send`：RPC、已确认响应后的状态读取及 switched-away release | 对外入口 `driver.send` 与内部 hostkit 子操作同时登记；正常停止由真实响应或传输关闭结束 send，停止失败则主动终结本地等待为结果未知。 |
| `RpcHandle.stop`：stopping update、clear_queue、proc.stop、身份核查、release、运行记录清理 | owner 的 stop 子操作覆盖完整停止；内部 hostkit 调用仍单独登记，关闭门禁不妨碍终止清理。 |
| `RpcHandle.drain`、exited、RPC onError、进程退出及超时回调 | drain 只等待已登记的 stop、target 和 initialize，并保留失败；owner 在 exited 后继续等待 drain。错误、退出和超时回调同步保存清理事实或进入已登记的 stop，停止结束时取消订阅及计时器。 |
| `BridgeBroker.event`、`RpcHandle.bridgeEvent` | 分别登记 `bridge.event`、`driver.bridgeEvent`，前者从进程身份核查之前覆盖到 handler 返回；外层核查迟于 handle 退出也必须排空。 |
| `PaneServer.start` 的 acquireInstanceLock | `server.acquireInstanceLock` 登记并观察清理事实；ensurePrivateDir、locatePi 发生在实例资源取得之前，失败直接拒绝启动。 |
| `Sessions.close` 的停止协调 | `sessions.close` owner 和 `sessions.close.settle` 覆盖 stop、局部 drain、在途 start 及 handle 收尾；与所有生产者共同受停止及排空预算限制。 |
| `PaneServer.close` 的实例锁 release | 所有生产者排空、清理汇总及网络关闭通过后，进入受检查的 `server.releaseInstanceLock` 终止阶段；释放有期限，结果由 closePromise 缓存。 |

`respondUi` 是同步调用，使用 runSync 同步检查门禁并登记到返回或抛错。路径查询、被动订阅、stderr 读取和只读文件监视不启动进程或执行锁清理；它们没有独立的异步清理生产者。清理事实的判定规则及回归映射见 [development.md](development.md)。

### 会话驱动接口

实现位于 `packages/server/src/driver.ts`。`DriverSpec` 包含 cwd、sessionFile、sessionDir、信任决定和可选 assumeNoWriter；driver 负责取得并恢复写锁。扩展、环境和停止期限由 DriverOptions 配置。

```ts
interface SessionDriver {
  start(spec: DriverSpec, callbacks: DriverCallbacks, signal?: AbortSignal): Promise<DriverHandle>;
}
interface DriverCallbacks {
  onHandle?(handle: DriverHandle): void; // 创建后、首次持久化前交付。
  onCleanupFailure?(error: unknown): void; // 本实例恢复或创建 handle 前的清理未确认。
  onRecord(event: any): void;
  onReady(state: any, entries: any, reason: string, handle: DriverHandle): void;
  onExit(reason: string, report?: StopReport, error?: unknown): void;
}
interface DriverHandle {
  readonly identity: ProcessIdentity;
  readonly ready: Promise<void>;
  readonly exited: Promise<void>;
  readonly sessionFile: string;
  readonly acceptingInput: boolean;
  send(cmd: RpcCommand, opts?: { timeoutMs?: number; trackResult?: boolean }): Promise<RpcResponse>;
  respondUi(res: ExtensionUiResponse): void;
  stop(): Promise<StopReport>;
  drain(): Promise<void>; // 等待 stop、在途目标取锁及初始化，保留停止和清理失败。
}
```

## 浏览器与服务端的数据流

### 通道

浏览器接口由 `packages/server/src/web-api.ts` 定义，`web-adapter.ts` 在服务端转换 pi 原始数据。`/query`、`/ui`、控制结果和会话列表使用 web-api.ts 的 pane 类型。会话流与 entries 遵循 plugin-api.md 的 pane 协议。

`POST /api/sessions/:id/query` 接受 `{type}`，`type` 仅为 `state`、`models`、`commands`、`stats`、`forkPoints`，服务端分别调用 `get_state`、`get_available_models`、`get_commands`、`get_session_stats`、`get_fork_messages`，返回对应的 `PaneQueryResults[type]`，pi 拒绝时返回 409 `rpcRejected`。快照和打开响应包含 `hosted`，并在存在最近状态时附带 `PaneSessionState`。缓存状态在托管初始化、状态查询、`set_model`、`set_thinking_level`、`set_session_name`、`compact` 成功后，以及 `session_info_changed`、`model_select`、`thinking_level_select`、`model_changed`、`thinking_level_changed` 事件后通过 `get_state` 刷新；事件刷新合并执行，仅在写者、模型和 epoch 未变且写者仍接受输入时提交，名称、模型或思考级别变化后递增 `controlRevision` 并发送 `pane_status`，事件或控制操作后的刷新失败仅发送 `pane_diagnostic`，不覆盖已确认的控制结果。

控制受理结果为 `{status:"accepted",snapshot,result?}`，不含 pi `response`；`result` 按命令提供 `handled`、`cancelled` 或 `exportId`。`stop`/`close` 返回 `{status:"done",clearedText,clearedDrafts,uncertainDrafts?,draftsRecord?}`，`uncertainDrafts` 的含义见“停止与控制队列”，`draftsRecord` 见“服务端暂存的清出草稿”，停止报告仅用于服务端诊断。

- **命令**：HTTP `POST /api/...`，不带凭证（见“鉴权”）。每个命令带 `requestId`（同时作为幂等键），会话命令还按“停止与控制队列”的表带 `expectedEpoch` 和 `expectedRevision`。如发送消息、steer、停止、切换模型、回应对话框、调用插件动作、提交表单、上传图片。
- **幂等**：同一 `requestId` 的命令只执行一次。HTTP 等待默认 30 秒（`rpcTimeoutMs`），等待到期返回 `{ status: "pending" }`，不取消底层控制操作、不完成幂等记录。控制 RPC 保留本地响应等待项，直到实际响应、传输关闭或停止失败后的本地等待终结；服务正常运行时，信任询问、长时间压缩等操作的迟到结果仍写回同一记录。重复提交时服务端返回这次操作的**当前**状态：仍在执行就返回“处理中”，已结束就返回最终结果；最终结果至少保留 24 小时。传输中断且没有确认响应时返回 `rpcResultUnknown`，要求读取会话状态核对；只有 pi 明确拒绝的响应属于 `rpcRejected`。同一 `requestId` 配不同的命令内容时拒绝（HTTP 409 `idempotencyConflict`）。服务端重启后幂等记录丢失，此时 epoch 已经改变，旧命令会被 epoch 检查拒绝；停止和关闭清出的草稿另存在数据目录，见“服务端暂存的清出草稿”。
- **事件**：一条 WebSocket `/ws`。浏览器订阅关心的会话和插件来源，服务端推送事件。

```ts
// 服务端 → 浏览器，草案
type ServerMessage =
  | { type: "session"; ref: SessionRef; cursor: StreamCursor; event: object } // pi 会话事件、pane_* 事件或 resync
  | { type: "tree"; source: string; change: TreeChange }
  | { type: "panel"; source: string; update: PanelUpdate }
  | { type: "ui_request"; ref: SessionRef; request: PaneUiRequest }
  | { type: "ui_resolved"; ref: SessionRef; id: string; reason: "answered" | "cancelled" | "expired" | "closed" }
  | { type: "project_trust"; request: { id: string; cwd: string; expiresAt: string } }
  | { type: "project_trust_resolved"; id: string }
  | { type: "drafts_changed"; ref: SessionRef }  // 已订阅会话的清出草稿记录有增删，见“服务端暂存的清出草稿”
  | { type: "form"; form: FormSpec }
  | { type: "formsAligned" }                      // 连接建立后重发的表单到此为止
  | { type: "plugins"; source: string; active: boolean } // 插件启用或变为不可用，浏览器重读插件列表、目录和树
  | { type: "formRemoved"; source: string; formId: string; reason: FormRemovedReason }
  | { type: "notification"; notification: PaneNotification }
  | { type: "banners"; banners: BannerState[]; paneProtocol: number; connectionId: string } // 连接建立后的第一条：当前全部横幅，整体替换
  | { type: "banner"; banner: BannerState }       // 新增或替换一条（含来源插件状态变化）
  | { type: "bannerCleared"; source: string; id: string };
```

`BannerState` 是 `PaneBanner` 加上 `source` 和 `sourceUnavailable: boolean`（见 [plugin-api.md](plugin-api.md#横幅)）。`SessionRef`、`StreamCursor`、`TreeChange`、`FormSpec`、`PaneNotification` 等类型由 pane 协议定义（[plugin-api.md](plugin-api.md)）。主会话的 `SessionRef` 是 `{ source: "pane", id: <piSessionId> }`。

扩展 UI 使用 `PaneUiRequest` 的 `kind`，不向浏览器下发 pi `method`。`notify` 的 `level` 默认 `info`，`widget` 的 `placement` 默认 `aboveEditor`。对话框的 `timeout` 在收到时换算为 `expiresAt`；重新订阅时补推原始期限。`POST /api/sessions/:id/ui` 接受 `{requestId,expectedEpoch,id,answer?}`，`answer` 为 `{value}` 或 `{confirmed}`，省略表示取消；回答类型必须匹配 `kind`，`select` 的 `value` 必须属于 `options`，否则返回 400 `invalidUiAnswer`。回答或取消后向全部会话订阅者推送 `ui_resolved`；到期推 `expired` 并删除待答记录，pi 自行处理默认值，服务端不再回复 pi。写者退出、切换会话或 `reload` 清除对话框时推 `closed`。

导出下载只接受规范的 22 字符 base64url 标识，且必须由本实例生成，只读取数据目录 `tmp/exports/`。响应使用 `Content-Type: text/html; charset=utf-8` 和 `Content-Disposition: attachment; filename="pi-session.html"`。`sweep` 删除超过 24 小时的导出文件。CLI 的 `webRoot` 默认是相对 server dist 的 `../../web/dist`，配置文件可以覆盖；目录不存在时非 API 路径返回 404“Web 界面未构建，请运行 npm run build”，不影响服务启动。

### 会话模型

服务端为每个托管会话维护一个会话模型：已持久化的条目（来自 `get_entries`）、当前叶子、进行中状态 `InFlightState`（结构见 [plugin-api.md](plugin-api.md#sessionsnapshot)）。

- 从 pi stdout 按顺序读到的每条记录（会话事件或命令响应）在同一次处理中更新模型；会话事件和 pane 自己产生的事件（`pane_entries`、`pane_status` 等）分配下一个 `seq`。
- 收到 `message_end`、`entry_appended`、`compaction_end`、`session_info_changed`、`agent_settled`，以及 `fork`、`compact` 等改变条目的命令响应后，服务端调用 `get_entries` 并带上已知最后一个条目 id 作为 `since`，把新条目作为 `pane_entries` 事件发出。返回的 `leafId` 不在已知叶子的后代上时，说明活动分支变了，服务端重建模型并发 `resync`。
- `message_end` 在 pi 写入会话文件之前发出（依据：`dist/core/agent-session.js` 第 760–779 行），这段时间里消息放在 `inFlight.completed`，等 `pane_entries` 到达后替换。
- 增量条目在模型中提交后通知主会话目录监听器；已登记会话的树节点从模型取得最终消息数与保活原因，活动时间取存档目录和当前记录的较新值，首条文本标题及消息数不依赖后续状态事件或重新枚举目录才刷新。
- 用户聊天视图（② 投影）由模型从叶子沿父链算出；会话视图不用 `get_messages`。三种投影的定义见 [plugin-api.md](plugin-api.md#三种投影)。
- 重绑定为旧文件复制只读记录时清空 syncing、重置 dirty；旧记录重新托管后独立发起条目同步，不复用迁走对象的同步 Promise。

### 快照与切点

- 浏览器打开会话：`GET /api/sessions/:id/snapshot` 取快照，再通过 WebSocket 用快照的 `cursor` 订阅。
- 快照是对会话模型的一次同步读取，返回的 `entries`、`inFlight` 和 `cursor` 属于同一时刻：游标之前的事件都已反映在快照里，订阅从游标之后的第一条事件开始。因为模型更新和 `seq` 分配在同一次处理中完成，两者之间没有可以插入事件的空隙。
- 快照只带聊天视图的最后一页（默认 50 条）和历史水位 `historyBefore`。向上滚动时 `GET /api/sessions/:id/history?before=<entryId>` 取更早的页，规则见 [plugin-api.md](plugin-api.md#sessionsnapshot)。
- **条目与图片分离**：P0 实测表明大图会导致全量 `get_entries` 耗时急剧上升。因此重连和快照**只用 `since` 增量取条目**，不全量取；快照中只放图片的引用（哈希/URL），浏览器显示时再单独异步取图。M1 实测后固定单张图片上限为 4 MiB；观测值见 [development.md](development.md#图片上限观测)。

### 游标与重连

- 每个会话的事件游标是 `{ epoch, seq }`。服务端启动、进程重启、进程切换会话、模型重建时生成新的 epoch。
- 服务端在内存中保留每个会话最近 2000 个事件，同时使用 32 MiB 字节限额；单条事件可以保留。
- 断线重连：带上最后收到的游标重新订阅。epoch 不同、`seq` 大于当前最新值、或该 `seq` 之后的事件已不在缓冲区时，服务端发 `resync`，浏览器重新取快照。
- `message_update` 只带增量（依据：pi `docs/json.md`），浏览器按 `contentIndex` 拼接，`*_end` 和 `message_end` 到达后用完整内容替换。

### steer 与 follow-up 的送达

pi 的 `queue_update` 事件只带当前队列的文字（依据：pi `docs/json.md`）；用户消息开始时，pi 按完全相同的文字从队列里删掉第一条匹配项（依据：`dist/core/agent-session.js` 第 738–757 行）。pi-pane 的处理：

- 输入框上方的“排队中”列表以最近一次 `queue_update` 为准。
- 一条已排队的消息从队列中消失、且出现文字相同的用户消息时，标为“已送达”。
- 文字完全相同的多条消息无法区分，按先进先出对应，这和 pi 删除第一条匹配项的行为一致。带图片的消息文字里有随机标记，不会重复。
- `steer`/`follow_up` 响应的 `disposition` 为 `"handled"` 时（被扩展的输入处理器消费），消息不进入队列，直接标为“已处理”（依据：pi `docs/rpc-commands.md`）。
- 被 `clear_queue` 清出的消息回到输入框，见“停止与控制队列”。

### 慢客户端

- 服务端读 RPC stdout 不受浏览器影响，浏览器慢不会阻塞 pi。
- 某个 WebSocket 的发送缓冲超过 1 MiB：同一消息的连续文本增量合并后再发；超过 8 MiB：丢弃该连接的待发增量，发送 `resync`。

## 斜杠命令

RPC 的 `prompt` 只执行扩展命令、技能（`/skill:name`）和提示模板，pi 的内置命令（`/settings`、`/compact` 等）在 RPC 下不执行（依据：pi `docs/rpc-commands.md` 的 `get_commands`）。输入框拦截以 `/` 开头的输入：

| 输入 | pi-pane 的处理 |
| --- | --- |
| `/compact [说明]` | RPC `compact`，`customInstructions` 为说明 |
| `/model [provider/model]` | 有参数时 RPC `set_model`；无参数时打开模型选择 |
| `/thinking [level]` | RPC `set_thinking_level`；无参数时打开选择 |
| `/new` | RPC `new_session`，按“会话切换”处理 |
| `/name [名称]` | RPC `set_session_name`；无参数时显示当前名称 |
| `/export` | pane `export` 控制命令进入普通队列，校验 `expectedEpoch`/`expectedRevision`；RPC `export_html` 的 `outputPath` 固定在数据目录 `tmp/exports/<128 位随机 base64url id>.html`，`result.exportId` 用于已鉴权的 `GET /api/exports/:id` 下载 |
| `/fork` | 用 `get_fork_messages` 列出可选的用户消息，选中后 RPC `fork` |
| `/clone` | RPC `clone` |
| `/resume` | 打开 pi-pane 的会话列表 |
| `/session` | 显示 `get_state` 和 `get_session_stats` 的信息 |
| `/quit` | 关闭会话 |
| `get_commands` 返回的扩展命令、技能、提示模板 | 原样通过 pane `prompt` 发送；运行中可携带 `delivery: "steer"` 或 `"followUp"`。技能和模板展开后按该方式排队，扩展命令立即执行并忽略送达字段 |
| 终端专用内置命令（如 `/settings`、`/tree`、`/reload`、`/login`、`/import`、`/trust`、`/bug`） | 服务端在启动 pi 之前检查；未托管时直接返回 400 `unsupportedCommand`，提示“pi-pane 不支持 /xxx，请在终端中使用 pi”。已托管时先查询 `get_commands`，存在同名资源命令则允许发送，否则拒绝且不发给模型 |

服务端在 `packages/server/src/pi-commands.ts` 维护终端专用命令名单，依据 pi 1.5.0 的内置命令列表和交互命令分发（1.6.0 的这两处与 1.5.0 相同），排除上表中由 pi-pane 实现的命令。检查覆盖 `prompt`、`steer`、`follow_up` 的实际文本，包括草稿编码结果；同名资源命令的存在性每次查询，不缓存到下一次会话绑定。pane `prompt.delivery` 在服务端映射为 pi RPC 的 `streamingBehavior`，只接受 `"steer"` 和 `"followUp"`；其他控制命令携带此字段时返回 400 `invalidCommand`。字段属于幂等命令内容，不能用同一 `requestId` 改变送达方式。

输入 `/` 时，补全列表包含上表的内置命令和 `get_commands` 返回的命令（显示 `description` 和来源）。会话的扩展重新加载或切换后重新获取。

## 鉴权

**浏览器支持范围**：pi-pane **只支持 Chrome**。其他浏览器（包括 Edge 等 Chromium 内核的）不测、不承诺。

pi-pane 不鉴权：浏览器打开 `http://127.0.0.1:<port>` 直接进入主界面，HTTP 请求和 WebSocket 都不带凭证；服务端只校验请求来源，防止其他网页借用户的浏览器调用接口。以前有配对码与设备签名，2026-12-04 删除，原因是同类工具都不防本机 Agent 冒充、维护成本高，旧实现见 tag `archive/anti-impersonation`。

### 规范源与监听

- 只监听 `127.0.0.1`（端口默认 4319，配置项 `port`）。端口必须是 1–65535 的整数且不在 [Fetch 规范的禁止端口列表](https://fetch.spec.whatwg.org/#port-blocking)中；`0` 表示自动分配，取得实例锁后最多尝试监听 20 次，遇到禁止端口时先关闭监听再重新分配，失败时沿用启动清理流程。
- 只服务规范源 `http://127.0.0.1:<port>`，终端里打印的地址始终用 `127.0.0.1`。
- 规范源 `http://127.0.0.1:<port>` 是浏览器的安全上下文。浏览器界面依赖只在安全上下文中提供的接口：`crypto.randomUUID`（`requestId` 和标签页标识）和 Web Locks（标签页标识、草稿收养和在途提交）。经其他地址（如局域网 IP 的 http）访问既被 `Host` 校验拒绝，也不是安全上下文。

### 请求来源校验

每个 HTTP 请求和 WebSocket 握手都经过同一项检查（`packages/server/src/origin.ts` 的 `checkRequestSource`），不通过时返回 403：

- `Host` 头必须正好是 `127.0.0.1:<port>`，`localhost` 也拒绝，防 DNS 重绑定。
- 带 `Origin` 头时，`Origin` 必须是规范源；不开放 CORS。
- 带 `Sec-Fetch-Site` 头时，只接受 `same-origin` 和 `none`（用户在地址栏输入、打开书签等直接发起的请求）。`cross-site` 和 `same-site` 一律拒绝：同机其他端口的页面与 pi-pane 属于同一站点，浏览器标为 `same-site`。不带 `Origin` 的跨源请求（如其他网页里的 `<img>`、`<link>` 和顶层导航发出的 GET）靠这一条拦住。
- 两个头都没有的请求来自非浏览器客户端（如 curl、pane-bridge），只校验 `Host`。

GET 接口不改变会话、草稿和插件状态，只读取会话、树、面板、附件、导出文件和控制请求的去向（`GET /api/requests/:requestId`）。附带的写入只涉及 pi-pane 自己的图片存储：`GET /api/assets/*` 读取上传图片或缩略图时更新该图片的 `lastUsedAt`（超过 7 天未使用的图片会被清理），`GET /api/blobs/*` 在缓存缺失时从会话文件重建图片缓存。插件的 GET 接口（树分页、面板、插件会话的快照与历史）调用插件的读取方法。

pi-pane 不使用 Cookie，也不在磁盘上保存访问凭证。

### WebSocket

- 握手时做请求来源校验，URL 和握手头里不带凭证。
- 连接建立后，服务端先发一条 `banners`（当前全部插件横幅，并带 `paneProtocol`、`connectionId`），随后对齐插件持久表单，逐条发送 `form`，最后发一条 `formsAligned`；对齐期间仍可处理其他订阅。每次重连都一样，所以横幅与待处理表单不依赖事件缓冲。浏览器在对齐期间保留原有的待处理列表，收到 `formsAligned` 时移除这一批里没有的表单（断线期间已在别处处理、撤回或过期，错过了移除帧），并关闭仍打开着的对应弹窗。浏览器收到 `banners` 后才发送订阅。
- 会话订阅帧为 `{ type: "subscribe", ref, after: StreamCursor }`，取消帧为 `{ type: "unsubscribe", ref }`；`ref.source` 可以是 `pane` 或已启用的插件。每个连接以完整的 `(source, id)` 隔离订阅和慢客户端重同步，插件同名会话不会覆盖主会话。
- 订阅的主会话不在本实例中（如服务端同端口重启后，旧页重连时重发订阅）时，服务端不关闭连接，只向该订阅发一条 `resync` 事件，不登记订阅。浏览器重取快照得到 404，退出该会话、取消订阅，回到会话列表，依赖该会话的弹层（模型、思考级别、分叉、会话信息）随之关闭。重取快照以其他错误失败时，浏览器按 0.5 秒起、最长 5 秒的退避间隔重试，重取成功前不续订，也不应用期间到达的事件，避免订阅、`resync`、重取无间隔地循环。
- 插件树订阅帧为 `{ type: "treeSubscribe", source, after: TreeCursor }`，取消帧为 `{ type: "treeUnsubscribe", source }`。插件负责快照切点和重放边界，服务端转发 `tree` 变更；浏览器按 [树同步规则](plugin-api.md#同步) 合并分页、修订号和 tombstone。
- 心跳帧为 `{ type: "ping" }`，服务端回 `{ type: "pong" }`。二进制帧、无法解析的帧和不认识的帧使服务端以关闭码 4400 关闭连接，浏览器随后重连。
- 插件的同步订阅异常通过现有 `notification` 错误消息报告，只影响该插件的订阅，不关闭承载主会话的共享连接。
- 插件启用（含重新启用）或变为不可用时服务端广播 `plugins`。浏览器据此重读插件列表、各插件目录和树，并丢掉该插件的面板修订号（插件重启后修订号可能从小值重新开始）；没有横幅的插件停用时界面也随之刷新。每次连接建立时浏览器同样丢掉全部面板修订号。
- M3 的 v1 兼容扩展包括 `formRemoved.source`、`panel.source`、`formsAligned` 和 `plugins`。浏览器按 `(source, formId)` 识别持久表单，按 `(source, panelId)` 识别面板的修订号和角标。

### 其他规则

- 所有响应带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`。
- 浏览器不持有插件后台服务（如 pi-agora daemon）的任何凭证，插件在服务端代为访问。
- pi-pane 不检查请求对端的进程（PID）。
- pane-bridge 的回连通道是另一套接口（见“pane-bridge”），回连凭证只能用于 `/bridge/*`。

## 渲染与资源安全

会话内容、工具输出、插件内容都可能来自模型或不可信文件，按不可信内容渲染：

- **Markdown**：禁用原始 HTML（按文本显示）。链接只允许 `http:`、`https:`、`mailto:` 和页面内锚点，其他 scheme（`javascript:`、`data:`、`vbscript:`、`file:` 等）去掉链接只保留文字。外部链接带 `rel="noopener noreferrer"`，在新标签页打开。
- **远程图片**：Markdown 里的远程图片默认不加载，显示为链接“远程图片：<域名>”，用户点击后在新标签页打开。这样模型输出里的图片地址不能在用户不知情时把数据带出去。
- **会话中的图片**：只显示 PNG、JPEG、GIF、WebP，经服务端按哈希提供（见 [image-placeholders.md](image-placeholders.md#历史消息中的图片)）；SVG 等其他类型只显示类型和大小。
- **工具参数、工具结果、差异、扩展对话框文字**：按纯文本显示。
- **CSP**：`default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' blob: data:; connect-src 'self' ws://127.0.0.1:<port>`。不允许内联脚本和 `eval`。
- **附件接口**：`/api/assets/*` 和 `/api/blobs/*` 只按格式校验过的哈希 id 读取 pi-pane 自己的存储目录，不接受文件路径参数，不能读任意本地文件。前端用 `fetch` 取回后转成 `blob:` URL 显示。
- **导出**：`/export` 的输出路径由 pi-pane 指定在自己的临时目录里，下载接口只提供该目录下由本次导出生成的文件。

## 剩余风险

本机任何进程都能调用 pi-pane 的接口。pi-pane 只拦其他网页借浏览器发起的请求（见“请求来源校验”），不区分用户和本机程序：与用户同一系统用户运行的 Agent（主代理和子代理）、pi 扩展和其他程序都能读取会话、发送消息、回答扩展对话框和插件表单、调用插件动作，效果与用户在浏览器里操作相同。插件后台服务需要区分用户和 Agent 时自行处理。真正的隔离需要让 Agent 以另一个系统用户、在沙箱或虚拟机里运行，不在本项目计划内。

其他剩余风险：

- persistent 横幅保存在 `banners.json`，同一系统用户下的程序同样可以删除或改写它；横幅只防提示被静默丢失，不防故意删除。插件启用时会按自己的状态重新设置横幅。
- 终端里运行的 pi 在 pi-pane 打开同一会话之后才开始写入时检测不到。
- 服务端被强杀（SIGKILL）、崩溃或断电时不执行停止流程，内存中的队列镜像和尚未写入的清出草稿随进程丢失；pi 子进程由 hostkit 在下次启动时按身份停止，其队列中的消息也不会被取回。已经写入 `drafts/` 的记录在重启后仍可领取。
- 领取已在服务端执行、响应丢失，且发起的标签页没能再用同一 `requestId` 取到结果时，记录已删除而内容没有交到页面，这批草稿丢失。`requestId` 保存在该标签页的 `sessionStorage` 中，刷新后仍在；标签页随即关闭、服务端在此期间重启（幂等记录只在内存中），或超过幂等记录的保存时间（24 小时）才重试，都属于这种情况。后两种情况下重试得到 `gone`，待取回条去掉这一条。
- 同一会话在两个标签页中打开时，一页看不到另一页正在写的草稿。已关闭标签页的草稿由仍打开同一会话的标签页在 3 秒后收养；没有这样的标签页时，要等之后有标签页打开该会话时才被收养。
- pane-bridge 的 ticket 在同一 pi 进程内可能被其他扩展读到，见“pane-bridge”。

## 插件宿主

- 只加载可信插件：配置文件 `~/.pi/pane/config.json` 的 `plugins` 列表中显式列出的包或路径。npm 包名只从服务端安装位置解析；本地相对路径以配置目录为基准，绝对路径保持不变。启动 cwd 不参与查找，避免不可信项目中的同名包取得插件权限。日志记录解析到的绝对路径与版本；规则以 [插件加载约定](plugin-api.md#插件的加载) 为准。
- 插件运行在服务端进程内，和 pi-pane 有相同的系统权限。
- 插件只能提供声明式 UI（树节点、面板内容、动作、表单、通知），不能向浏览器注入脚本。
- 对插件的调用使用合作式异步超时（默认 10 秒），超时或异常不影响主会话，对应位置显示错误；插件里的同步死循环会卡住整个服务端。是否用 worker 隔离插件待定。

实现集中在 `packages/server/src/plugins/`：`runtime.ts` 负责加载、版本协商和生命周期 fencing，`host.ts` 提供上下文与订阅路由，`operations.ts` 维护事务幂等和持久表单对齐，`banners.ts` 保存横幅与审计。停用或激活失败先使上下文失效，再取消订阅和 hold；迟到的异步回调不能重新写入宿主状态。树与会话的订阅回调共享有效标记，退订时先关闭标记再执行插件清理，旧回调及其错误重同步分支均不能向新订阅发送事件。

### 插件 HTTP 接口

以下接口均受请求来源校验和服务关闭门禁保护。`source`、会话、动作、面板和表单 id 作为独立路径段时需要 URL 编码。插件调用不会通过 pane-bridge 的 `/bridge/*` 接口受理。

| 方法与路径 | 请求与结果 |
| --- | --- |
| `GET /api/plugins` | 返回 `{ plugins }`，包含配置定位符、已识别的来源、协商版本及 `active`、`failed` 或 `disabled` 状态。 |
| `GET /api/plugins/:source/catalog` | 返回 `{ actions, panels, renderers }` 静态目录。 |
| `POST /api/plugins/:source/disable` | 请求带 `connectionId`；停用当前实例中的插件，配置项保持不变。 |
| `POST /api/tree/snapshot`、`GET /api/tree/children` | 主会话来源 `pane` 的按需树；参数和返回类型与下述插件树接口一致，`source = "pane"` 的 WebSocket 树订阅使用同一套游标规则。 |
| `POST /api/plugins/:source/tree/snapshot` | `{ openNodeIds?, recentSince? }`；默认无打开节点、最近七天，返回 `TreeSnapshot`。 |
| `GET /api/plugins/:source/tree/children` | 查询参数 `parentId`、`epoch`、可选 `cursor`、`limit`（默认 50，最多 200）；返回 `TreeChildrenPage`。 |
| `GET /api/plugins/:source/sessions/:id/snapshot` | 返回 `SessionSnapshot`，图片在服务端转换为按哈希引用。 |
| `GET /api/plugins/:source/sessions/:id/history` | 查询参数 `before`、`limit`（默认 50，最多 200）；返回 `HistoryPage`。 |
| `POST /api/plugins/:source/sessions/:id/send` | `{ connectionId, idempotencyKey, input, expectedRevision? }`；返回 `SendResult`。 |
| `POST /api/plugins/:source/sessions/:id/abort` | `{ connectionId, clearQueue: true, expectedRevision? }`；返回 `AbortResult`。 |
| `GET /api/plugins/:source/panels/:id` | 可选查询参数 `nodeId`；返回声明式 `PanelContent`，不加载插件前端代码。 |
| `POST /api/plugins/:source/actions/:id/form` | `{ target? }`；返回 `{ form: FormSpec \| null }`，不进入待处理区。 |
| `POST /api/plugins/:source/actions/:id/invoke` | `{ connectionId, idempotencyKey, target?, input?, formId?, formRevision? }`；返回 `ActionResult`。 |
| `GET /api/forms`、`GET /api/plugins/:source/forms` | 返回全部或某个插件的 `{ forms }`，以 `(source, id)` 隔离，组内按 `(createdAt, id)` 排序。 |
| `POST /api/plugins/:source/forms/:id` | `{ connectionId, idempotencyKey, revision, outcome }`；返回 `FormSubmitResult`。来源由路径确定，不能在请求体中覆盖。 |
| `GET /api/banners/removable` | 返回来源已经移出配置的 persistent `{ banners }`。停用或加载失败的插件不在此列。 |
| `POST /api/banners/remove` | `{ connectionId, source, id, confirmed: true }`；设置页完成二次确认后移除，内容、时间与标签页写入 `plugin-audit.jsonl`。 |

涉及浏览器来源的请求必须提供首个 `banners` 帧里的 `connectionId`。服务端核对它属于仍在线的 WebSocket 连接，再填写 `RequestOrigin`；请求体中的 `origin` 和时间不能覆盖这些字段。

动作、表单和发送使用插件来源内共享的幂等键命名空间。重复且仍在执行时返回 `pending`；等待到期不取消底层调用，迟到的最终结果写回同一记录。插件调用以 `timeout` 或 `pluginTimeout` 错误拒绝时，宿主保留操作身份并返回 `pending`，同键仍可查询，不把超时推断成最终失败。插件已经返回 `pending` 时，同键查询可再次调用插件查询后台状态。最终结果至少保留 24 小时；同键不同内容返回 `idempotencyConflict`。重启后的最终幂等保证由插件及其后台提供，宿主不把内存记录当作持久事务日志。

持久表单在宿主启动、插件树 `reset` 和浏览器连接或重连时对齐；同一插件的并发查询合并，单插件失败隔离。插件在后台重连后应发树 `reset`；浏览器全部断开时，宿主按约定取消订阅，并在下次浏览器连接时对齐列表。

主会话树由 `main-tree.ts` 从会话目录与当前托管状态构建：项目分组保留在快照中，冷历史按 keyset 游标分页；来源级变更缓冲保留最近 2000 条，游标跨 epoch、超前或缓冲缺口均返回 `reset`。主会话保活可以在尚未打开或托管时登记，不会因此启动进程；hold 始终绑定原 `SessionRef`，进程切换后不会迁到新会话。

详见 [plugin-api.md](plugin-api.md#运行方式与超时)。

### 浏览器中的插件界面

浏览器只按 pane 协议的声明式数据显示插件界面，不加载插件脚本。行为规则见 plugin-api.md 的对应各节，前端的分工如下：

| 模块 | 内容 |
| --- | --- |
| `lib/tree-state.ts`、`lib/tree.ts` | 每个来源一棵树：快照、订阅、分页按修订号和 tombstone 合并；冷节点只在父节点完整加载后显示；收到 reset 到新快照之间、或快照重建后，发出较早的分页结果作废；取快照失败时按 1 秒起、最长 10 秒的退避间隔重试。父节点可以属于其他来源（主会话、项目分组或另一个插件），同一父节点下各来源的子节点统一按 `sortKey` 排序。挂在未加载节点下的插件节点触发该来源的快照重取（父节点 id 加入快照请求的 `openNodeIds`；订阅推来的 upsert 和 remove 都重新扫描，删除节点腾出的名额立即用于补取），仍找不到父节点或形成循环时归入“未归属”。`openNodeIds` 由 `TreePins` 维护，合计不超过服务端的 1000 个：浏览器打开过的节点按最近使用保留 200 个；补取的父节点没有节点再引用时移除，请求过一次仍给不出的不再请求，直到该来源 reset 或用户点刷新，达到上限后不再补取新的父节点。“历史（N）”中同一来源的部分按父节点的 `childCount`（随推送更新）扣除已加载的子节点，其他来源的部分按各来源快照的 `foreignChildCounts` 只扣除该来源经快照或分页取到的子节点；`hasChildren` 为 true 而没有 `childCount` 时显示不带数字的“历史”。是否还有历史以分页游标为准：某来源已开始分页且还有下一页时差值不大于 0 也显示不带数字的“历史”，已分页到最后一页的来源不再计入。“未归属”下的冷节点按同一规则计算（`orphanHistory`），包括插件为 `pane:group:unassigned` 本身报告的数目，展开时对该分组分页 |
| `lib/plugins.ts` | `GET /api/plugins` 与各插件的静态目录（动作、面板、自定义消息渲染器），每次连接建立和横幅的来源可用性变化时重读 |
| `lib/plugin-ui.ts` | 持久表单（含重连后的对齐）、横幅、通知、按 `(source, panelId)` 记录的面板修订号（另按节点记录，相邻两次更新指向不同节点时都刷新；每次连接建立后显示中的面板重新拉取，补上断线期间错过的更新）；动作、表单和插件会话发送的提交、幂等键。动作调用和插件会话发送每次是一个操作对象（`lib/operation.ts`），首次请求和之后每次“查询结果”的返回都交给它结算，查询入口在操作结束前始终指向它，同一操作同时只进行一次查询。查询请求本身失败（断网、WebSocket 重连期间连接尚未重新登记导致的 403 `invalidOrigin` 等）只说明这次查询没有成功，不结算原操作，入口保留；持久表单的查询同样处理。发消息、动作和持久表单的提交及其查询都带 75 秒的浏览器超时（`PLUGIN_REQUEST_TIMEOUT_MS`，大于服务端等待插件的 60 秒上限），响应挂起时按结果未知结算，查询超时只说明这次查询没有成功。动作结果带 `openNodeId` 时按发起时的选择代次打开（`lib/navigate.ts` 的 `openFromResult`）：选择代次是导航代次加上用户经 `openNodeById` 发起的选择次数，结果返回前用户已切换会话或节点、或点击了还在等待出现的节点，都不跳转，只提示，也不取消用户正在等待的节点。持久表单从发出提交起记为进行中，关闭弹窗再打开只显示进度和“查询结果”，不能用新的幂等键再交一次；查询到已处理时关闭弹窗。动作的 `confirm` 使用应用内确认框，不用会阻塞页面的 `window.confirm()` |
| `lib/plugin-state.ts` | 不依赖 DOM 的界面规则：通知保留（自动消失的最多 5 条，error 和 sticky 不被挤掉；info 5 秒、warning 8 秒）、横幅排序与折叠、标题栏动作上限、侧栏宽度范围、输入框文字放回 |
| `lib/plugin-session.ts` | 打开的插件节点：按 `open` 取快照、按 `subscribe` 订阅，`resync` 后重取；取快照失败时按 1 秒起、最长 10 秒的退避间隔重试。每次打开对应一个控制对象，旧节点的请求返回后不作用于之后打开的节点。已打开的视图跟随节点能力变化：撤销 `open` 时取消订阅并只显示节点信息和面板，补上 `open` 时取快照；撤销 `subscribe` 只影响以后是否新建订阅，已建立的订阅保持到离开该节点，不补取快照（插件常在会话结束时撤销 `subscribe`，最终状态和最后几条输出晚于树更新到达，仍经这条订阅送来），之后的 `resync` 照常续订；补回 `subscribe` 时还没有订阅才从当前游标订阅，不重取快照；重取快照时，新快照的第一条在已加载的条目中就保留它之前已展开的更早历史（条目树只追加、`parentId` 不变，这些条目都是它的祖先），换了分支时不保留；`send` 能力变化时重取快照，插件只通过树节点改能力、不推 `pane_status` 时只读状态也随之更新；取快照期间（含首次打开）能力再次变化时，在途的快照可能早于这次变化，完成后再取一次。取快照在途时订阅送来的事件先存下：快照到达后按新游标应用，快照已包含的按重复忽略；取快照失败时直接应用到当前内容。同时撤销 `send` 和 `subscribe` 时重取的快照在途，最后几条输出和结束状态因此不丢。发送返回 `conflict` 时先结算（原文立即放回），同时重取快照；发送按钮等这份快照应用后才恢复可用，重发带上最新的 `controlRevision`，重取失败时提示并允许重发。停止只依赖 `abort`，没有 `open` 的节点也能停止 |
| `components/Sidebar.tsx` | 待处理区、合并后的会话树、“＋”菜单、节点右键菜单、侧栏面板、拖动调整宽度（240–480px，保存在 localStorage；视口不超过 760px 时侧栏是固定 280px 的浮层，不显示拖动手柄）。点击会话打开会话视图；点击分组展开或折叠，有适用的节点面板时同时打开；点击资源打开适用的面板。没有名称、首条文本标题为空的主会话显示“（空会话）” |
| `components/PluginSession.tsx` | 插件会话视图：面包屑、标题栏动作（最多 3 个，其余在“⋯”菜单）、输入框或只读条、停止（节点声明 `abort` 且会话没有结束时提供，含排队中的任务）。输入框的草稿、在途提交、待放回记录和提示与主会话共用（`components/ComposerDrafts.tsx`，见“取回草稿的交付”），会话 id 换成 `pluginDraftScope(来源, 节点 id)`。提交前把文字登记为在途提交，再清空输入框。`composer` 动作和普通发送（`sessions.send`）按同一个操作对象结算，规则与主会话一致：只有确定送达（`accepted`、动作 `ok`）时丢弃在途记录；确定没有执行（被拒、失败、控制状态冲突、放弃了后续表单）时原样放回；处理中、服务端等待插件超时、断网、浏览器超时时放回并标记为无法确认是否已经发送，另留“查询结果”：查到已送达时提示用户删去放回的文字，查到没有执行时只提示结果。首次结果回来前刷新或关闭页面时，在途记录由下次挂载该节点输入框的标签页按无法确认放回。代价是插件最终受理时输入框里多出一份原文，由用户删除。停止清出的文字放回该节点的输入框；从只读条停止时存成该节点的待放回记录，节点开放输入、输入框挂载时出现 |
| `components/Panels.tsx` | 面板内容的内置渲染；节点面板（插件节点和主会话共用）；“详情”开关按浏览器记住，视口小于 1100px 时面板是从右侧滑出的抽屉 |
| `components/PluginDialogs.tsx` | 表单弹窗、页面顶部横幅（默认紧凑，超过 3 条时只显示前 2 条插件横幅和“另有 N 条横幅”，`source` 为 `pane` 的横幅始终显示，规则在 `lib/plugin-state.ts` 的 `visibleBanners`）、通知与待查询的操作。通知与 pi-pane 自己的提示同在工作区顶部、会话视图之前的提示列中，各条靠右；提示列在文档流中占位，出现时把会话视图往下推，不盖住横幅、标题栏和其他控件（`app.tsx` 的 `ToastColumn`）。弹窗打开时提示列在遮罩之下，表单弹窗的“查询结果”没有成功时，错误同时显示在弹窗内 |

M3 不渲染 `timeline` 和 `steps` 两类面板，和不认识的类型一样显示“此面板需要更新的 pi-pane”。

## pane-bridge

pane-bridge 是 pi-pane 用 `-e` 加载进每个主会话的 pi 扩展，负责：

- 图片顺序还原（`message_end` 处理器，见 [image-placeholders.md](image-placeholders.md)）；
- 多题表单通道（见 [plugin-api.md](plugin-api.md#主会话里的扩展使用多题表单)）；
- 回报会话切换（`session_before_switch`、`session_shutdown`、`session_start`，见“会话切换”）；
- 项目信任：按服务端下发的决定处理 `project_trust`，进程内切换到新目录时经回连询问，并报告实际的信任状态（见“项目信任”）；
- 会话替换后重新绑定到服务端（见“会话替换后的重绑定”）。

### 回连通道

- 服务端拉起子进程时生成一次性 ticket，经环境变量传入；pane-bridge 第一次加载时读取并兑换成连接凭证，然后从 `process.env` 删除。之后通过 loopback HTTP 与服务端的 `/bridge/*` 接口通信。兑换响应里带着启动配置（如项目信任的决定）。
- 连接凭证绑定到这个托管进程（hostkit 的进程身份）。`/bridge/*` 只能对该进程当前的会话提交表单请求、回报事件、请求信任确认和写锁，这些都是 Agent 级操作；回连凭证不用于 `/api`。进程退出后凭证作废。
- **风险**：在 pane-bridge 删除之前，环境变量对同一进程里先加载的其他扩展可见，它们可以读到并抢先兑换（兑换只能成功一次，pane-bridge 兑换失败时按下一节“会话替换后的重绑定”第 5 步终止该进程）；pane-bridge 删除之前启动的子进程也会继承它。
- **备选（待确认）**：全部经 RPC 的 stdio 通信，不另开 HTTP 通道，就没有环境变量里的 ticket。需要 P0 确认 pi 是否有可以承载双向数据的扩展通道（例如借用扩展 UI 的请求与回应）。

### 会话替换后的重绑定

进程内的 new、resume、fork、clone 和 reload 会拆掉旧的扩展实例、重新实例化扩展；旧实例捕获的 `pi`、`ctx` 在替换后失效（依据：pi `docs/extensions.md` 的“Session replacement lifecycle and footguns”、`dist/core/agent-session-runtime.js`）。pi 以 `moduleCache: false` 加载扩展模块（依据：`dist/core/extensions/loader.js` 第 481–485 行），模块级变量也不能保证保留。此时环境变量里的 ticket 已经删除，新实例不能再兑换。做法：

1. **进程级保存连接**：pane-bridge 第一次兑换后，把连接对象（凭证、服务端地址、启动配置）存在 `globalThis[Symbol.for("pi-pane.bridge")]`。后续实例加载时先查这里，有就复用，不再读环境变量。
2. **实例认证与重绑定**：新实例加载时先用进程级凭证和递增序号认证，服务端立即拒绝旧实例的回连。已认证但未就绪的实例可以协调写锁和查询信任决定，不能接收会话输入。新实例在自己的 `session_start` 里向服务端发送 `bridgeReady`，带上实例序号、当前 `sessionFile` 和 `ctx.isProjectTrusted()`；回应里的 `sessionDir` 是该会话新建会话应用的目录，见[会话列表](#会话列表)一节的存储位置。注意：pi 1.5.x 的 RPC 模式下，会话替换（new、resume、fork、clone）会触发两次 `session_start`（runtimeHost 替换与 RPC rebind 各一次）；pi 1.6.0 起只触发一次（pi #10470）。由于仍支持 1.5.x，pane-bridge 实例必须做幂等处理，复用同一个就绪 Promise，每实例只绑定一次监听、只发一次 `bridgeReady`；服务端也做幂等接收。服务端只接受序号最大的实例，旧实例之后的请求一律拒绝。旧实例在 `session_shutdown` 里注销自己的监听，不关闭进程级连接。
3. **就绪前不恢复输入**：服务端从收到 `session_shutdown`（含 reload）起暂停该进程的控制队列。初始化在状态和条目读取、旧锁释放及持久化之后复查 stopping 与切换代次，只有仍有效的初始化才能提交重绑定并恢复输入。每次拉起都有独立的启动归属标记，随 handle 迁移；就绪回调显式携带来源 handle，事件和退出回调也核对启动归属，旧写者不能修改后来启动的写者。就绪回调早于 start 返回时同样按来源 handle 绑定。
4. **未就绪即终止**：新会话的 `session_start` 之后在就绪超时（暂定 10 秒）内没有收到 `bridgeReady`，或重绑定失败（如进程级连接对象不存在，新实例不自行申请凭证），服务端立即按 hostkit 的流程终止该 pi 进程（`clear_queue` → `abort` → 终止进程树），把会话标为 `interrupted`。界面以只读方式显示会话内容，提供“重启”，重启时用新 ticket 重新拉起。不让进程在暂停状态下存活，也不提供“不用 pane-bridge 继续”：会话写锁靠 pane-bridge 在 `session_before_switch`、`session_shutdown` 时请求，没有它的进程只要还活着，扩展命令或扩展自己的定时器就能切换会话，目标文件会在没有取锁的情况下被 `SessionManager.open()` 打开（依据：[pi-hostkit 设计文档“取得锁的时机”](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md#取得锁的时机)的情况 ③、`dist/core/agent-session-runtime.js` 第 129–135 行）。
5. **首次拉起同样处理**：拉起后 pane-bridge 没有在就绪超时内完成兑换并发出 `bridgeReady`（扩展加载失败、ticket 被抢先兑换、回连失败等）时，服务端不向该进程发送任何输入，按第 4 步终止进程，会话显示原因并提供“重启”。若 ticket 被抢先兑换或非法，pi 直接以退出码 1 退出，服务端遇到启动阶段退出码 1 当成 ticket 或启动失败处理，记下诊断，不自动重试。
6. **超时窗口内的替换**：已认证实例在就绪前仍可协调每个目标的写锁。`session_before_switch` 对 new、resume 均检查回连，`session_before_fork` 同样检查；协调不可用时在可取消的事件中返回 `{ cancel: true }`。new/fork 的实际目标路径在 `session_shutdown` 中登记当前 writer 并持锁，直到切换确认或进程停止。未就绪期间不发送 RPC 输入，就绪超时仍终止写者。

`globalThis` 上的连接对象对同一进程里的其他扩展可见，风险与环境变量里的 ticket 相同（见“回连通道”），连接能做的都只是 Agent 级操作。
## 数据目录

默认 `~/.pi/pane/`，可用环境变量 `PI_PANE_HOME` 覆盖。

```text
~/.pi/pane/
  config.json        # 端口、piPath、插件列表、回收时间等
  plugins/<id>/      # 插件专用目录（仅当前用户可访问）；插件可以在这里保存自己的凭证，如 pi-agora 插件连 daemon 的 Agent 级凭证
  assets/            # 输入框上传的图片，见 image-placeholders.md
  cache/blobs/       # 从会话文件中提取的图片缓存，可以随时删除
  tmp/               # 导出等临时文件
  run/               # 本实例托管进程的身份记录（hostkit 的 ProcessIdentity）；会话写锁的共享记录不在这里，在 ~/.pi/hostkit/locks/
  recovery/          # 不完整遗留写者恢复的诊断；保留并阻止自动拉起
  drafts/            # 停止、关闭或关停时清出、尚未领取的排队草稿，按会话分目录，见“服务端暂存的清出草稿”
  state.json         # 界面状态：打开的会话、侧栏展开状态、已知项目目录
  banners.json       # persistent 横幅（见 plugin-api.md 的“横幅”），写临时文件后原子替换
  runtime-sources.json # 插件配置定位符与来源 id 的持久映射，用于判断遗留横幅能否手动移除
  plugin-audit.jsonl # 浏览器移除遗留横幅的审计记录
```

pi-pane 自己不在磁盘上保存访问凭证和对话内容，对话只在 pi 的会话文件里。例外是清出而尚未领取的排队草稿（`drafts/`），领取后删除，最长保留 30 天。

## 核心功能范围

MVP 包含：

1. 按项目列出会话（尊重 `sessionDir`），新建、打开、只读查看、关闭会话。
2. 聊天流：Markdown 渲染、思考内容折叠、工具调用卡片（参数和结果）、`edit` 的差异显示、压缩分隔标记、自定义消息卡片。
3. 输入框：发送、steer（运行中追加）、follow-up（排队）、停止；图片占位符；斜杠命令与补全。
4. 模型与 thinking 选择（RPC `get_available_models`、`set_model`、`set_thinking_level`）。
5. 上下文用量和费用显示（RPC `get_session_stats`）。
6. pi 原生扩展 UI：select、confirm、input、editor、notify、setStatus、setWidget（文本）、setTitle、set_editor_text；项目信任询问。
7. 请求来源校验：只接受规范源和非浏览器客户端的请求。
8. 插件接口：会话树、面板、动作、表单、通知；子会话的实时流和存档查看。

## 明确不做

- 终端、Git 面板、文件编辑器、canvas、设备中心、审批规则引擎、定时任务。
- 区分用户和本机 Agent 的鉴权（见“剩余风险”）。
- 子代理、会议等业务逻辑（由插件提供）。
- 第三方插件的前端代码、插件市场。
- 公网访问、多用户。
- 与外部写者同时写同一会话（多个标签页共享同一托管会话，但不做冲突合并）。
- pi TUI 的自定义组件（`ctx.ui.custom()` 在 RPC 模式下不可用，依据：pi `docs/rpc-extension-ui.md`）。
- 在界面里导航会话树的任意分支（`/tree`）。

## 以后可能做

- 按 loopback 连接查出请求对端的进程，作为审计信息。
- 插件的 worker 隔离（见“插件宿主”）。
