// timeline 面板：按插件给的顺序显示条目，向上加载更早的条目，新条目到达时按滚动位置决定是否跟随（plugin-api.md“面板”）。
// 加载与刷新的规则在 lib/timeline.ts；条目正文经安全 Markdown 渲染，其余字段按纯文本显示。
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { api } from "../lib/api.ts";
import { pluginRequestSignal } from "../lib/plugin-ui.ts";
import { TimelineController, type TimelineContent, type TimelineView } from "../lib/timeline.ts";
import type { PanelContent, PanelSpec } from "../lib/types.ts";
import { Markdown } from "./Message.tsx";

/** 面板内容的接口地址；page 只用于 timeline 加载更多。 */
export function panelUrl(panel: PanelSpec, nodeId?: string, page?: { before: string; limit: number }): string {
  const query = new URLSearchParams();
  if (nodeId) query.set("nodeId", nodeId);
  if (page) { query.set("before", page.before); query.set("limit", String(page.limit)); }
  const text = query.toString();
  return `/api/plugins/${encodeURIComponent(panel.source)}/panels/${encodeURIComponent(panel.id)}${text ? "?" + text : ""}`;
}

/** 能解析的时间按本地格式显示到分钟，否则原样显示。 */
export function shortTime(value: string): string {
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : value;
}

/** 离底部不到这个距离时视为在底部，新条目到达后跟随到底部。 */
const STICK_PX = 40;

/**
 * 状态变化前记下的滚动位置。在底部时变化后回到底部；否则记下视口里各条目相对容器顶部的位置，
 * 变化后让其中第一条仍然存在的条目回到原处（加载更早的条目、重读、条目被删除时阅读位置都不跳）。
 */
type ScrollMark = { atBottom: boolean; anchors: { id: string; offset: number }[] };

function markScroll(el: HTMLElement): ScrollMark {
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX;
  const box = el.getBoundingClientRect();
  const anchors: ScrollMark["anchors"] = [];
  for (const item of el.querySelectorAll<HTMLElement>("[data-item-id]")) {
    const rect = item.getBoundingClientRect();
    if (rect.bottom > box.top && rect.top < box.bottom) anchors.push({ id: item.dataset.itemId!, offset: rect.top - box.top });
  }
  return { atBottom, anchors };
}

function restoreScroll(el: HTMLElement, mark: ScrollMark): void {
  if (mark.atBottom) { el.scrollTop = el.scrollHeight; return; }
  const box = el.getBoundingClientRect();
  for (const anchor of mark.anchors) {
    const item = el.querySelector(`[data-item-id="${CSS.escape(anchor.id)}"]`);
    if (!item) continue;
    el.scrollTop += item.getBoundingClientRect().top - box.top - anchor.offset;
    return;
  }
}

/**
 * latest 是 PanelView 不带 page 取到的最新一段，每次重新拉取都换一个对象。组件按面板和节点挂载（key），
 * 换面板或节点时状态重新开始。
 */
