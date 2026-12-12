// 应用外壳：主界面（侧栏 + 会话视图 + 弹窗）。
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { installEventHandlers } from "./lib/events.ts";
import { current, detach, lastSessionId, open } from "./lib/session.ts";
import { useStore } from "./lib/store.ts";
import { link, start, stop } from "./lib/ws.ts";
import { installTab, tabReady } from "./lib/tab.ts";
import { restoreClaims } from "./lib/saved-drafts.ts";
import { sidebarOpen } from "./lib/actions.ts";
import { ArrivalOrder, modalCount, overlay, toastKeys, toasts } from "./lib/ui-state.ts";
import { ChatView } from "./components/Chat.tsx";
import { ChoiceView, ExtensionDialog, ToastItem, TrustDialog } from "./components/Dialogs.tsx";
import { Overlays } from "./components/Overlays.tsx";
import { ActionToast, BannerStack, FormDialog, NotificationToast } from "./components/PluginDialogs.tsx";
import { PluginSessionView } from "./components/PluginSession.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { pluginView } from "./lib/plugin-session.ts";
import { installPluginHandlers, notifications, pendingOps } from "./lib/plugin-ui.ts";
import { refreshPlugins } from "./lib/plugins.ts";
import { syncSources } from "./lib/tree.ts";

installEventHandlers();
// 每次 WebSocket 建立：重读插件列表和目录，再为 pane 和各活动插件取树快照（已有快照的来源由 ws.ts 按游标续订）。
installPluginHandlers(() => { void refreshPlugins().then(syncSources); });

/**
 * 提示列：普通提示、插件通知和结果未知的动作同在一列，浮在会话视图的消息区之上，不占布局空间（位置和尺寸见 style.css 的 .toast-column）。
 * 各条按到达先后排列，最新的一条在最上面（DOM 顺序与显示顺序相同，键盘焦点也先到最新的一条）；有新提示到达时提示列滚回左上角。
 * 弹窗打开时提示列设为 inert，被遮罩盖住的提示不能用键盘操作。plugins 为 false 时（启动页）只显示普通提示。
 */
function ToastColumn({ plugins }: { plugins: boolean }) {
  const list = useStore(toasts);
  const notes = useStore(notifications);
  const actions = useStore(pendingOps);
  const modals = useStore(modalCount);
  const arrivals = useRef<ArrivalOrder | null>(null);
  arrivals.current ??= new ArrivalOrder();
  const items = [
    ...list.map((t) => { const key = toastKeys.toast(t.id); return { key, node: <ToastItem key={key} item={t} /> }; }),
    ...(plugins ? actions.map((a) => { const key = toastKeys.action(a.key); return { key, node: <ActionToast key={key} op={a} /> }; }) : []),
    ...(plugins ? notes.map((n) => { const key = toastKeys.notification(n.source, n.id); return { key, node: <NotificationToast key={key} notification={n} /> }; }) : []),
  ];
  const order = arrivals.current;
  const latest = order.sync(items.map((item) => item.key));
  items.sort((x, y) => order.of(y.key) - order.of(x.key));
  const column = useRef<HTMLDivElement>(null);
  const shown = useRef(0);
  useLayoutEffect(() => {
    if (latest > shown.current && column.current) { column.current.scrollTop = 0; column.current.scrollLeft = 0; }
    shown.current = latest;
  }, [latest]);
  return (
    <div class="toast-column" data-testid="toast-column" aria-live="polite" ref={column} inert={modals > 0}>
      {items.map((item) => item.node)}
    </div>
  );
}

function Main() {
  const state = useStore(current);
  const net = useStore(link);
  const sidebar = useStore(sidebarOpen);
  const plugin = useStore(pluginView);
  useEffect(() => {
    start();
    const last = lastSessionId();
    if (last && !current.get()) void open(last);
    return () => { detach(); stop(); };
  }, []);
  return (
    <div class="shell">
    <BannerStack />
    <div class={"layout" + (sidebar ? "" : " no-sidebar")}>
      <Sidebar />
      <main class="main">
        <button class="icon-btn sidebar-toggle" title="会话列表" onClick={() => sidebarOpen.set(!sidebar)}>☰</button>
        {net.state !== "open" && <div class="net-banner" data-testid="net-banner">{net.state === "connecting" ? "正在连接…" : "连接已断开，正在重连…"}</div>}
        {plugin ? <PluginSessionView /> : state?.model ? <ChatView /> : (
          <div class="placeholder">
            {state?.loading ? "加载中…" : state?.error ? <span class="error-text">{state.error}</span> : (
              <div>
                <p>从左侧选择一个会话，或新建会话。</p>
                <button class="btn primary" onClick={() => overlay.set("new-session")}>新建会话</button>
              </div>
            )}
          </div>
        )}
      </main>
      <ExtensionDialog />
      <TrustDialog />
      <Overlays />
      <ChoiceView />
      <FormDialog />
    </div>
    </div>
  );
}

export function App() {
  // 输入框草稿按标签页保存：标签页标识确定之前不进入主界面。
  const tab = useStore(tabReady);
  // 本标签页结果未知的领取按 tabId 保存在 sessionStorage 中，主界面显示之前恢复。
  useEffect(() => { void installTab((tabId) => { let storage: Storage | null = null; try { storage = sessionStorage; } catch { /* 不可用。 */ } restoreClaims(storage, tabId); }); }, []);
  return (
    <>
      {tab ? <Main /> : <div class="boot-page"><div class="boot-card">正在加载…</div></div>}
      <ToastColumn plugins={tab} />
    </>
  );
}
