// 浏览器与 pi-pane 服务端之间的 HTTP/WebSocket 数据类型。
// 会话事件流和条目沿用 plugin-api.md 的 pane 协议；本文件定义协议之外、由服务端从 pi 原始形状转换而来的结构。
// 前端只以 `import type` 引用本文件，pi 的 RPC 信封只出现在服务端。
import type {
  BannerState, DraftNode, FormRemovedReason, FormSpec, NodeStatus, PaneNotification, PanelUpdate, SessionRef, SessionSnapshot, TreeChange,
} from "@pi-pane/plugin-api";

/** 会话列表的一行。不含消息全文等大字段。 */
export interface PaneSessionListItem {
  sessionFile: string;
  id: string;                      // pi 会话 id
  cwd: string;
  name?: string;                   // 用户设置的会话名称
  title: string;                   // 首条用户消息的前 200 个字符；没有时为空字符串
  createdAt: string;               // ISO 时间
  modifiedAt: string;              // ISO 时间
  messageCount: number;
  parentSessionFile?: string;
  hosted: boolean;                 // 是否有 pi 进程托管
  status?: NodeStatus;             // 已在服务端登记时的状态
}
export interface PaneSessionList { sessions: PaneSessionListItem[] }

/**
 * 主会话树（source = "pane"）的会话节点在协议字段之外附带的信息，字段名为 paneSession。插件的节点没有该字段。
 * 侧栏用它显示修改时间、按文件打开会话，并隐藏尚未写入存档的空会话。
 */
export interface PaneSessionNodeInfo {
  sessionFile: string;
  cwd: string;
  modifiedAt?: string;             // 会话内容的修改时间（ISO），打开和订阅不改变它
  stored: boolean;                 // 存储目录中已有该会话
  untitled: boolean;               // 没有名称，也没有首条用户文本
}

export type PaneThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface PaneModel {
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  images: boolean;                 // 是否接受图片输入
  contextWindow?: number;
}

export interface PaneSessionState {
  sessionId: string;
  sessionFile: string;
  sessionName?: string;
  model?: PaneModel;
  thinkingLevel?: PaneThinkingLevel;
  running: boolean;
  compacting: boolean;
  pendingMessages: number;
}

export interface PaneCommand {
  name: string;                    // 不含前导 "/"
  description?: string;
  source: "extension" | "prompt" | "skill";
  scope?: "user" | "project" | "temporary";
}

export interface PaneSessionStats {
  messages: { user: number; assistant: number; toolCalls: number; total: number };
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;                    // 美元
  context?: { tokens: number | null; window: number; percent: number | null };
}

export interface PaneForkPoint { entryId: string; text: string }

/** POST /api/sessions/:id/query 的请求与响应。 */
export type PaneQueryType = "state" | "models" | "commands" | "stats" | "forkPoints";
export interface PaneQueryResults {
  state: PaneSessionState;
  models: { models: PaneModel[] };
  commands: { commands: PaneCommand[] };
  stats: PaneSessionStats;
  forkPoints: { points: PaneForkPoint[] };
}

/** GET /api/sessions/:id/snapshot 与打开会话的响应。 */
export interface PaneSessionView extends SessionSnapshot {
  cwd: string;
  sessionFile: string;
  // 会话视图标题栏的标题：会话名称，没有名称时为首条文本标题，与会话列表和主会话树取同一来源；两者都为空时为空字符串。
  title: string;
  hosted: boolean;
  state?: PaneSessionState;        // 托管后最近一次读取的状态
  projectTrusted?: boolean;        // pane-bridge 报告的实际信任结果
  holds: { source: string; reason: string }[];
}
export interface PaneOpenResult extends PaneSessionView {
  diagnostics?: string[];
  heldBy?: string;                 // 写锁持有者，如 "pi-agora"
  warning?: "recentModification";
}

/**
 * GET /api/requests/:requestId 的响应：控制请求的去向（architecture.md“会话切换”）。sessionId 是请求最后落到的会话，
 * 请求引起会话切换（冷启动的发送、new_session、fork、clone）时是切换到的会话；settled 表示请求已结束，并且不会再引起切换。
 * 服务端没有这个请求的记录（不是控制请求、没收到、已过期或服务端重启过）时 sessionId 为 null、settled 为 true，浏览器按发起请求的会话处理。
 */
export interface PaneRequestLanding { sessionId: string | null; settled: boolean }

/** POST /api/sessions/:id/control 的请求。命令名沿用 development.md 的控制命令表。 */
export type PaneControlCommand =
  | { type: "prompt"; message?: string;
      // 会话运行中发送技能、提示模板等经 prompt 展开的输入时使用；扩展命令立即执行，忽略此字段。
      delivery?: "steer" | "followUp" }
  | { type: "steer" | "follow_up"; message?: string }
  | { type: "stop" }
  | { type: "close"; confirmHolds?: boolean }
  | { type: "restart"; assumeNoWriter?: boolean }
  | { type: "set_model"; provider: string; modelId: string }
  | { type: "set_thinking_level"; level: PaneThinkingLevel }
  | { type: "compact"; customInstructions?: string }
  | { type: "new_session" }
  | { type: "fork"; entryId: string }
  | { type: "clone" }
  | { type: "set_session_name"; name: string }
  | { type: "export" };
export interface PaneControlRequest {
  requestId: string;
  expectedEpoch: string;
  expectedRevision: number;
  command: PaneControlCommand;
  draft?: DraftNode[];
}

