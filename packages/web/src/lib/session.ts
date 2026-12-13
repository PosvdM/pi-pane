// 当前打开的会话：取快照、订阅事件、发送控制命令、处理冲突与会话替换。
import { api, ApiError, newId } from "./api.ts";
import { apply, fromSnapshot, prependHistory, type Entry, type ModelState } from "./session-model.ts";
import { deliverRestored, type Handoff } from "./restored.ts";
import { closePluginView } from "./plugin-session.ts";
import { awaitSaved, claimSaved, recordDrafts } from "./saved-drafts.ts";
import { Store } from "./store.ts";
import { ask, emptyUi, extensionUi, toast } from "./ui-state.ts";
import * as ws from "./ws.ts";
import type {
  DraftNode, PaneCommand, PaneControlCommand, PaneControlResult, PaneOpenResult, PaneQueryResults, PaneQueryType,
  PaneSessionStats, PaneSessionView,
} from "./types.ts";

export interface Current {
  id: string;
  model: ModelState | null;
  loading: boolean;
  error?: string;
  warning?: "recentModification";
  heldBy?: string;
  stats?: PaneSessionStats;
  commands?: PaneCommand[];
  /** 自动跟随打开失败、重试已到期：显示“重试”按钮。 */
  retry?: boolean;
}
export const current = new Store<Current | null>(null);

/** 扩展用 set_editor_text 设置的输入框文字。 */
export const editorText = new Store<{ sessionId: string; text: string; seq: number } | null>(null);

let unsubscribe: (() => void) | null = null;
/** 正在重取快照的会话与导航代次；只屏蔽同一会话、同一次导航的事件。 */
let reloading: { id: string; nav: number; promise: Promise<void> } | null = null;
/** 导航代次：每次打开会话加 1，只有最后一次导航的响应能写入当前会话。 */
let nav = 0;
const retiredEpochs = new Set<string>();
/** 本标签页发起了会切换会话的操作（首次发送、/new、/fork、/clone）：截止时间前收到替换事件时自动跟随。 */
let followUntil = 0;
/** 跟随窗口所属的导航代次；离开该导航后窗口失效。 */
let followNav = -1;
const FOLLOW_WINDOW_MS = 15000;
/** 自动跟随打开新会话时，快照请求失败后重试的总时长。 */
const FOLLOW_RETRY_MS = 30000;
/** 控制请求遇到网络错误时，用同一 requestId 重试的最长时间。 */
const NETWORK_RETRY_MS = 120000;

const LAST_SESSION_KEY = "pi-pane.lastSession";

/**
 * 冷启动发送以来本页的导航轨迹，每次发送一条：每次导航追加一站，id 为它去的会话。openFile 响应前为 undefined（未定），
 * 打开失败、离开主会话（detach）为 null。控制结果带新会话时据此判断本页是否一直跟在新会话上（Handoff）。
 */
type Stop = { id: string | null | undefined };
const trails = new Set<Stop[]>();
function depart(id: string | null | undefined): Stop {
  const stop: Stop = { id };
  for (const trail of trails) trail.push(stop);
  return stop;
}
/** 交接到 target 的条件：发送后的每次导航都去了 target（包括重试、从侧栏再次打开它）。 */
function handoff(trail: Stop[], target: string): Handoff {
  return {
    target,
    intact: () => trail.every((stop) => stop.id === target),
    broken: () => trail.some((stop) => stop.id !== undefined && stop.id !== target),
    release: () => { trails.delete(trail); },
  };
}

function setModel(id: string, view: PaneSessionView, extra: Partial<Current> = {}): void {
  const previous = current.get();
  const keep = previous?.id === id ? { stats: previous.stats, commands: previous.commands, warning: previous.warning, heldBy: previous.heldBy } : {};
  const model = fromSnapshot(view);
  current.set({ id, model, loading: false, ...keep, ...extra });
}

function attach(id: string): void {
  unsubscribe?.();
  unsubscribe = ws.subscribe(id, () => current.get()?.model?.view.cursor ?? { epoch: "", seq: 0 }, (record) => onEvent(id, record));
  sessionStorage.setItem(LAST_SESSION_KEY, id);
}

