# pi-pane

pi-pane 是 [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) 编码智能体的轻量 Web 界面。它在浏览器里显示和操作 pi 会话；子代理、会议等功能由插件提供，pi-pane 只提供通用的显示接口。

> **当前状态：M1–M3 已实现。** 可以在 Chrome 里配对后查看、新建、切换会话，发送消息、看流式回复、停止，使用斜杠命令、图片占位符和 pi 扩展对话框。可信插件可以在侧栏会话树中挂节点，提供只读子会话与实时流、面板、动作、持久表单与待处理区、通知、横幅和用户在场确认；与 pi-agora 的浏览器联调测试在 pi-agora 仓库。M4（会议进度与 board 面板）尚未实现，插件提供这两种面板时显示“此面板需要更新的 pi-pane”。开发与验收说明见 [docs/development.md](docs/development.md)。

## 为什么要做

pi 在终端里工作得很好，但有几件事终端做不好：

- **图文混排**：终端里只能把图片附在消息末尾，无法写“看这张图[Image #1]，再对比[Image #2]”并让模型按这个顺序收到图文。
- **多个会话一起看**：主代理派出子代理、召开会议后，同时有多条会话在运行。终端一次只能看一条，pi-pane 的侧栏会话列表支持切换主会话；子会话树与实时流由插件通过插件接口提供。
- **需要用户回应的事不被淹没**：持久表单与“待处理”区集中显示插件转给用户的事项（如子代理的提问、会议的决策请求），并在关闭浏览器后保留。pi 扩展弹出的选择、确认框不进“待处理”区，在所属会话里弹出；没有浏览器连接时保留，下次打开该会话时再弹出。
- **区分用户和 Agent**：子代理和用户以同一个系统用户运行，能读到磁盘上的任何凭证。浏览器提供设备密钥管理和签名能力；用户在场确认流程供 pi-agora 这类插件区分用户级操作和 Agent 的操作。

pi-pane 不替代终端：会话仍然是 pi 自己的会话文件，在终端和 pi-pane 之间可以来回打开。

## 功能范围

以下为完整 MVP 的范围。除 M4 的会议进度（`steps`）和 board（`timeline`）面板外均已实现；这两种面板目前显示“此面板需要更新的 pi-pane”。

- **托管主会话**：每个打开的会话对应一个 `pi --mode rpc` 子进程，加载你自己的 pi 扩展、技能和配置，和在终端里运行 pi 一样。没在运行的会话可以只读查看，第一次发送时再启动。
- **聊天**：Markdown、思考内容折叠、工具调用卡片、`edit` 差异显示、压缩分隔标记；发送、运行中追加（steer）、排队（follow-up）、停止（排队中的消息退回输入框）；切换模型和 thinking；查看上下文用量和费用。
- **斜杠命令**：`/compact`、`/model`、`/new`、`/name`、`/fork`、`/export` 等常用的内置命令，以及扩展命令、技能和提示模板的补全。
- **图片占位符**：图片可以插在文字中的任意位置，如 `看看这张图[Image #1]，再对比[Image #2]`，模型按这个顺序收到图文。
- **pi 扩展对话框**：扩展调用的选择、确认、输入、编辑对话框和通知在浏览器里显示；项目信任询问也在浏览器里确认。
- **插件接口**：插件可以向侧栏会话树添加节点（如主对话下挂的子代理、会议），提供面板、动作按钮、多题表单、通知、常驻横幅和用户在场确认。子会话可以点开看实时流，结束后看完整存档。

不包含终端、Git、文件编辑器、canvas、设备中心、审批规则引擎和定时任务。

## 运行环境与安全

- Node.js 24 及以上；pi 1.5.0 及以上的正式版，依次从配置项 `piPath`、pi 官方安装脚本的安装目录、全局 npm 目录查找。低于 1.5.0 或预发布版的 pi 拒绝启动。已测过的 pi 次版本线见 [`packages/server/pi-versions.json`](packages/server/pi-versions.json)；其他版本照常运行，终端打一行警告，浏览器顶部显示“pi <版本> 未测过”的常驻横幅，详见 [docs/architecture.md](docs/architecture.md#pi-版本与定位)。
- Windows、macOS、Linux 同时支持。
- 浏览器只支持 Chrome；其他浏览器（含 Edge 等 Chromium 内核）不测、不承诺。
- 只监听 `127.0.0.1`，浏览器只能用 `http://127.0.0.1:<端口>`（默认 4319）访问。
- 启动时终端里显示一次性配对码；浏览器用它登录，凭证只留在浏览器标签页里，不写入磁盘，也不用 Cookie。
- 端口改变、换浏览器或清除浏览器数据后，浏览器的设备密钥会变，插件（如 pi-agora）会要求重新批准这台设备。

- 这些措施只拦低成本的冒充和误操作。Agent 与你是同一个系统用户、在同一个桌面会话里，可以借系统自动化向终端输入、替你在浏览器里点确认。需要真正隔离时，要让 Agent 以另一个系统用户、在沙箱或虚拟机里运行，这不在本项目计划内。

细节见 [docs/architecture.md](docs/architecture.md#鉴权)，剩余风险见 [docs/architecture.md](docs/architecture.md#剩余风险)。

## 和 pi-agora 的关系

| 项目 | 职责 |
| --- | --- |
| pi-pane（本仓库） | 轻量 Web 界面：托管主会话、聊天流、图片占位符、通用插件接口 |
| pi-agora | 协作引擎：子代理、共享桌面（board）、会议、提问与答复、全量对话存档；可以不装 pi-pane 单独使用 |

pi-pane 不认识“子代理”“会议”，也不依赖 pi-agora。pi-agora 提供一个 pi-pane 插件，通过通用接口显示子会话树、待处理事项等。board（`timeline`）和会议进度（`steps`）面板属于 M4，目前显示“此面板需要更新的 pi-pane”。两者共用平台相关的包 [pi-hostkit](https://github.com/PosvdM/pi-hostkit)（进程管理、锁、路径规范化等）。它是独立仓库，权威设计见其 [docs/design.md](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md)。

- 插件接口（pane 协议）以本仓库的 [docs/plugin-api.md](docs/plugin-api.md) 为准，所有插件共用。
- agora 后台服务的 HTTP API、agora 数据如何映射到插件接口，以 pi-agora 仓库的 `docs/integration.md` 为准。

## 组成

```text
packages/
  server/             服务端：会话托管、鉴权、WebSocket、附件、插件宿主
  web/                前端
  bridge-extension/   加载进每个主会话的 pi 扩展：图片顺序还原、会话切换回报、项目信任决定
  plugin-api/         插件接口和 pane 协议类型（@pi-pane/plugin-api）
```

## 开发运行

需要 Node.js 24 及以上、npm、pi 1.5.0 及以上的正式版，以及构建 pi-hostkit 原生模块所需的 Python 和 C/C++ 工具链。

```sh
npm ci
npm test
npm start
```

`npm test` 之前会运行 `npm run build`，它同时构建服务端和 `packages/web` 的前端。`npm start` 默认监听 `127.0.0.1:4319`，终端显示一次性配对地址，在 Chrome 中打开即可登录；在终端按 Enter 生成新的配对码。配置文件为 `~/.pi/pane/config.json`，可设置 `piPath`、`port`、`idleReclaimMs`、`webRoot` 和 `plugins`；`PI_PANE_HOME` 可覆盖数据目录。`plugins` 只填写可信服务端插件的 npm 包名或本地目录，因为插件与服务端有相同的系统权限，不是沙箱。npm 包从 pane 安装位置查找，相对本地目录以配置目录为基准，启动 cwd 不参与解析。加载约定见 [插件接口](docs/plugin-api.md#插件的加载)，接口与测试入口见 [开发文档](docs/development.md)。

界面操作：

- 输入框中 Enter 发送，Shift+Enter 换行；会话运行中 Enter 为追加（steer），Alt+Enter 为排队（follow-up）。“停止”会清空排队并中止当前回复，排队中的消息退回输入框。在终端按 Ctrl+C 关闭 pi-pane 时，排队中的消息保存在数据目录中；重启并重新配对后打开该会话，输入框上方的待取回条列出这些消息，点“放回输入框”放回，或点“放弃”。停止时页面刷新、关闭或断网，清出的消息同样出现在待取回条中。放回时网络中断、结果不明的消息在本标签页的待取回条中标“领取结果未知”，刷新后仍在，点“重试”取回。
- 输入框草稿按标签页分别保存，刷新后仍在。同一会话在两个标签页中打开时，两页的草稿各自独立；关闭的标签页中未发送的草稿，几秒后放进仍打开该会话的另一个标签页的输入框；没有这样的标签页时，在之后打开该会话的标签页中放回。
- 输入 `/` 显示命令补全。粘贴、拖入或点“添加图片”在光标处插入图片，图片编号随位置自动更新。

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | pi 版本与定位、会话托管（写锁、会话切换、项目信任、停止）、数据流与重连、斜杠命令、鉴权、渲染安全、剩余风险、插件宿主、pane-bridge、明确不做的功能 |
| [docs/plugin-api.md](docs/plugin-api.md) | 插件接口与 pane 协议（权威定义）：会话树、会话视图、面板、动作、表单、通知、横幅、用户在场确认的类型和规则、版本协商，以及 pi 原生扩展 UI 的适配 |
| [docs/image-placeholders.md](docs/image-placeholders.md) | 图片占位符：输入框行为、上传与存储、保持图文顺序的做法、P0 验证清单 |
| [docs/roadmap.md](docs/roadmap.md) | P0、MVP 切分、工程量、明确不做、主要风险 |
| pi-agora 仓库 `docs/integration.md` | agora 后台服务的 HTTP API 和 agora 到本插件接口的映射 |
| [pi-hostkit 仓库 `docs/design.md`](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md) | 共享包 pi-hostkit 的权威设计：定位 pi、RPC 传输、进程树终止、锁、目录权限、路径规范化 |
