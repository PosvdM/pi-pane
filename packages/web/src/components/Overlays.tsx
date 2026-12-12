// 弹层：设置、模型与思考级别选择、会话信息、分叉、新建会话。
import { useEffect, useState } from "preact/hooks";
import { control, current, openFile, query } from "../lib/session.ts";
import { trees } from "../lib/tree.ts";
import { removableBanners, removeBanner } from "../lib/plugin-ui.ts";
import { plugins } from "../lib/plugins.ts";
import type { BannerState } from "../lib/types.ts";
import { settings, updateSettings } from "../lib/settings.ts";
import { useStore } from "../lib/store.ts";
import { ask, overlay, toast } from "../lib/ui-state.ts";
import type { PaneForkPoint, PaneSessionState, PaneSessionStats, PaneThinkingLevel } from "../lib/types.ts";
import { Modal } from "./Dialogs.tsx";

const close = () => overlay.set(null);

/** 切换模型或思考级别。成功时返回 null；失败时提示并返回错误文字，由弹层显示在弹层内（提示列在遮罩之下）。 */
async function conflictAware(command: Parameters<typeof control>[0], label: string): Promise<string | null> {
  const outcome = await control(command);
  if (outcome.ok) { toast(label); return null; }
  if (outcome.error.code === "revisionChanged") {
    const latest = current.get()?.model?.view.state;
    const text = `另一个标签页刚刚修改了会话状态（当前模型 ${latest?.model ? `${latest.model.provider}/${latest.model.id}` : "未知"}，思考 ${latest?.thinkingLevel ?? "未知"}），请确认后重新选择`;
    toast(text, "warning");
    return text;
  }
  toast(outcome.error.message, "error");
  return outcome.error.message;
}

/** 弹层内操作失败的错误文字，一直显示到下一次操作或关闭弹层。 */
function ActionError({ text }: { text: string | null }) {
  return text ? <div class="dialog-error" data-testid="action-error" role="alert">{text}</div> : null;
}

/**
 * 弹层打开时读取的数据。读取失败时 error 为错误文字，由弹层在出问题的地方显示错误和“重试”，直到重试成功或关闭弹层；
 * 不只靠会自动消失的提示，也不把失败显示成“没有内容”。重试期间 loading 为 true，错误和上次读到的内容都保留，
 * 重试再次失败时换成新的错误文字。
 */
function useLoad<T>(load: () => Promise<T>): { value: T | undefined; error: string | null; loading: boolean; retry: () => void } {
  const [state, setState] = useState<{ value?: T; error: string | null; loading: boolean }>({ error: null, loading: true });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    load().then((value) => { if (live) setState({ value, error: null, loading: false }); },
      (error) => { if (live) setState((s) => ({ ...s, error: (error as Error).message, loading: false })); });
    return () => { live = false; };
  }, [attempt]);
  return { value: state.value, error: state.error, loading: state.loading, retry: () => setAttempt((n) => n + 1) };
}

/** 读取失败：错误文字和“重试”，一直显示到重试成功或关闭弹层；重试期间按钮显示“正在重试…”并停用。 */
function LoadError({ what, loaded }: { what: string; loaded: { error: string | null; loading: boolean; retry: () => void } }) {
  if (!loaded.error) return null;
  return (
    <div class="load-error" data-testid="load-error" role="alert">
      <span class="error-text plain-text">读取{what}失败：{loaded.error}</span>
      <button class="btn small-btn" data-testid="load-retry" disabled={loaded.loading} onClick={loaded.retry}>{loaded.loading ? "正在重试…" : "重试"}</button>
    </div>
  );
}

function ModelPicker() {
  const loaded = useLoad(async () => (await query("models"))?.models ?? []);
  const models = loaded.value;
  const [filter, setFilter] = useState("");
  const [failed, setFailed] = useState<string | null>(null);
  const state = useStore(current);
  const active = state?.model?.view.state?.model;
  const shown = (models ?? []).filter((m) => `${m.provider}/${m.id} ${m.name}`.toLowerCase().includes(filter.toLowerCase()));
  return (
    <Modal title="选择模型" onClose={close} testid="model-picker">
      <input class="text-input" placeholder="筛选" value={filter} onInput={(e) => setFilter(e.currentTarget.value)} autoFocus />
      <ActionError text={failed} />
      <div class="options scroll">
        {loaded.error ? <LoadError what="模型列表" loaded={loaded} /> : !models && <div class="muted">加载中…</div>}
        {models?.length === 0 && <div class="muted">没有可用的模型。</div>}
        {shown.map((m) => (
          <button key={m.provider + m.id} class={"option" + (active?.provider === m.provider && active.id === m.id ? " active" : "")}
            onClick={async () => { setFailed(null); const error = await conflictAware({ type: "set_model", provider: m.provider, modelId: m.id }, `已切换到 ${m.name}`); if (error) setFailed(error); else close(); }}>
            <span>{m.name}</span><span class="muted small">{m.provider}/{m.id}{m.images ? " · 图片" : ""}{m.reasoning ? " · 思考" : ""}</span>
          </button>
        ))}
      </div>
    </Modal>
  );
}