export function TimelinePanel({ panel, nodeId, latest }: { panel: PanelSpec; nodeId?: string; latest: TimelineContent }) {
  const scroller = useRef<HTMLDivElement>(null);
  // 下一次渲染后要恢复的滚动位置。渲染前多次变化时只记第一次：那时的 DOM 才是用户看到的样子。
  const mark = useRef<ScrollMark | "initial" | null>("initial");
  const [unread, setUnread] = useState(0);
  const [flash, setFlash] = useState<string | null>(null);
  const live = useRef(true);
  const changed = useRef<(next: TimelineView, added: number) => void>(() => {});
  const [controller] = useState(() => new TimelineController(latest, async (page) => {
    const value = await api<PanelContent>(panelUrl(panel, nodeId, page), undefined, pluginRequestSignal());
    if (value.type !== "timeline") throw new Error("插件返回的内容不是 timeline");
    return value;
  }, (next, added) => changed.current(next, added)));
  const [view, setView] = useState<TimelineView>(controller.view);
  const shown = useRef(view.state);
  changed.current = (next, added) => {
    // 只有条目变化才记滚动位置；只是“加载中”变化时不记，用户在等待期间滚动也以滚动后的位置为准。
    if (next.state !== shown.current) {
      shown.current = next.state;
      const el = scroller.current;
      if (el && mark.current === null) mark.current = markScroll(el);
    }
    const following = mark.current === null || mark.current === "initial" || mark.current.atBottom;
    setView(next);
    if (added && !following) setUnread((n) => n + added);
  };
  const applied = useRef(latest);

  useEffect(() => () => { live.current = false; controller.dispose(); }, []);
  useEffect(() => {
    if (latest === applied.current) return;
    applied.current = latest;
    controller.setLatest(latest);
  }, [latest]);

  useLayoutEffect(() => {
    const el = scroller.current; const action = mark.current; mark.current = null;
    if (!el || !action) return;
    if (action === "initial") el.scrollTop = el.scrollHeight;
    else restoreScroll(el, action);
    if (action === "initial" || action.atBottom) setUnread(0);
  }, [view.state]);

  const atBottom = () => { const el = scroller.current; return !el || el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX; };
  const toBottom = () => { const el = scroller.current; if (el) el.scrollTop = el.scrollHeight; setUnread(0); };
  const jump = (id: string) => {
    const target = scroller.current?.querySelector(`[data-item-id="${CSS.escape(id)}"]`);
    if (!target) return;
    target.scrollIntoView({ block: "center" }); setFlash(id);
    setTimeout(() => { if (live.current) setFlash((value) => value === id ? null : value); }, 1500);
  };
  const { state, busy, error } = view;
  const loaded = new Set(state.items.map((item) => item.id));

  return (
    <div class="timeline-wrap">
      <div class="timeline" ref={scroller} data-testid="timeline" onScroll={() => { if (unread && atBottom()) setUnread(0); }}>
        {state.before !== null && (
          <div class="timeline-more">
            {error && <div class="error-text small" data-testid="timeline-more-error">加载失败：{error}</div>}
            <button class="btn small-btn" data-testid="timeline-more" disabled={busy} onClick={() => controller.loadOlder()}>{busy ? "加载中…" : error ? "重试" : "加载更早的条目"}</button>
          </div>
        )}
        {state.before === null && state.unpaged && <div class="timeline-more muted small" data-testid="timeline-unpaged">还有更早的条目，此插件不支持加载</div>}
        {!state.items.length && <div class="muted small" data-testid="timeline-empty">暂无条目</div>}
        {state.items.map((item) => (
          <article key={item.id} class={"tl-item" + (flash === item.id ? " flash" : "")} data-testid="timeline-item" data-item-id={item.id}>
            <div class="tl-head">
              <span class="tl-seq">#{item.seq}</span>
              {item.badge && <span class="node-badge">{item.badge}</span>}
              <span class="tl-author">{item.author}</span>
              <span class="spacer" />
              <time class="muted small" title={item.time}>{shortTime(item.time)}</time>
            </div>
            {item.note && <div class="tl-note" data-testid="timeline-note">{item.note}</div>}
            <Markdown text={item.markdown} />
            {item.refs && item.refs.length > 0 && (
              <div class="tl-refs">{item.refs.map((ref, i) => (
                <button key={ref.id + "\u0000" + i} class="chip-btn" data-testid="timeline-ref" disabled={!loaded.has(ref.id)}
                  title={loaded.has(ref.id) ? "跳到该条目" : "该条目未加载"} onClick={() => jump(ref.id)}>{ref.label}</button>
              ))}</div>
            )}
          </article>
        ))}
      </div>
      {unread > 0 && <button class="btn small-btn tl-unread" data-testid="timeline-unread" onClick={toBottom}>{unread} 条新条目 ↓</button>}
    </div>
  );
}
