// 应用外壳：主界面（侧栏 + 会话视图 + 弹窗）。
import { useEffect } from "preact/hooks";
import { installEventHandlers } from "./lib/events.ts";
import { current, detach, lastSessionId, open } from "./lib/session.ts";
import { useStore } from "./lib/store.ts";
import { link, start, stop } from "./lib/ws.ts";
import { installTab, tabReady } from "./lib/tab.ts";
import { restoreClaims } from "./lib/saved-drafts.ts";
import { sidebarOpen } from "./lib/actions.ts";
import { overlay } from "./lib/ui-state.ts";
import { ChatView } from "./components/Chat.tsx";
import { ChoiceView, ExtensionDialog, Toasts, TrustDialog } from "./components/Dialogs.tsx";
import { Overlays } from "./components/Overlays.tsx";
import { BannerStack, FormDialog, PluginToasts } from "./components/PluginDialogs.tsx";
import { PluginSessionView } from "./components/PluginSession.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { pluginView } from "./lib/plugin-session.ts";
import { installPluginHandlers } from "./lib/plugin-ui.ts";
import { refreshPlugins } from "./lib/plugins.ts";
import { syncSources } from "./lib/tree.ts";

installEventHandlers();
// 每次 WebSocket 建立：重读插件列表和目录，再为 pane 和各活动插件取树快照（已有快照的来源由 ws.ts 按游标续订）。
installPluginHandlers(() => { void refreshPlugins().then(syncSources); });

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
            {state?.loading ? "加载中…" : state?.error ? (
              <div>
                <span class="error-text">{state.error}</span>
                {/* 自动跟随打开新会话的重试已到期（session.ts 的 open）。 */}
                {state.retry && <p><button class="btn" data-testid="open-retry" onClick={() => void open(state.id, true)}>重试</button></p>}
              </div>
            ) : (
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
      {/* 普通提示与插件通知同在一列，从横幅下方开始。 */}
      <div class="toast-column">
        <Toasts />
        {tab && <PluginToasts />}
      </div>
    </>
  );
}