let stateTimer: ReturnType<typeof setTimeout> | undefined;
/** 名称、模型、思考级别可能由其他标签页或扩展改变：控制 revision 变化或会话信息变化后重新读取状态。 */
function scheduleStateRefresh(): void {
  clearTimeout(stateTimer);
  stateTimer = setTimeout(() => { void refreshState(); }, 200);
}

function onEvent(id: string, record: Parameters<typeof apply>[1]): void {
  const state = current.get();
  if (!state || state.id !== id || !state.model || (reloading?.id === id && reloading.nav === nav)) return;
  if (reloadRetry?.timer && reloadRetry.id === id && reloadRetry.nav === nav) return;
  const revision = state.model.view.controlRevision;
  if (retiredEpochs.has(record.cursor.epoch)) return;
  const result = apply(state.model, record);
  if (result === "resync") { void reload(); return; }
  if (result !== "applied") return;
  const event = record.event as any;
  if (event.type === "pane_session_replaced") {
    if (Date.now() < followUntil && followNav === nav) { followUntil = 0; void open(event.newRef.id, true); return; }
  }
  // 写者退出后不能再查询运行态；先重取快照，避免托管标志更新前发送统计或状态查询。
  if (event.type === "pane_status" && event.readonly === true && state.model.view.hosted) {
    clearTimeout(stateTimer);
    void reload(); current.touch();
    return;
  }
  if (event.type === "pane_status" && event.status === "idle") void refreshStats();
  if (state.model.view.hosted && (state.model.view.controlRevision !== revision || ["session_info_changed", "model_select", "thinking_level_select", "model_changed", "thinking_level_changed"].includes(event.type))) scheduleStateRefresh();
  current.touch();
}

/**
 * 快照重取以非 404 失败后的重试：同一会话、同一导航内延迟逐次加倍，最长 5 秒。
 * 重取成功前不续订：服务端对未登记会话的订阅和不连续的游标都会回 resync，立即续订会使订阅、resync、重取无间隔地循环。
 * 等待重试期间到达的事件也不应用（本地模型已过时，下一次快照会包含它们），避免每条事件都绕过退避立即重取。
 */
let reloadRetry: { id: string; nav: number; delay: number; timer: ReturnType<typeof setTimeout> | null } | null = null;
function cancelReloadRetry(): void { if (reloadRetry?.timer) { clearTimeout(reloadRetry.timer); reloadRetry.timer = null; } }

/** 重新取快照并以新游标续订。 */
export function reload(): Promise<void> {
  const state = current.get(); if (!state) return Promise.resolve();
  if (reloading && reloading.id === state.id && reloading.nav === nav) return reloading.promise;
  const id = state.id; const epoch = state.model?.view.cursor.epoch; const mine = nav;
  cancelReloadRetry();
  const promise = (async () => {
    try {
      const view = await api<PaneSessionView>(`/api/sessions/${encodeURIComponent(id)}/snapshot`);
      if (current.get()?.id !== id || nav !== mine) return;
      if (epoch && epoch !== view.cursor.epoch) retiredEpochs.add(epoch);
      reloadRetry = null;
      const replaced = current.get()?.model?.replaced;
      setModel(id, view);
      if (replaced && current.get()?.model) current.get()!.model!.replaced = replaced;
    } catch (error) {
      if (current.get()?.id === id && nav === mine) {
        if (error instanceof ApiError && error.status === 404) {
          // 会话已不在本实例中（如服务端重启后旧页重连）：退出该会话，取消订阅，回到会话列表。
          sessionStorage.removeItem(LAST_SESSION_KEY);
          detach();
          return;
        }
        current.set((s) => s && { ...s, error: (error as Error).message });
        const delay = reloadRetry?.id === id && reloadRetry.nav === mine ? Math.min(5000, reloadRetry.delay * 2) : 500;
        const retry: NonNullable<typeof reloadRetry> = { id, nav: mine, delay, timer: null };
        retry.timer = setTimeout(() => { retry.timer = null; if (reloadRetry === retry && current.get()?.id === id && nav === mine) void reload(); }, delay);
        reloadRetry = retry;
      }
      return;
    } finally { if (reloading?.id === id && reloading.nav === mine) reloading = null; }
    // 导航已经换了会话时，新会话的订阅不受这次重取影响。
    if (current.get()?.id !== id || nav !== mine) return;
    ws.resubscribe(id);
    current.touch();
  })();
  reloading = { id, nav: mine, promise };
  return promise;
}

