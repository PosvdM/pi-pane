// 按服务端记录的请求去向跟随会话切换（architecture.md“会话切换”）。
// 本页在某个会话上发出的每个控制请求都登记，不按请求类型挑选：服务端给出的去向（GET /api/requests/:requestId）和页面当前停留的会话不同，就打开去向。
// 哪些请求会冷启动、会切换会话，只由服务端判断。
//
// 登记分两处：
// - 内存（Follower.entries）：发出请求时的导航代次、页面因这次请求所在的会话、查询编号、重查计时器。
// - sessionStorage（SWITCHES_KEY）：只用于页面在请求结算之前刷新的情况。每条带写入它的标签页 tabId（tab.ts）、发起会话、页面因这次请求所在的会话（at）和写入时间。
//   满足任一条件即删除：去向已定（settled）；超过 SWITCH_RETENTION_MS；不是本标签页写的（“复制标签页”会复制 sessionStorage）；
//   页面打开的会话不是它的 at（用户已从这个会话导航离开，或刷新后不在这个会话上）。
// 纯逻辑，存储、导航和查询由调用方传入，可在 Node.js 中测试。

export const SWITCHES_KEY = "pi-pane.switches";
/** sessionStorage 中最多保留的登记条数，超出时删除最早的。 */
export const SWITCH_LIMIT = 20;
/** sessionStorage 中登记的保留期，与服务端请求记录的保留期（RequestLedger，结束后 24 小时）相同。 */
export const SWITCH_RETENTION_MS = 86_400_000;
/** 内存中最多保留的登记条数，超出时删除最早的。 */
export const WATCH_LIMIT = 50;
/** 单次去向查询的超时；超时按去向未定处理。 */
export const LANDING_TIMEOUT_MS = 10_000;
/** 去向未定时重查的起始间隔，每次加倍，最长 FOLLOW_RETRY_MAX_MS。 */
export const FOLLOW_RETRY_MS = 1_000;
export const FOLLOW_RETRY_MAX_MS = 30_000;

/** 服务端记录的请求去向（PaneRequestLanding）。 */
export interface Landing { sessionId: string | null; settled: boolean }
interface Stored { tab: string; from: string; at: string; time: number }

