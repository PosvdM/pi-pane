// timeline 面板：按插件给的顺序显示条目，向上加载更早的条目，新条目到达时按滚动位置决定是否跟随（plugin-api.md“面板”）。
// 合并规则在 lib/timeline.ts；条目正文经安全 Markdown 渲染，其余字段按纯文本显示。
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { api } from "../lib/api.ts";
import { pluginRequestSignal } from "../lib/plugin-ui.ts";
import { addedCount, applyLatest, applyOlder, TIMELINE_PAGE_LIMIT, type TimelineContent, type TimelineState } from "../lib/timeline.ts";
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
 * latest 是 PanelView 不带 page 取到的最新一段，每次重新拉取都换一个对象。组件按面板和节点挂载（key），
 * 换面板或节点时状态重新开始。
 */
export function TimelinePanel({ panel, nodeId, latest }: { panel: PanelSpec; nodeId?: string; latest: TimelineContent }) {
  const [state, setState] = useState<TimelineState>(() => applyLatest(null, latest).state);
  const [loading, setLoading] = useState<number | null>(null);           // 加载中请求的 edge
  const [failure, setFailure] = useState<{ edge: number; message: string } | null>(null);
  const [unread, setUnread] = useState(0);
  const [flash, setFlash] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const applied = useRef(latest);
  const live = useRef(true);
  // 下一次渲染后要做的滚动：initial 滚到底部；older 保持原来看到的条目不动；latest 在底部时跟随。
  const pending = useRef<{ kind: "initial" } | { kind: "older"; height: number; top: number } | { kind: "latest"; atBottom: boolean } | null>({ kind: "initial" });

  const atBottom = () => { const el = scroller.current; return !el || el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX; };
  useEffect(() => () => { live.current = false; }, []);

  useEffect(() => {
    if (latest === applied.current) return;
    applied.current = latest;
    const bottom = atBottom();
    pending.current = { kind: "latest", atBottom: bottom };
    setState((prev) => {
      const next = applyLatest(prev, latest).state;
      if (!bottom) { const added = addedCount(prev, next); if (added) setUnread((n) => n + added); }
      return next;
    });
  }, [latest]);

  useLayoutEffect(() => {
    const el = scroller.current; const action = pending.current; pending.current = null;
    if (!el || !action) return;
    if (action.kind === "initial" || action.kind === "latest" && action.atBottom) { el.scrollTop = el.scrollHeight; setUnread(0); }
    else if (action.kind === "older") el.scrollTop = action.top + (el.scrollHeight - action.height);
  }, [state]);

  const loadOlder = () => {
    const before = state.before; const edge = state.edge;
    if (before === null || loading === edge) return;
    setLoading(edge); setFailure(null);
    api<PanelContent>(panelUrl(panel, nodeId, { before, limit: TIMELINE_PAGE_LIMIT }), undefined, pluginRequestSignal())
      .then((page) => {
        if (!live.current) return;
        if (page.type !== "timeline") throw new Error("插件返回的内容不是 timeline");
        const el = scroller.current;
        setState((current) => {
          if (current.edge !== edge) return current;
          pending.current = { kind: "older", height: el?.scrollHeight ?? 0, top: el?.scrollTop ?? 0 };
          return applyOlder(current, edge, page);
        });
      })
      .catch((e) => { if (live.current) setFailure({ edge, message: (e as Error).message }); })
      .finally(() => { if (live.current) setLoading((value) => value === edge ? null : value); });
  };

  const toBottom = () => { const el = scroller.current; if (el) el.scrollTop = el.scrollHeight; setUnread(0); };
  const jump = (id: string) => {
    const target = scroller.current?.querySelector(`[data-item-id="${CSS.escape(id)}"]`);
    if (!target) return;
    target.scrollIntoView({ block: "center" }); setFlash(id);
    setTimeout(() => { if (live.current) setFlash((value) => value === id ? null : value); }, 1500);
  };
  const loaded = new Set(state.items.map((item) => item.id));
  const busy = loading === state.edge;
  const error = failure?.edge === state.edge ? failure.message : null;

  return (
    <div class="timeline-wrap">
      <div class="timeline" ref={scroller} data-testid="timeline" onScroll={() => { if (unread && atBottom()) setUnread(0); }}>
        {state.before !== null && (
          <div class="timeline-more">
            {error && <div class="error-text small" data-testid="timeline-more-error">加载失败：{error}</div>}
            <button class="btn small-btn" data-testid="timeline-more" disabled={busy} onClick={loadOlder}>{busy ? "加载中…" : error ? "重试" : "加载更早的条目"}</button>
          </div>
        )}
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