/**
 * 打开已登记的会话（按会话 id）。follow：本页发起的操作换了会话后自动跟随（替换事件或控制响应），快照请求以非 404 失败时
 * 退避重试，期间本页导航到别处就停。共 FOLLOW_RETRY_MS：每次请求到截止时间就中止，退避醒来也先查截止时间；到期后显示错误和“重试”按钮。
 */
export async function open(id: string, follow = false): Promise<void> {
  const mine = ++nav; depart(id);
  closePluginView();
  current.set({ id, model: null, loading: true });
  const giveUp = Date.now() + FOLLOW_RETRY_MS;
  const expired = (error: string) => current.set({ id, model: null, loading: false, error, retry: true });
  for (let delay = 500; ; delay = Math.min(5000, delay * 2)) {
    try {
      const view = await api<PaneSessionView>(`/api/sessions/${encodeURIComponent(id)}/snapshot`, undefined, follow ? AbortSignal.timeout(Math.max(0, giveUp - Date.now())) : undefined);
      if (nav !== mine) return;
      setModel(id, view);
      attach(id);
      void refreshAuxiliary();
      return;
    } catch (error) {
      if (nav !== mine) return;
      if (error instanceof ApiError && error.status === 404) {
        // 服务端重启后会话登记丢失，需要从会话列表重新打开。
        sessionStorage.removeItem(LAST_SESSION_KEY);
        current.set(null);
        return;
      }
      const message = (error as Error).message;
      if (!follow) { current.set({ id, model: null, loading: false, error: message }); return; }
      if (Date.now() + delay >= giveUp) { expired(message); return; }
      current.set({ id, model: null, loading: false, error: message });
      await new Promise((r) => setTimeout(r, delay));
      if (nav !== mine) return;
      if (Date.now() >= giveUp) { expired(message); return; }
    }
  }
}

/** 主界面卸载或打开插件节点时：导航代次加一，取消订阅并清空当前会话，在途的打开、重取和控制结果不再改动视图。 */
export function detach(): void {
  nav++; depart(null);
  cancelReloadRetry(); reloadRetry = null;
  unsubscribe?.(); unsubscribe = null;
  current.set(null);
}

/** 从会话列表打开，或在项目目录下新建（sessionFile 省略）。 */
export async function openFile(cwd: string, sessionFile?: string, fork = false): Promise<void> {
  const mine = ++nav; const stop = depart(undefined);
  closePluginView();
  current.set({ id: "", model: null, loading: true });
  try {
    const result = await api<PaneOpenResult>("/api/sessions/open", { requestId: newId(), cwd, ...(sessionFile ? { sessionFile } : {}), ...(fork ? { fork: true } : {}) });
    stop.id = result.ref.id;
    if (nav !== mine) return;
    const id = result.ref.id;
    setModel(id, result, { warning: result.warning, heldBy: result.heldBy });
    attach(id);
    void refreshAuxiliary();
  } catch (error) {
    stop.id = null;
    if (nav === mine) current.set({ id: "", model: null, loading: false, error: (error as Error).message });
  }
}

export function lastSessionId(): string | null { return sessionStorage.getItem(LAST_SESSION_KEY); }

export async function loadOlder(): Promise<void> {
  const state = current.get(); const model = state?.model; const before = model?.view.historyBefore;
  if (!state || !model || !before) return;
  try {
    const page = await api<{ entries: Entry[]; historyBefore: string | null }>(`/api/sessions/${encodeURIComponent(state.id)}/history?before=${encodeURIComponent(before)}&limit=50`);
    if (current.get()?.model !== model) return;
    prependHistory(model, page.entries, page.historyBefore);
    current.touch();
  } catch (error) {
    if (error instanceof ApiError && error.code === "historyChanged") void reload();
    else toast((error as Error).message, "error");
  }
}

export async function query<T extends PaneQueryType>(type: T): Promise<PaneQueryResults[T] | null> {
  const state = current.get(); if (!state?.model?.view.hosted) return null;
  return api<PaneQueryResults[T]>(`/api/sessions/${encodeURIComponent(state.id)}/query`, { type });
}

