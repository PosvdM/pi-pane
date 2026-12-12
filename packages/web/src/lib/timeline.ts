// timeline 面板的分页合并规则（plugin-api.md“面板”的“timeline 分页”“timeline 更新”）。不依赖 DOM，由 web-logic 直接测试。
import type { PanelContent } from "./types.ts";

export type TimelineContent = Extract<PanelContent, { type: "timeline" }>;
export type TimelineItem = TimelineContent["items"][number];

/** 每次向上加载的条数。 */
export const TIMELINE_PAGE_LIMIT = 50;

export interface TimelineState {
  /** 已加载的条目，按显示顺序（旧在前）。 */
  items: TimelineItem[];
  /** 继续向上加载用的游标；null 表示没有更早的条目。 */
  before: string | null;
  /**
   * 更早一端的代次：从最新一段重新开始、或应用了一页更早的条目时加一。
   * 加载更多的请求记下发出时的代次，返回时代次已变就丢弃结果。
   */
  edge: number;
}

/** 插件给的游标：hasMoreBefore 为 false 时忽略 beforeCursor。 */
function cursorOf(page: TimelineContent): string | null {
  return page.hasMoreBefore && page.beforeCursor !== undefined ? page.beforeCursor : null;
}

/**
 * 应用不带 page 取到的最新一段（首次显示、panelChanged、连接重建后）。
 * - 最新一段的 hasMoreBefore 为 false：它就是全部条目。
 * - 最新一段的第一条在已加载的条目中：接得上，保留它之前已加载的更早条目，其后的以最新一段为准；更早一端不变。
 * - 否则两者之间可能有缺口：丢掉更早的条目，从最新一段重新开始（reset 为 true）。
 */
export function applyLatest(state: TimelineState | null, page: TimelineContent): { state: TimelineState; reset: boolean } {
  const edge = (state?.edge ?? 0) + 1;
  if (!state || !page.hasMoreBefore) return { state: { items: [...page.items], before: cursorOf(page), edge }, reset: false };
  const first = page.items[0];
  const at = first ? state.items.findIndex((item) => item.id === first.id) : -1;
  if (at < 0) return { state: { items: [...page.items], before: cursorOf(page), edge }, reset: true };
  return { state: { items: [...state.items.slice(0, at), ...page.items], before: state.before, edge: state.edge }, reset: false };
}

/**
 * 应用带 page 取到的一页更早的条目。edge 是请求发出时的代次，不符时原样返回 state。
 * 只取这一页中第一条已加载条目之前的部分：遇到已加载的条目（如忽略 page、返回最新一段的旧插件），
 * 或没有新条目时，当作没有更早的条目。
 */
export function applyOlder(state: TimelineState, edge: number, page: TimelineContent): TimelineState {
  if (edge !== state.edge) return state;
  const loaded = new Set(state.items.map((item) => item.id));
  const overlap = page.items.findIndex((item) => loaded.has(item.id));
  const fresh = overlap < 0 ? page.items : page.items.slice(0, overlap);
  const before = overlap < 0 && fresh.length ? cursorOf(page) : null;
  return { items: [...fresh, ...state.items], before, edge: state.edge + 1 };
}

/** next 比 prev 多出的条目数（用于“新条目”提示）。 */
export function addedCount(prev: TimelineState, next: TimelineState): number {
  const known = new Set(prev.items.map((item) => item.id));
  return next.items.filter((item) => !known.has(item.id)).length;
}
