// 应用外壳：主界面（侧栏 + 会话视图 + 弹窗）。
import { useEffect } from "preact/hooks";
import { installEventHandlers } from "./lib/events.ts";
import { current, detach, lastSessionId, open, recoverNow } from "./lib/session.ts";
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

/**
 * 提示列：普通提示与插件通知同在一列，各条靠右。提示列在文档流中占位，放在工作区（或加载页）顶部，
 * 出现时把下面的内容往下推、消失时收回，不盖住任何控件，窗口多窄都一样。弹窗打开时提示在遮罩之下，弹窗自己的失败在弹窗内显示。
 */
function ToastColumn({ plugins }: { plugins: boolean }) {
  return (
    <div class="toast-column" data-testid="toast-column">
      <Toasts />
      {plugins && <PluginToasts />}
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
    // 取回已关闭或已刷新的页面留下的在途提交，按服务端记录的去向放回（例如冷启动换 id 前关闭了发送页，消息放进新会话，新会话因此列在侧栏）。
    recoverNow();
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
        <ToastColumn plugins />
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
  return tab ? <Main /> : <div class="boot-page"><ToastColumn plugins={false} /><div class="boot-card">正在加载…</div></div>;
}
