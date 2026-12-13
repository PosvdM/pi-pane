// timeline 面板：按插件给的顺序显示条目，向上加载更早的条目，新条目到达时按滚动位置决定是否跟随（plugin-api.md“面板”）。
// 取数由 PanelView 的 PanelLoader 串行执行（lib/panel-loader.ts），规则在 lib/timeline.ts；本组件只显示、发起加载更多，并维护滚动位置。
// 条目正文经安全 Markdown 渲染，其余字段按纯文本显示。
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { PanelLoader, PanelLoaderView } from "../lib/panel-loader.ts";
import type { NewItems, TimelineState } from "../lib/timeline.ts";
import { Markdown } from "./Message.tsx";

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
 * view.timeline 是控制器当前的显示状态。组件随 PanelView 按面板和节点挂载，换面板或节点时重新开始。
 * 条目变化前（控制器通知时，DOM 还没更新）记下滚动位置，渲染后恢复。
 */
export function TimelinePanel({ loader, view }: { loader: PanelLoader; view: PanelLoaderView }) {
  const scroller = useRef<HTMLDivElement>(null);
  // 下一次渲染后要恢复的滚动位置。渲染前多次变化时只记第一次：那时的 DOM 才是用户看到的样子。
  const mark = useRef<ScrollMark | "initial" | null>("initial");
  const [unread, setUnread] = useState<NewItems>({ count: 0, exact: true });
  const [flash, setFlash] = useState<string | null>(null);
  const live = useRef(true);
  const shown = useRef<TimelineState | null>(view.timeline);

  useLayoutEffect(() => loader.subscribe((next, added) => {
    // 只有条目变化才记滚动位置；只是“加载中”变化时不记，用户在等待期间滚动也以滚动后的位置为准。
    if (next.timeline !== shown.current) {
      shown.current = next.timeline;
      const el = scroller.current;
      if (el && mark.current === null) mark.current = markScroll(el);
    }
    const following = mark.current === null || mark.current === "initial" || mark.current.atBottom;
    if (added?.count && !following) setUnread((n) => ({ count: n.count + added.count, exact: n.exact && added.exact }));
  }), [loader]);
  useEffect(() => () => { live.current = false; }, []);

  useLayoutEffect(() => {
    const el = scroller.current; const action = mark.current; mark.current = null;
    if (!el || !action) return;
    if (action === "initial") el.scrollTop = el.scrollHeight;
    else restoreScroll(el, action);
    if (action === "initial" || action.atBottom) setUnread({ count: 0, exact: true });
  }, [view.timeline]);

  const atBottom = () => { const el = scroller.current; return !el || el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX; };
  const clearUnread = () => setUnread({ count: 0, exact: true });
  const toBottom = () => { const el = scroller.current; if (el) el.scrollTop = el.scrollHeight; clearUnread(); };
  const jump = (id: string) => {
    const target = scroller.current?.querySelector(`[data-item-id="${CSS.escape(id)}"]`);
    if (!target) return;
    target.scrollIntoView({ block: "center" }); setFlash(id);
    setTimeout(() => { if (live.current) setFlash((value) => value === id ? null : value); }, 1500);
  };
  const state = view.timeline;
  if (!state) return null;
  const { running, busy, error } = view;
  const stale = error?.kind === "refresh";
  const loaded = new Set(state.items.map((item) => item.id));

  return (
    <div class="timeline-wrap">
      <div class="timeline" ref={scroller} data-testid="timeline" onScroll={() => { if (unread.count && atBottom()) clearUnread(); }}>
        {state.before !== null && (
          <div class="timeline-more">
            {error?.kind === "older" && <div class="error-text small" data-testid="timeline-more-error">加载失败：{error.message}</div>}
            <button class="btn small-btn" data-testid="timeline-more" disabled={running || stale} title={stale ? "面板内容没有刷新，暂时不能加载" : undefined}
              onClick={() => loader.loadOlder()}>{busy ? "加载中…" : error?.kind === "older" ? "重试" : "加载更早的条目"}</button>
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
      {unread.count > 0 && <button class="btn small-btn tl-unread" data-testid="timeline-unread" onClick={toBottom}>{unread.count}{unread.exact ? "" : "+"} 条新条目 ↓</button>}
    </div>
  );
}