export interface FollowEnv {
  /** sessionStorage；不可用时为 null，登记只保存在内存中。 */
  storage: Storage | null;
  /** 本页的 tabId；尚未确定时为 null，此时不写 sessionStorage。 */
  tab: () => string | null;
  /** 当前导航代次。 */
  nav: () => number;
  /** 打开会话：同步递增导航代次，返回的 Promise 在打开结束时完成。 */
  open: (id: string) => Promise<void>;
  /** 查询去向；网络错误、超时时抛错，按去向未定处理。 */
  landing: (requestId: string) => Promise<Landing>;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

interface Entry {
  /** 发起请求的会话。 */
  from: string;
  /** 页面因这次请求所在的会话：发起时是 from，每次跟随后是跟随到的会话。 */
  at: string;
  /** 页面在 at 上的导航代次。用户手动导航后不等于当前代次，这条登记不再带走页面。 */
  nav: number;
  followed: boolean;
  settled: boolean;
  /** 已发出的查询编号和已采用的最新查询编号：晚返回的旧查询不覆盖新结果。 */
  issued: number;
  applied: number;
  delay: number;
  timer?: unknown;
}

let memoryRecords: Record<string, Stored> = {};

function valid(value: unknown): value is Stored {
  const v = value as Stored;
  return !!v && typeof v === "object" && typeof v.tab === "string" && typeof v.from === "string" && typeof v.at === "string" && typeof v.time === "number";
}
function load(storage: Storage | null): Record<string, Stored> {
  if (!storage) return { ...memoryRecords };
  let value: unknown;
  try { value = JSON.parse(storage.getItem(SWITCHES_KEY) ?? "{}"); } catch { return { ...memoryRecords }; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  // 旧版的登记（值是发起会话的字符串）没有 tabId，按不是本标签页写的处理。
  return Object.fromEntries(Object.entries(value).filter(([, record]) => valid(record))) as Record<string, Stored>;
}
function save(storage: Storage | null, records: Record<string, Stored>): void {
  const ids = Object.keys(records);
  for (const id of ids.slice(0, Math.max(0, ids.length - SWITCH_LIMIT))) delete records[id];
  memoryRecords = records;
  try {
    if (!storage) return;
    if (ids.length) storage.setItem(SWITCHES_KEY, JSON.stringify(records)); else storage.removeItem(SWITCHES_KEY);
  } catch { /* 只保存在内存中。 */ }
}

export class Follower {
  private entries = new Map<string, Entry>();
  // 不用参数属性：Node.js 只去掉类型就能运行本文件。
  private readonly env: FollowEnv;
  constructor(env: FollowEnv) { this.env = env; }
  private now(): number { return (this.env.now ?? Date.now)(); }
  private setTimer(callback: () => void, ms: number): unknown { return (this.env.setTimer ?? setTimeout)(callback, ms); }
  private clearTimer(timer: unknown): void { if (timer !== undefined) (this.env.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(timer); }

  private store(requestId: string, entry: Entry): void {
    const tab = this.env.tab(); if (!tab) return;
    const records = load(this.env.storage); const time = records[requestId]?.time ?? this.now();
    delete records[requestId]; records[requestId] = { tab, from: entry.from, at: entry.at, time };
    save(this.env.storage, records);
  }
  private unstore(requestId: string): void {
    const records = load(this.env.storage); if (!(requestId in records)) return;
    delete records[requestId]; save(this.env.storage, records);
  }
  private add(requestId: string, entry: Entry): void {
    const old = this.entries.get(requestId); if (old) this.clearTimer(old.timer);
    this.entries.delete(requestId); this.entries.set(requestId, entry);
    for (const [key, evicted] of [...this.entries].slice(0, Math.max(0, this.entries.size - WATCH_LIMIT))) { this.clearTimer(evicted.timer); this.entries.delete(key); }
  }

  /** 发出控制请求之前登记：from 是请求发往的会话，nav 是发起时的导航代次。 */
  track(requestId: string, from: string, nav: number): void {
    const entry: Entry = { from, at: from, nav, followed: false, settled: false, issued: 0, applied: 0, delay: 0 };
    this.add(requestId, entry); this.store(requestId, entry);
  }

  /**
   * 页面将要打开会话 id（id 为 null 表示离开主会话视图）时调用，打开之前同步调用。删除 sessionStorage 中失效的登记（见文件头），
   * 返回本标签页在 id 上、内存中没有的登记：页面在请求结算之前刷新过，打开成功后用 resume 继续跟随。
   */
  opening(id: string | null): string[] {
    const tab = this.env.tab(); const now = this.now();
    const records = load(this.env.storage); const kept: Record<string, Stored> = {}; const resume: string[] = [];
    for (const [requestId, record] of Object.entries(records)) {
      if (record.tab !== tab || record.at !== id || now - record.time > SWITCH_RETENTION_MS) continue;
      kept[requestId] = record;
      if (!this.entries.has(requestId)) resume.push(requestId);
    }
    if (Object.keys(kept).length !== Object.keys(records).length) save(this.env.storage, kept);
    return resume;
  }
  /** 刷新后打开了登记的会话：在当前导航代次上恢复这条登记，并查询去向。 */
  resume(requestId: string): Promise<void> {
    const record = load(this.env.storage)[requestId]; if (!record || this.entries.has(requestId)) return Promise.resolve();
    this.add(requestId, { from: record.from, at: record.at, nav: this.env.nav(), followed: record.at !== record.from, settled: false, issued: 0, applied: 0, delay: 0 });
    return this.follow(requestId);
  }

  /**
   * 按服务端记录的去向跟随 requestId。当前导航代次等于登记的代次时才查询；查询各自记下发出时的代次和编号，返回后核对：
   * 代次已变（用户导航了，或更新的查询已经跟随）或已有更新的查询被采用时，丢弃这个结果。去向与页面所在的会话不同时打开去向。
   * 去向未定（含查询失败、超时）时退避重查，直到去向已定、用户导航离开或登记被淘汰。
   */
  async follow(requestId: string): Promise<void> {
    const entry = this.entries.get(requestId);
    if (!entry || entry.settled || entry.nav !== this.env.nav()) return;
    this.clearTimer(entry.timer); entry.timer = undefined;
    const ticket = ++entry.issued; const at = entry.nav;
    let landing: Landing | null = null;
    try { landing = await this.env.landing(requestId); } catch { /* 按去向未定处理。 */ }
    if (this.entries.get(requestId) !== entry || ticket <= entry.applied || entry.nav !== at || this.env.nav() !== at) return;
    entry.applied = ticket;
    if (landing?.settled) { entry.settled = true; this.unstore(requestId); }
    const to = landing?.sessionId;
    let opened: Promise<void> | undefined;
    if (to && to !== entry.at) {
      entry.at = to; entry.followed = true;
      // 先把 sessionStorage 中的登记改到去向，打开去向时（opening）不会被当作已离开的登记删除。
      if (!entry.settled) this.store(requestId, entry);
      opened = this.env.open(to); entry.nav = this.env.nav();
    }
    if (!entry.settled) {
      entry.delay = entry.delay ? Math.min(FOLLOW_RETRY_MAX_MS, entry.delay * 2) : FOLLOW_RETRY_MS;
      entry.timer = this.setTimer(() => { entry.timer = undefined; void this.follow(requestId); }, entry.delay);
    }
    await opened;
  }

  /** 正在看的会话收到 pane_session_replaced：本页在当前视图上、去向还没定的请求重新查询。 */
  replaced(): void {
    const nav = this.env.nav();
    for (const [requestId, entry] of this.entries) if (entry.nav === nav && !entry.settled) void this.follow(requestId);
  }

  /** 结果是否仍属于用户正在看的视图：导航代次仍是发起时的 origin，或是本页因这次请求跟随后的代次。 */
  stillHere(requestId: string, origin: number): boolean {
    const entry = this.entries.get(requestId); const nav = this.env.nav();
    return nav === origin || (!!entry?.followed && entry.nav === nav);
  }
  /** 本页是否已因这次请求跟随到另一个会话。 */
  followed(requestId: string): boolean { return this.entries.get(requestId)?.followed === true; }
}