const LEVELS: PaneThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
function ThinkingPicker() {
  const state = useStore(current);
  const level = state?.model?.view.state?.thinkingLevel;
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <Modal title="思考级别" onClose={close} testid="thinking-picker">
      <ActionError text={failed} />
      <div class="options">
        {LEVELS.map((l) => <button key={l} class={"option" + (l === level ? " active" : "")} onClick={async () => {
          setFailed(null); const error = await conflictAware({ type: "set_thinking_level", level: l }, `思考级别：${l}`); if (error) setFailed(error); else close();
        }}>{l}</button>)}
      </div>
      <p class="muted small">xhigh、max 只在模型支持时可用。</p>
    </Modal>
  );
}

function SessionInfo() {
  const loaded = useLoad(async (): Promise<{ state: PaneSessionState | null; stats: PaneSessionStats | null }> => {
    const [state, stats] = await Promise.all([query("state"), query("stats")]);
    return { state, stats };
  });
  const info = loaded.value;
  const view = useStore(current)?.model?.view;
  const s = info?.stats;
  return (
    <Modal title="会话信息" onClose={close} testid="session-info">
      <LoadError what="会话信息" loaded={loaded} />
      <table class="kv">
        <tbody>
          <tr><th>会话文件</th><td>{view?.sessionFile}</td></tr>
          <tr><th>项目目录</th><td>{view?.cwd}</td></tr>
          <tr><th>名称</th><td>{info?.state?.sessionName ?? "—"}</td></tr>
          <tr><th>模型</th><td>{info?.state?.model ? `${info.state.model.provider}/${info.state.model.id}` : "—"}</td></tr>
          <tr><th>思考级别</th><td>{info?.state?.thinkingLevel ?? "—"}</td></tr>
          {s && <>
            <tr><th>消息</th><td>用户 {s.messages.user} · 助手 {s.messages.assistant} · 工具调用 {s.messages.toolCalls}</td></tr>
            <tr><th>Tokens</th><td>输入 {s.tokens.input} · 输出 {s.tokens.output} · 缓存读 {s.tokens.cacheRead} · 缓存写 {s.tokens.cacheWrite} · 合计 {s.tokens.total}</td></tr>
            <tr><th>费用</th><td>${s.cost.toFixed(4)}</td></tr>
            {s.context && <tr><th>上下文</th><td>{s.context.tokens ?? "—"} / {s.context.window}{s.context.percent != null ? `（${Math.round(s.context.percent)}%）` : ""}</td></tr>}
          </>}
        </tbody>
      </table>
      {!view?.hosted && <p class="muted small">会话未启动，发送消息后可查看用量。</p>}
    </Modal>
  );
}

function ForkPicker() {
  const loaded = useLoad(async (): Promise<PaneForkPoint[]> => (await query("forkPoints"))?.points ?? []);
  const points = loaded.value;
  return (
    <Modal title="从哪条消息分叉" onClose={close} testid="fork-picker">
      <div class="options scroll">
        {loaded.error ? <LoadError what="可分叉的消息" loaded={loaded} /> : !points && <div class="muted">加载中…</div>}
        {points?.length === 0 && <div class="muted">没有可分叉的用户消息。</div>}
        {points?.map((p) => (
          <button key={p.entryId} class="option" onClick={async () => {
            close();
            const outcome = await control({ type: "fork", entryId: p.entryId });
            if (!outcome.ok) toast(outcome.error.message, "error");
            else if (outcome.result.status === "accepted" && outcome.result.result?.cancelled) toast("分叉被扩展取消", "warning");
          }}>{p.text.length > 200 ? p.text.slice(0, 200) + "…" : p.text}</button>
        ))}
      </div>
    </Modal>
  );
}