async function refreshStats(): Promise<void> {
  const id = current.get()?.id;
  try { const stats = await query("stats"); if (stats && current.get()?.id === id) current.set((s) => s && { ...s, stats }); }
  catch { /* 统计只用于显示，读取失败不影响会话。 */ }
}
async function refreshAuxiliary(): Promise<void> {
  const id = current.get()?.id;
  void refreshStats();
  try {
    const result = await query("commands");
    if (result && current.get()?.id === id) current.set((s) => s && { ...s, commands: result.commands });
  } catch { /* 补全列表取不到时只提供内置命令。 */ }
  await refreshState();
}
/** 状态查询代次：只接受最后一次查询的结果；控制响应带来更新的状态时也使在途查询失效。 */
let stateQuery = 0;
async function refreshState(): Promise<void> {
  const id = current.get()?.id; const model = current.get()?.model; const epoch = model?.view.cursor.epoch;
  const seq = ++stateQuery; const revision = model?.view.controlRevision;
  try {
    const state = await query("state");
    if (!state || !model || seq !== stateQuery || current.get()?.id !== id || current.get()?.model !== model || model.view.cursor.epoch !== epoch) return;
    // 查询期间控制状态又变了：响应可能已经过时，重新查询而不提交。
    if (model.view.controlRevision !== revision) { scheduleStateRefresh(); return; }
    model.view.state = state; current.touch();
  } catch { /* 状态在下一次快照时更新。 */ }
}

/** 当前导航代次；异步操作用它判断结果是否仍属于用户正在看的会话。 */
export function navigation(): number { return nav; }

/**
 * 控制操作的结果。handoff：冷启动发送失败，而服务端报告这次启动换了会话 id（错误体的 sessionId）时，没有送达的内容
 * 交给新会话的条件（见 restored.ts 的 finishSubmit，architecture.md“提交即清空”）。调用方用完须 release。
 */
export type ControlOutcome = { ok: true; result: PaneControlResult } | { ok: false; error: ApiError; handoff?: Handoff };

/** 失败的控制操作是否可能已经在服务端执行：网络中断、响应无效、结果未知或服务端内部错误。 */
export function outcomeUnknown(error: ApiError): boolean {
  const cause = error.code === "navigated" && error.cause instanceof ApiError ? error.cause : error;
  return ["network", "invalidResponse", "rpcResultUnknown", "unknown", "navigated"].includes(cause.code) || cause.status >= 500;
}

/**
 * 发送一条控制命令。等待到期返回 pending 时，用同一 requestId 和同一内容重复提交，直到得到最终结果。
 * onBody 在第一次提交之前收到完整请求体。
 */