/** 控制命令的结果。HTTP 等待到期为 pending，用同一 requestId 重新提交查询当前状态。 */
export type PaneControlResult =
  | { status: "accepted"; snapshot: PaneSessionView; result?: PaneCommandOutcome }
  // uncertainDrafts：归属不明、可能已经发送的原草稿，来自扩展改写或追加队列，或 clear_queue 结果未知时按队列镜像取回的全部草稿；
  // 浏览器放在 clearedDrafts 之后放回输入框并提示用户检查。
  // draftsRecord：清出的草稿已保存为该会话的服务端记录（id 为请求的 requestId），浏览器领取后放回，不直接使用 clearedDrafts；
  // 没有草稿或保存失败时省略，浏览器直接放回结果中的草稿。
  | { status: "done"; clearedText: string[]; clearedDrafts: DraftNode[][]; uncertainDrafts?: DraftNode[][]; draftsRecord?: string }
  | { status: "nothingToStop" }
  | { status: "pending" };
/** 输入类命令的处理方式与其他命令的附加结果。 */
export interface PaneCommandOutcome {
  handled?: boolean;               // 输入被扩展的输入处理器消费，不进入队列
  cancelled?: boolean;             // new_session、fork、clone 被扩展取消
  exportId?: string;               // export 的下载标识，见 GET /api/exports/:id
}

/**
 * 服务端保存的清出草稿（GET /api/sessions/:id/drafts）：停止、关闭、服务端关停或写者停止时从 pi 队列清出、尚未被领取的草稿。
 * 浏览器用 POST /api/sessions/:id/drafts/:recordId/claim 的 {requestId} 领取，领取原子地删除记录并返回内容。
 * reason 为 stop、close 时 id 是发起请求的 requestId；shutdown 为服务端关停，exit 为写者因其他原因停止。
 */
export interface PaneSavedDrafts {
  id: string;
  reason: "stop" | "close" | "shutdown" | "exit";
  at: string;                      // ISO 时间
  drafts: { nodes: DraftNode[]; uncertain: boolean }[];
}
export interface PaneSavedDraftsList { records: PaneSavedDrafts[] }
/** 领取的结果：claimed 时记录已删除、内容交给本次请求；gone 表示记录已被领取、已过期或不存在。 */
export type PaneClaimResult = { status: "claimed"; record: PaneSavedDrafts } | { status: "gone" };

/** 错误响应体；HTTP 状态码见 architecture.md。 */
export interface PaneErrorBody { error: string; message: string }

/** pi 扩展 UI 请求，经 WebSocket `ui_request` 推送。对话框带 expiresAt 时到期由 pi 按默认值处理。 */
export type PaneUiRequest =
  | { id: string; kind: "select"; title: string; options: string[]; expiresAt?: string }
  | { id: string; kind: "confirm"; title: string; message?: string; expiresAt?: string }
  | { id: string; kind: "input"; title: string; placeholder?: string; expiresAt?: string }
  | { id: string; kind: "editor"; title: string; prefill?: string; expiresAt?: string }
  | { id: string; kind: "notify"; message: string; level: "info" | "warning" | "error" }
  | { id: string; kind: "status"; key: string; text?: string }
  | { id: string; kind: "widget"; key: string; lines?: string[]; placement: "aboveEditor" | "belowEditor" }
  | { id: string; kind: "title"; title: string }
  | { id: string; kind: "editorText"; text: string };

/** POST /api/sessions/:id/ui 的请求；省略 answer 表示取消对话框。 */
export interface PaneUiAnswerRequest {
  requestId: string;
  expectedEpoch: string;
  id: string;
  answer?: { value: string } | { confirmed: boolean };
}
export type PaneUiAnswerResult = { status: "done" } | { status: "alreadyHandled" };

export interface PaneTrustRequest { id: string; cwd: string; expiresAt: string }

/** GET /api/plugins 的一项。 */
export interface PanePluginState {
  locator: string;
  source?: string;
  displayName?: string;
  state: "active" | "failed" | "disabled";
  error?: string;
  paneProtocol?: number;
}

/** 服务端经 WebSocket 推送给浏览器的消息。 */
export type PaneServerMessage =
  // 连接建立后的第一条消息。
  | { type: "banners"; banners: BannerState[]; paneProtocol: number; connectionId: string }
  | { type: "banner"; banner: BannerState }
  | { type: "bannerCleared"; source: string; id: string }
  | { type: "tree"; source: string; change: TreeChange }
  | { type: "panel"; source: string; update: PanelUpdate }
  | { type: "form"; form: FormSpec }
  | { type: "formsAligned" }
  | { type: "plugins"; source: string; active: boolean }   // 插件启用（含重新启用）或变为不可用
  | { type: "formRemoved"; source: string; formId: string; reason: FormRemovedReason }
  | { type: "notification"; notification: PaneNotification }
  | ({ type: "session" } & import("@pi-pane/plugin-api").SessionStreamEvent)
  | { type: "ui_request"; ref: SessionRef; request: PaneUiRequest }
  | { type: "ui_resolved"; ref: SessionRef; id: string; reason: "answered" | "cancelled" | "expired" | "closed" }
  | { type: "project_trust"; request: PaneTrustRequest }
  | { type: "project_trust_resolved"; id: string }
  // 已订阅会话的清出草稿记录有增删（订阅生效后另补推一次），浏览器重新读取 GET /api/sessions/:id/drafts。
  | { type: "drafts_changed"; ref: SessionRef }
  | { type: "pong" };
