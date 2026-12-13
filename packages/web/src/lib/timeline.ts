// timeline 面板的分页与刷新规则（plugin-api.md“面板”的“timeline 分页”“timeline 更新”）。只是纯函数：
// 请求由 lib/panel-loader.ts 的 PanelLoader 串行发出。不依赖 DOM，由 plugins-panels 测试直接测试。
import type { PanelContent } from "./types.ts";

export type TimelineContent = Extract<PanelContent, { type: "timeline" }>;
export type TimelineItem = TimelineContent["items"][number];
export interface TimelinePage { before: string; limit: number }
/** 带 page 取一页更早的条目；失败时抛错。 */
export type FetchPage = (page: TimelinePage) => Promise<TimelineContent>;

/** 每次向上加载的条数，也是刷新时为新条目多读的条数上限。 */
export const TIMELINE_PAGE_LIMIT = 50;
/** 一次请求的条数上限，与服务端 PANEL_PAGE_MAX_LIMIT 相同。 */
export const TIMELINE_MAX_LIMIT = 200;

export interface TimelineState {
  /** 已加载的条目，按显示顺序（旧在前），id 不重复。 */
  items: TimelineItem[];
  /** 继续向上加载用的游标；null 表示不能继续加载。 */
  before: string | null;
  /** 插件说还有更早的条目，但没有给游标（不支持分页的插件）：只提示，不能加载。 */
  unpaged: boolean;
  /** 用户向上加载过。之后每次刷新都按条数重读，保持展开的范围。 */
  extended: boolean;
}

/** 一次刷新带来的新条目数。exact 为 false 时只是下限（显示为“N+”）。 */
export interface NewItems { count: number; exact: boolean }

function edgeOf(page: TimelineContent): Pick<TimelineState, "before" | "unpaged"> {
  const cursor = page.hasMoreBefore ? page.beforeCursor ?? null : null;
  return { before: cursor, unpaged: page.hasMoreBefore && cursor === null };
}

/** 只由最新一段组成的状态。 */
export function fromLatest(page: TimelineContent): TimelineState {
  return { items: [...page.items], ...edgeOf(page), extended: false };
}

/**
 * 把一页更早的条目放到前面。同一 id 已经在列表里时保留已有的那份（更靠近最新一端，读取得更晚）。
 * 这一页没有新条目时（如违反协议、忽略 page 的插件返回了最新一段）不再继续加载。
 */
export function prependPage(state: TimelineState, page: TimelineContent): TimelineState {
  const known = new Set(state.items.map((item) => item.id));
  const fresh = page.items.filter((item) => !known.has(item.id));
  if (!fresh.length) return { ...state, before: null, unpaged: false };
  return { items: [...fresh, ...state.items], ...edgeOf(page), extended: true };
}

/**
 * state 里相对 prev 的新条目：排在第一个 prev 里有的条目之后、prev 里没有的条目。
 * 排在它之前的是刷新前没读到的更早条目（如已显示的条目被删除后多读进来的），不算新条目。
 * state 里一条 prev 的条目都没有时全部算上；这时若还有更早的条目，实际可能更多，exact 为 false。
 */
export function newItems(prev: TimelineState, state: TimelineState): NewItems {
  const known = new Set(prev.items.map((item) => item.id));
  const first = state.items.findIndex((item) => known.has(item.id));
  const after = first < 0 ? state.items : state.items.slice(first + 1);
  const count = after.filter((item) => !known.has(item.id)).length;
  return { count, exact: first >= 0 || (state.before === null && !state.unpaged) };
}

/** 加载更多：取当前游标之前的一页。失败时抛错。 */
export async function readOlder(state: TimelineState, fetchPage: FetchPage, limit = TIMELINE_PAGE_LIMIT): Promise<TimelineState> {
  if (state.before === null) return state;
  return prependPage(state, await fetchPage({ before: state.before, limit }));
}

/**
 * 刷新：以最新一段为准重建状态。prev 是刷新前显示的状态。prev 向上加载过（extended）时，用最新一段的游标接着重读，
 * 直到条数达到“prev 的条数 + 新条目数（至多 TIMELINE_PAGE_LIMIT）”或者没有更早的条目为止。是否读够只看条数，
 * 不看某个条目是否出现：插件修改、删除、重排已显示的条目或更正它们的时间后，显示的范围不会缩回最新一段。
 * 结果整体替换 prev，不保留旧副本。任何一页失败时抛错，不返回部分结果（调用方保留 prev）。
 */
export async function reread(prev: TimelineState, latest: TimelineContent, fetchPage: FetchPage): Promise<{ state: TimelineState; added: NewItems }> {
  let state = fromLatest(latest);
  if (prev.extended) {
    state.extended = true;
    const goal = () => prev.items.length + Math.min(newItems(prev, state).count, TIMELINE_PAGE_LIMIT);
    while (state.before !== null && state.items.length < goal()) {
      const limit = Math.min(TIMELINE_MAX_LIMIT, goal() - state.items.length);
      state = { ...prependPage(state, await fetchPage({ before: state.before, limit })), extended: true };
    }
  }
  return { state, added: newItems(prev, state) };
}
