// 一个面板（加节点）的取数控制器：面板内容的所有 content() 请求都由它串行发出，包括 timeline 的最新一段、加载更多和刷新时的重读
// （plugin-api.md“面板”）。不依赖 DOM，由 plugins-panels 测试直接测试。
import { fromLatest, readOlder, reread, type NewItems, type TimelineContent, type TimelinePage, type TimelineState } from "./timeline.ts";
import type { PanelContent, PanelSpec } from "./types.ts";

/** 取面板内容；page 只用于 timeline。失败时抛错。 */
export type FetchContent = (page?: TimelinePage) => Promise<PanelContent>;

export interface PanelLoaderView {
  /** 最近一次成功取到的内容；timeline 时条目以 timeline 为准。null 表示还没有取到过。 */
  content: PanelContent | null;
  /** content 是 timeline 时的显示状态（含加载过的更早条目）。 */
  timeline: TimelineState | null;
  /** 有任务在执行（刷新或加载更多）。 */
  running: boolean;
  /** 有带 page 的请求在途（加载更多或重读），界面显示“加载中”。 */
  busy: boolean;
  /**
   * refresh：最近一次刷新失败，显示的是刷新前的内容（列表、表格的行动作禁用，timeline 不能加载更多），可以重试；
   * older：最近一次加载更多失败，可以重试。之后成功的刷新清除两者，成功的加载更多清除 older。
   */
  error: { kind: "refresh" | "older"; message: string } | null;
}

/** added 是这次变化带来的 timeline 新条目数，只有 timeline 的刷新成功时有值。 */
export type LoaderListener = (view: PanelLoaderView, added: NewItems | null) => void;

/** 面板内容的接口地址；page 只用于 timeline 加载更多。 */
export function panelUrl(panel: PanelSpec, nodeId?: string, page?: TimelinePage): string {
  const query = new URLSearchParams();
  if (nodeId) query.set("nodeId", nodeId);
  if (page) { query.set("before", page.before); query.set("limit", String(page.limit)); }
  const text = query.toString();
  return `/api/plugins/${encodeURIComponent(panel.source)}/panels/${encodeURIComponent(panel.id)}${text ? "?" + text : ""}`;
}

/** 当前内容里 rowId 这一行（表格行或列表项）是否仍提供 actionId。 */
export function rowOffers(content: PanelContent | null, rowId: string, actionId: string): boolean {
  if (content?.type === "table") return content.rows.some((row) => row.rowId === rowId && !!row.actions?.includes(actionId));
  if (content?.type === "list") return content.items.some((item) => item.id === rowId && !!item.actions?.includes(actionId));
  return false;
}

/** 已失效的控制器不再发请求：正在执行的任务就此结束。 */
class Disposed extends Error {}

/**
 * 同一面板和节点的请求按发出顺序一个接一个执行，跨控制器实例：关闭后马上重开同一面板时，
 * 新实例的请求等旧实例在途的请求结束后才发出，插件不会同时收到同一面板的两个请求。
 */
const lanes = new Map<string, Promise<void>>();

/**
 * 串行执行：同一时间只有一个任务。refresh() 只记下“需要刷新”，空闲时开始执行；任务进行中多次调用合并成一次，
 * 当前任务结束后再从最新一段重来。loadOlder() 只在空闲时执行。
 * 刷新以当时显示的内容为基准，成功后整体替换；失败时显示的内容和 timeline 的展开范围保持不变，下一次刷新仍以它为基准。
 * dispose() 之后不再发任何请求，迟到的结果丢弃。
 */
export class PanelLoader {
  private current: PanelLoaderView = { content: null, timeline: null, running: false, busy: false, error: null };
  private dirty = false;
  private disposed = false;
  private readonly listeners = new Set<LoaderListener>();
  private readonly lane: string;
  private readonly fetchContent: FetchContent;

  /** lane 区分面板和节点（同一 lane 的请求跨实例串行）。 */
  constructor(lane: string, fetchContent: FetchContent) {
    this.lane = lane; this.fetchContent = fetchContent;
  }

  get view(): PanelLoaderView { return this.current; }

  subscribe(listener: LoaderListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** 收到影响本面板的变化（含首次显示、连接重建）。 */
  refresh(): void {
    if (this.disposed) return;
    this.dirty = true;
    void this.pump();
  }

  /** timeline 加载更早的条目。 */
  loadOlder(): void {
    const { running, timeline, error } = this.current;
    if (this.disposed || running || !timeline || timeline.before === null || error?.kind === "refresh") return;
    void this.pump(() => this.older(timeline));
  }

  /** 当前内容里这一行是否仍可执行该动作：刷新失败时显示的是旧内容，不可执行。 */
  allowsRow(rowId: string, actionId: string): boolean {
    return this.current.error?.kind !== "refresh" && rowOffers(this.current.content, rowId, actionId);
  }

  dispose(): void { this.disposed = true; this.listeners.clear(); }

  private emit(patch: Partial<PanelLoaderView>, added: NewItems | null = null): void {
    if (this.disposed) return;
    this.current = { ...this.current, ...patch };
    for (const listener of [...this.listeners]) listener(this.current, added);
  }

  private async pump(first?: () => Promise<void>): Promise<void> {
    if (this.current.running || this.disposed) return;
    this.emit({ running: true });
    try {
      if (first) await first();
      while (this.dirty && !this.disposed) { this.dirty = false; await this.refreshOnce(); }
    } finally {
      this.emit({ running: false, busy: false });
    }
  }

  /** 按 lane 排队发一个请求；排到时已失效则不发。 */
  private async request(page?: TimelinePage): Promise<PanelContent> {
    const before = lanes.get(this.lane) ?? Promise.resolve();
    let done!: () => void;
    const mine = new Promise<void>((resolve) => { done = resolve; });
    const tail = before.then(() => mine);
    lanes.set(this.lane, tail);
    try {
      await before;
      if (this.disposed) throw new Disposed();
      if (page && !this.current.busy) this.emit({ busy: true });
      const value = await this.fetchContent(page);
      if (this.disposed) throw new Disposed();
      return value;
    } finally {
      done();
      if (lanes.get(this.lane) === tail) lanes.delete(this.lane);
    }
  }

  private async fetchPage(page: TimelinePage): Promise<TimelineContent> {
    const value = await this.request(page);
    if (value.type !== "timeline") throw new Error("插件返回的内容不是 timeline");
    return value;
  }

  private async refreshOnce(): Promise<void> {
    const base = this.current;
    try {
      const latest = await this.request();
      if (latest.type !== "timeline") { this.emit({ content: latest, timeline: null, error: null }); return; }
      if (base.content?.type !== "timeline" || !base.timeline) { this.emit({ content: latest, timeline: fromLatest(latest), error: null }); return; }
      const { state, added } = await reread(base.timeline, latest, (page) => this.fetchPage(page));
      this.emit({ content: latest, timeline: state, busy: false, error: null }, added);
    } catch (error) {
      if (error instanceof Disposed) return;
      this.emit({ busy: false, error: { kind: "refresh", message: reason(error) } });
    }
  }

  private async older(base: TimelineState): Promise<void> {
    try {
      this.emit({ timeline: await readOlder(base, (page) => this.fetchPage(page)), busy: false, error: null });
    } catch (error) {
      if (error instanceof Disposed) return;
      this.emit({ busy: false, error: { kind: "older", message: reason(error) } });
    }
  }
}

const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
