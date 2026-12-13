// timeline 面板的分页、刷新与串行执行（plugin-api.md“面板”的“timeline 分页”“timeline 更新”）。不依赖 DOM，由 plugins-panels 测试直接测试。
import type { PanelContent } from "./types.ts";

export type TimelineContent = Extract<PanelContent, { type: "timeline" }>;
export type TimelineItem = TimelineContent["items"][number];
export interface TimelinePage { before: string; limit: number }
/** 带 page 取一页更早的条目；失败时抛错。 */
export type FetchPage = (page: TimelinePage) => Promise<TimelineContent>;

/** 每次向上加载的条数，也是刷新时重读条数的余量。 */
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
  /** 用户向上加载过、显示的条目比最新一段多。刷新时要重读这部分。 */
  extended: boolean;
}

export interface TimelineView {
  state: TimelineState;
  /** 正在向插件请求更早的条目（加载更多或刷新时重读）。 */
  busy: boolean;
  /** 最近一次加载更多或重读失败的原因；之后成功应用新内容时清除。 */
  error: string | null;
}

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

const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

/** 加载更多：取当前游标之前的一页。失败时状态不变，返回错误。 */
export async function readOlder(state: TimelineState, fetchPage: FetchPage, limit = TIMELINE_PAGE_LIMIT): Promise<{ state: TimelineState; error: string | null }> {
  if (state.before === null) return { state, error: null };
  try { return { state: prependPage(state, await fetchPage({ before: state.before, limit })), error: null }; }
  catch (error) { return { state, error: reason(error) }; }
}

/**
 * 刷新：以最新一段为准重建状态。prev 向上加载过（extended）时，用最新一段的游标接着重读，
 * 读到 prev 最早的条目、条数达到“prev 的条数 + 最新一段里的新条目数”、或者没有更早的条目为止；
 * 条数达到后仍没读到 prev 最早的条目（如中间补录了条目）时最多再读到“prev 的条数 + 一页”。
 * 整体替换 prev，不保留旧副本：插件修改、删除、重排已加载过的条目后，显示的就是插件当前的内容。
 * 重读中途失败时返回已经读到的部分和错误，游标停在失败的那一页，可以从那里继续加载。
 */
export async function reread(prev: TimelineState, latest: TimelineContent, fetchPage: FetchPage): Promise<{ state: TimelineState; error: string | null }> {
  let state = fromLatest(latest);
  if (!prev.extended || !prev.items.length) return { state, error: null };
  const known = new Set(prev.items.map((item) => item.id));
  const target = prev.items.length + latest.items.filter((item) => !known.has(item.id)).length;
  const cap = prev.items.length + TIMELINE_PAGE_LIMIT;
  const oldest = prev.items[0].id;
  const reached = () => state.items.some((item) => item.id === oldest);
  while (state.before !== null && !reached() && state.items.length < cap) {
    const goal = state.items.length < target ? target : cap;
    const limit = Math.min(TIMELINE_MAX_LIMIT, goal - state.items.length);
    let page: TimelineContent;
    try { page = await fetchPage({ before: state.before, limit }); }
    catch (error) { return { state, error: reason(error) }; }
    state = prependPage(state, page);
  }
  return { state, error: null };
}

/** latest 里有、prev 里没有的条目数（用于“N 条新条目”提示）。 */
export function newCount(prev: TimelineState, latest: TimelineContent): number {
  const known = new Set(prev.items.map((item) => item.id));
  return latest.items.filter((item) => !known.has(item.id)).length;
}

/**
 * 一个 timeline 面板的加载更多与刷新，串行执行：同一时间最多一个任务在向插件请求。
 * - 加载更多在有任务时忽略（按钮也处于禁用状态）。
 * - 有任务时到达的最新一段只记下最后一次，当前任务结束后再刷新一次，不并发，也不排队多次。
 * 每次状态变化调用 onChange；added 是这次刷新带来的新条目数。
 */
export class TimelineController {
  private current: TimelineView;
  private running = false;
  private queued: TimelineContent | null = null;
  private disposed = false;
  private readonly fetchPage: FetchPage;
  private readonly onChange: (view: TimelineView, added: number) => void;

  constructor(latest: TimelineContent, fetchPage: FetchPage, onChange: (view: TimelineView, added: number) => void) {
    this.current = { state: fromLatest(latest), busy: false, error: null };
    this.fetchPage = fetchPage; this.onChange = onChange;
  }

  get view(): TimelineView { return this.current; }

  /** PanelView 重新拉取到的最新一段。 */
  setLatest(latest: TimelineContent): void {
    if (this.disposed) return;
    if (this.running) { this.queued = latest; return; }
    const prev = this.current.state;
    void this.run((fetchPage) => reread(prev, latest, fetchPage), newCount(prev, latest));
  }

  /** 加载更早的条目。 */
  loadOlder(): void {
    if (this.disposed || this.running || this.current.state.before === null) return;
    const prev = this.current.state;
    void this.run((fetchPage) => readOlder(prev, fetchPage), 0);
  }

  dispose(): void { this.disposed = true; }

  private emit(view: TimelineView, added: number): void {
    if (this.disposed) return;
    this.current = view;
    this.onChange(view, added);
  }

  private async run(task: (fetchPage: FetchPage) => Promise<{ state: TimelineState; error: string | null }>, added: number): Promise<void> {
    this.running = true;
    // 真正发出请求时才显示“加载中”：不需要重读的刷新不闪烁。
    const fetchPage: FetchPage = (page) => {
      if (!this.current.busy) this.emit({ ...this.current, busy: true }, 0);
      return this.fetchPage(page);
    };
    try {
      const result = await task(fetchPage);
      this.emit({ state: result.state, busy: false, error: result.error }, added);
    } finally {
      this.running = false;
      const next = this.queued; this.queued = null;
      if (next && !this.disposed) this.setLatest(next);
    }
  }
}