export async function control(command: PaneControlCommand, draft?: DraftNode[], onBody?: (body: { requestId: string }) => void): Promise<ControlOutcome> {
  const state = current.get(); const model = state?.model;
  if (!state || !model) return { ok: false, error: new ApiError(0, "noSession", "没有打开的会话") };
  const id = state.id; const mine = nav;
  const body = { requestId: newId(), expectedEpoch: model.view.cursor.epoch, expectedRevision: model.view.controlRevision ?? 0, command, ...(draft ? { draft } : {}) };
  onBody?.(body);
  const coldSend = !model.view.hosted && ["prompt", "steer", "follow_up"].includes(command.type);
  const switching = ["new_session", "fork", "clone"].includes(command.type) || coldSend;
  if (switching) { followUntil = Number.MAX_SAFE_INTEGER; followNav = mine; }
  const trail: Stop[] = []; let handed = false;
  if (coldSend) trails.add(trail);
  const giveUp = Date.now() + NETWORK_RETRY_MS; let warned = false; let delay = 500;
  try {
    for (;;) {
      let result: PaneControlResult;
      try { result = await api<PaneControlResult>(`/api/sessions/${encodeURIComponent(id)}/control`, body); }
      catch (error) {
        // 响应丢失时服务端可能已经执行：用同一 requestId 和同一内容重试，由服务端去重并返回原结果。
        if (!(error instanceof ApiError && (error.code === "network" || error.code === "invalidResponse")) || Date.now() > giveUp) throw error;
        if (!warned) { warned = true; toast("网络中断，恢复后自动核对这次操作的结果", "warning"); }
        await new Promise((r) => setTimeout(r, delay)); delay = Math.min(5000, delay * 2);
        continue;
      }
      if (result.status === "pending") { await new Promise((r) => setTimeout(r, 1000)); continue; }
      // 用户已经导航到其他会话：结果只返回给调用方，不再修改当前视图。
      if (nav !== mine) return { ok: true, result };
      if (result.status === "accepted") {
        const next = result.snapshot.ref.id;
        // 不等打开完成就返回：调用方据此结束在途提交，跟随打开失败重试期间刷新页面也不会取回已送达的消息。
        if (next !== id && current.get()?.id === id) { followUntil = 0; void open(next, true); }
        else if (current.get()?.id === id && current.get()?.model) {
          const live = current.get()!.model!;
          // 响应中的快照可能落后于已收到的事件；只取更新的 revision 和托管状态。
          if ((result.snapshot.controlRevision ?? 0) > (live.view.controlRevision ?? 0) && result.snapshot.cursor.epoch === live.view.cursor.epoch) live.view.controlRevision = result.snapshot.controlRevision;
          // 托管状态同样只接受不旧于当前视图的快照：迟到的响应不能把已关闭的会话改回托管。
          const fresh = result.snapshot.cursor.epoch === live.view.cursor.epoch && (result.snapshot.controlRevision ?? 0) >= (live.view.controlRevision ?? 0);
          if (result.snapshot.hosted && !live.view.hosted && fresh) { live.view.hosted = true; live.view.readonly = result.snapshot.readonly; live.view.readonlyReason = result.snapshot.readonlyReason; void refreshAuxiliary(); }
          // 只有不旧于当前视图的快照才更新状态；迟到的响应不能覆盖其他标签页之后的修改。
          if (result.snapshot.state && result.snapshot.cursor.epoch === live.view.cursor.epoch && (result.snapshot.controlRevision ?? 0) >= (live.view.controlRevision ?? 0)) { live.view.state = result.snapshot.state; stateQuery++; }
          current.touch();
        }
      }
      return { ok: true, result };
    }
  } catch (error) {
    let failure = error instanceof ApiError ? error : new ApiError(0, "unknown", String(error));
    if (failure.code === "network" || failure.code === "invalidResponse") failure = new ApiError(0, "network", "网络中断，这次操作可能已经执行。请在连接恢复后查看会话，再决定是否重发");
    // 冷启动发送：服务端在错误中报告启动换成的会话时，结果属于那个会话，不再按导航判断。原会话已转为只读、没有存档，不重取它的快照。
    // 本页发送后还没有导航（错误先于替换事件到达，或替换事件没有到）时，由响应触发跟随；之后到达的替换事件属于原会话，不再应用。
    const landed = coldSend && typeof failure.body?.sessionId === "string" && failure.body.sessionId !== id ? failure.body.sessionId : undefined;
    if (landed) {
      if (nav === mine) { followUntil = 0; void open(landed, true); }
      handed = true;
      return { ok: false, error: failure, handoff: handoff(trail, landed) };
    }
    // 已导航时保留原错误，供调用方判断这次操作是否可能已经执行。
    if (nav !== mine) return { ok: false, error: Object.assign(new ApiError(0, "navigated", "已切换到其他会话，原操作未完成，请回到原会话查看"), { cause: failure }) };
    if (failure.code === "epochChanged") { await reload(); }
    else if (failure.code === "revisionChanged") { await reload(); }
    else if (failure.code === "rpcResultUnknown") { await reload(); }
    return { ok: false, error: failure };
  } finally {
    // 进程内切换的重绑定可能晚于控制响应：响应后仍在一段时间内自动跟随替换事件。
    if (switching && followUntil) followUntil = Date.now() + FOLLOW_WINDOW_MS;
    if (!handed) trails.delete(trail);
  }
}

/** 停止：clear_queue + abort，清出的消息回到输入框。 */
export async function stopRun(): Promise<void> {
  const state = current.get(); if (!state?.model) return;
  const outcome = await clearing(state.id, { type: "stop" });
  if (!outcome.ok) {
    if (outcome.error.code === "revisionChanged") {
      const phase = current.get()?.model?.view.inFlight?.phase;
      toast(phase === "idle" ? "这次运行已经结束" : phase === "stopping" ? "正在停止" : "会话状态已变化，请再次确认是否停止", "warning");
    } else toast(outcome.error.message, "error");
  }
}

/**
 * 发送停止或关闭，得到结果后把清出的排队消息放回发起请求时所在会话的输入框（restoreCleared）。
 * 等待结果期间，这次请求对应的服务端记录不在本页的待取回条中显示。
 */
