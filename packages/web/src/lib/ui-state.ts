// 界面全局状态：提示消息、扩展 UI 请求、项目信任询问、确认对话框。
import { Store } from "./store.ts";
import type { PaneTrustRequest, PaneUiRequest } from "./types.ts";

/** sticky：需要用户处理的提示，不自动消失，只能手动关闭。 */
export interface Toast { id: string; level: "info" | "warning" | "error"; text: string; sticky?: boolean }
export const toasts = new Store<Toast[]>([]);
/** 普通提示的停留时间：info 5 秒，warning 和 error 8 秒。只在提示显示出来、鼠标不在提示上时计时（Dialogs.tsx 的 useAutoDismiss）。 */
export const TOAST_MS: Record<Toast["level"], number> = { info: 5000, warning: 8000, error: 8000 };
/** 同时显示的普通提示最多 5 条，超出时移除最早的；sticky 的提示不计入、也不会被挤掉。 */
export const TOAST_LIMIT = 5;
export function addToastTo(list: Toast[], toast: Toast): Toast[] {
  const next = [...list, toast];
  let transient = next.filter((t) => !t.sticky).length;
  return next.filter((t) => t.sticky || transient-- <= TOAST_LIMIT);
}
export function toast(text: string, level: Toast["level"] = "info", sticky = false): void {
  toasts.set((list) => addToastTo(list, { id: crypto.randomUUID(), level, text, sticky }));
}
export function dismissToast(id: string): void { toasts.set((list) => list.filter((t) => t.id !== id)); }

/** 打开着的弹窗数（Dialogs.tsx 的 useModalLayer）。大于 0 时提示列设为 inert：提示在遮罩之下，键盘也不能进入。 */
export const modalCount = new Store<number>(0);

/**
 * 提示列中各条提示到达的先后（app.tsx 的 ToastColumn 按它把最新的一条排在最上面）。sync 传入当前显示的全部提示键：
 * 第一次出现的键取下一个序号，已不在的键被忘掉，同一个键之后再出现算新到达。返回当前最大的序号，用于判断有没有新提示。
 */
export class ArrivalOrder {
  private seq = 0;
  private seen = new Map<string, number>();
  sync(keys: string[]): number {
    const present = new Set(keys);
    for (const key of [...this.seen.keys()]) if (!present.has(key)) this.seen.delete(key);
    let latest = 0;
    for (const key of keys) {
      let n = this.seen.get(key);
      if (n === undefined) { n = ++this.seq; this.seen.set(key, n); }
      latest = Math.max(latest, n);
    }
    return latest;
  }
  /** 键的序号；没有登记过的键为 0。 */
  of(key: string): number { return this.seen.get(key) ?? 0; }
}
/** 提示列中各类提示的键：普通提示按 id，结果未知的动作按查询入口的 key，插件通知按来源和 id。 */
export const toastKeys = {
  toast: (id: string) => "toast\u0000" + id,
  action: (key: string) => "action\u0000" + key,
  notification: (source: string, id: string) => "notification\u0000" + source + "\u0000" + id,
};

/**
 * 可暂停的倒计时：pause 记下剩余时间，resume 从剩余时间继续；重复调用不重复计时。到时只调用一次 done。
 * 不依赖 DOM，计时器和时钟可注入，供单测使用。
 */
export function pausableTimer(ms: number, done: () => void, clock: { now(): number; set(fn: () => void, ms: number): unknown; clear(handle: unknown): void } = {
  now: () => Date.now(), set: (fn, delay) => setTimeout(fn, delay), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}) {
  let left = ms; let since = 0; let handle: unknown = null; let finished = false;
  const resume = () => {
    if (finished || handle !== null) return;
    since = clock.now();
    handle = clock.set(() => { handle = null; finished = true; done(); }, Math.max(0, left));
  };
  const pause = () => {
    if (handle === null) return;
    clock.clear(handle); handle = null;
    left -= clock.now() - since;
  };
  const cancel = () => { pause(); finished = true; };
  return { resume, pause, cancel };
}

export type DialogRequest = Extract<PaneUiRequest, { kind: "select" | "confirm" | "input" | "editor" }>;
export interface ExtensionUi {
  dialogs: DialogRequest[];
  statuses: Record<string, string>;
  widgets: Record<string, { lines: string[]; placement: "aboveEditor" | "belowEditor" }>;
}
/** 按会话 id 保存的扩展 UI 状态。 */
export const extensionUi = new Store<Record<string, ExtensionUi>>({});
export const emptyUi = (): ExtensionUi => ({ dialogs: [], statuses: {}, widgets: {} });

export const trustRequests = new Store<PaneTrustRequest[]>([]);

/** 应用内确认对话框（冲突重新确认、关闭确认等）。 */
export interface ChoiceDialog {
  title: string;
  message: string;
  choices: { label: string; value: string; primary?: boolean; danger?: boolean }[];
  resolve: (value: string | null) => void;
}
export const choice = new Store<ChoiceDialog | null>(null);
/** 应用内的“确定/取消”确认，代替会阻塞页面（含 WebSocket 心跳）的 window.confirm()。 */
export async function confirmInApp(message: string, danger = false): Promise<boolean> {
  return (await ask("请确认", message, [{ label: "取消", value: "cancel" }, { label: "确定", value: "ok", ...(danger ? { danger: true } : { primary: true }) }])) === "ok";
}
export function ask(title: string, message: string, choices: ChoiceDialog["choices"]): Promise<string | null> {
  return new Promise((resolve) => {
    choice.get()?.resolve(null);
    choice.set({ title, message, choices, resolve: (value) => { choice.set(null); resolve(value); } });
  });
}

/** 设置面板、模型选择等弹层的开关。 */
export const overlay = new Store<null | "settings" | "models" | "thinking" | "session-info" | "fork" | "new-session">(null);