function NewSession() {
  const pane = useStore(trees).get("pane");
  const projects = pane ? pane.children(null).filter((n) => n.id.startsWith("pane:project:")).map((n) => n.title) : [];
  const [cwd, setCwd] = useState(current.get()?.model?.view.cwd ?? projects[0] ?? "");
  return (
    <Modal title="新建会话" onClose={close} testid="new-session-dialog">
      <form onSubmit={(e) => { e.preventDefault(); if (!cwd.trim()) return; close(); void openFile(cwd.trim()); }}>
        <label class="field">项目目录（绝对路径）
          <input class="text-input" data-testid="new-session-cwd" list="known-projects" value={cwd} onInput={(e) => setCwd(e.currentTarget.value)} autoFocus />
        </label>
        <datalist id="known-projects">{projects.map((p) => <option key={p} value={p} />)}</datalist>
        <div class="modal-actions">
          <button type="button" class="btn" onClick={close}>取消</button>
          <button type="submit" class="btn primary" data-testid="new-session-create">创建</button>
        </div>
      </form>
    </Modal>
  );
}

/** 插件状态，以及来源插件已从配置中移除后留下的 persistent 横幅（plugin-api.md“横幅”）。 */
function PluginSettings() {
  const state = useStore(plugins);
  const loaded = useLoad<BannerState[]>(removableBanners);
  const leftover = loaded.value;
  const [failed, setFailed] = useState<string | null>(null);
  if (!state.list.length && !leftover?.length && !loaded.error) return null;
  return (
    <section>
      <h3>插件</h3>
      {state.list.length > 0 && <table class="kv" data-testid="plugin-list"><tbody>{state.list.map((p) => (
        <tr key={p.locator}><th>{p.displayName ?? p.source ?? p.locator}</th>
          <td>{p.state === "active" ? "运行中" : p.state === "disabled" ? "已停用" : "加载失败"}{p.error ? `：${p.error}` : ""}</td></tr>
      ))}</tbody></table>}
      <LoadError what="来源已移除的横幅" loaded={loaded} />
      {leftover && leftover.length > 0 && (
        <>
          <p class="muted small">以下横幅的来源插件已从配置中移除，不会再有人清除。确认不再需要后可以手动移除，服务端会记录这次操作。</p>
          <ActionError text={failed} />
          {leftover.map((b) => (
            <div key={b.source + b.id} class="row" data-testid="leftover-banner">
              <span class="session-label">{b.title}<span class="src-tag">{b.source}</span></span>
              <button class="btn danger small-btn" data-testid="remove-banner" onClick={async () => {
                const answer = await ask("移除横幅", `确定移除“${b.title}”？来源插件 ${b.source} 已不在配置中，移除后无法恢复。`, [{ label: "取消", value: "no" }, { label: "移除", value: "yes", danger: true }]);
                if (answer !== "yes") return;
                setFailed(null);
                try { await removeBanner(b.source, b.id); toast("已移除横幅"); } catch (e) { toast((e as Error).message, "error"); setFailed(`移除“${b.title}”失败：${(e as Error).message}`); }
                loaded.retry();
              }}>移除</button>
            </div>
          ))}
        </>
      )}
    </section>
  );
}

function Settings() {
  const prefs = useStore(settings);
  return (
    <Modal title="设置" onClose={close} testid="settings" wide>
      <section>
        <h3>显示</h3>
        <label class="check"><input type="checkbox" checked={prefs.showHidden} onChange={(e) => updateSettings({ showHidden: e.currentTarget.checked })} /> 显示隐藏消息（扩展设置为不显示的自定义消息）</label>
      </section>
      <PluginSettings />
    </Modal>
  );
}

/** 依赖当前会话的弹层：会话被清空（如服务端重启后快照 404、打开插件节点）时关闭，界面回到会话列表。 */
const SESSION_OVERLAYS = ["models", "thinking", "fork", "session-info"];

export function Overlays() {
  const which = useStore(overlay);
  const state = useStore(current);
  const hosted = state?.model?.view.hosted;
  if (!which) return null;
  if (SESSION_OVERLAYS.includes(which) && !state) { setTimeout(() => { if (!current.get() && overlay.get() === which) overlay.set(null); }); return null; }
  if (["models", "thinking", "fork"].includes(which) && !hosted) { setTimeout(() => { overlay.set(null); toast("会话还没有启动，先发送一条消息"); }); return null; }
  switch (which) {
    case "settings": return <Settings />;
    case "models": return <ModelPicker />;
    case "thinking": return <ThinkingPicker />;
    case "session-info": return <SessionInfo />;
    case "fork": return <ForkPicker />;
    case "new-session": return <NewSession />;
  }
}