async function clearing(sessionId: string, command: Extract<PaneControlCommand, { type: "stop" | "close" }>): Promise<ControlOutcome> {
  let release = () => {}; const owner = nav;
  try {
    const outcome = await control(command, undefined, (body) => { release = awaitSaved(body.requestId); });
    if (outcome.ok && outcome.result.status === "done") await restoreCleared(sessionId, command.type, outcome.result, () => nav === owner);
    return outcome;
  } finally { release(); }
}

/**
 * 把清出的排队消息放回原会话的输入框：确定的草稿在前，归属不明、可能已发送的草稿在后，由输入框提示用户检查。
 * 不弹确认框，也不看当前导航：用户已切换到其他会话时存入原会话的待放回记录。
 * 结果带 draftsRecord 时草稿已保存为服务端记录，按该 id 领取，领到才放回：其他页面可能已在待取回条中领走。
 * 没有 draftsRecord（没有草稿或服务端保存失败）时直接放回结果中的草稿。
 * 领取结果未知时，这一条以结果中的草稿显示在待取回条中，标“领取结果未知”，由用户重试。
 * 提示只在用户仍停留在发起时的会话（here）时显示，迟到的结果不在其他会话中提示。
 */
async function restoreCleared(sessionId: string, reason: "stop" | "close", result: Extract<PaneControlResult, { status: "done" }>, here: () => boolean): Promise<void> {
  const drafts = [
    ...result.clearedDrafts.map((nodes) => ({ nodes, uncertain: false })),
    ...(result.uncertainDrafts ?? []).map((nodes) => ({ nodes, uncertain: true })),
  ];
  if (!result.draftsRecord) { deliverRestored(localStorage, sessionId, drafts); return; }
  let record;
  try { record = await claimSaved(sessionId, result.draftsRecord, {}, { record: { id: result.draftsRecord, reason, at: new Date().toISOString(), drafts } }); }
  catch { if (here()) toast("排队中的消息没能放回输入框，请在输入框上方的待取回列表中查看", "warning"); return; }
  if (record) deliverRestored(localStorage, sessionId, recordDrafts(record));
  else if (here()) toast("排队中的消息已在其他页面放回或放弃", "warning");
}

export async function restart(): Promise<void> {
  const owner = nav;
  let outcome = await control({ type: "restart" });
  if (!outcome.ok && /assumeNoWriter|状态不明|writerUnknown/.test(outcome.error.code + outcome.error.message)) {
    const answer = await ask("确认重启", "上一个写者的状态无法确认。请确认没有其他程序在写这个会话后再重启。", [{ label: "取消", value: "cancel" }, { label: "确认重启", value: "ok", danger: true }]);
    // 确认期间用户可能已切换到其他会话：确认只对原会话有效。
    if (nav !== owner) return;
    if (answer === "ok") outcome = await control({ type: "restart", assumeNoWriter: true });
  }
  if (!outcome.ok) toast(outcome.error.message, "error");
}

/** 关闭会话。返回 ok：已关闭；failed：失败或用户取消；unknown：无法确认是否已关闭。 */
export async function closeSession(): Promise<"ok" | "failed" | "unknown"> {
  const state = current.get(); if (!state?.model) return "failed";
  const owner = nav;
  let outcome = await clearing(state.id, { type: "close" });
  if (!outcome.ok && outcome.error.code === "holdsConfirmation") {
    const holds = current.get()?.model?.view.holds.map((h) => `· ${h.reason}（${h.source}）`).join("\n") ?? "";
    const answer = await ask("关闭会话", `会话仍被保活：\n${holds}\n仍要关闭吗？`, [{ label: "取消", value: "cancel" }, { label: "关闭", value: "ok", danger: true }]);
    if (answer !== "ok" || nav !== owner) return "failed";
    outcome = await clearing(state.id, { type: "close", confirmHolds: true });
  }
  if (!outcome.ok) { toast(outcome.error.code === "revisionChanged" ? "会话状态已变化，请确认后重新关闭" : outcome.error.message, "error"); return outcomeUnknown(outcome.error) ? "unknown" : "failed"; }
  toast("会话已关闭");
  if (current.get()?.id === state.id) void reload();
  return "ok";
}

/** 扩展 UI 状态的归属会话变化时清理。 */
export function uiFor(id: string) { return extensionUi.get()[id] ?? emptyUi(); }
