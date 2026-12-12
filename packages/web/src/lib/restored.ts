// 输入框草稿的保存、在途提交，以及停止、关闭或提交失败时取回的草稿（architecture.md“取回草稿的交付”）。
// 取回的草稿一律放回所属会话的输入框，不经确认框：该会话的输入框在本标签页挂载时直接放回；
// 未挂载时每批存成一条独立的待放回记录，输入框挂载时取走。
// localStorage 写入失败（如超出配额）时记录暂存在内存，只保留到页面关闭前，由输入框显示错误提示。
// 纯逻辑，Storage 和 Web Locks 由调用方传入，可在 Node.js 中测试。
import { isEmpty, normalize } from "./draft.ts";
import { Store } from "./store.ts";
import { TAB_ID, tabLock } from "./tab.ts";
import type { DraftNode } from "./types.ts";

/** uncertain：无法确认是否已经发送的草稿。 */
export interface RestoredDraft { nodes: DraftNode[]; uncertain: boolean }
/** 本标签页挂载的输入框。deliver 把草稿放在现有内容之前，返回前须保存输入框内容，之后才删除待放回记录。 */
export interface ComposerHandle { deliver: (drafts: RestoredDraft[], message: string | null) => void }
interface Batch { at: number; drafts: RestoredDraft[] }
/** 归属不明草稿的提示：放回时的条数与最近一次放回的时间。 */
export interface Notice { count: number; at: number }
/**
 * 在途提交：提交时从输入框移出的内容。key 同时是提交期间持有的 Web Lock 名称。记录写入后不移动、不复制，放回时由一个页面在这把锁内完成。
 * requestId：主会话输入框发出的控制请求。请求可能使会话切换（冷启动换 id），这时内容放回服务端记录的去向（Landing）。
 */
export interface Flight { sessionId: string; key: string; nodes: DraftNode[]; at: number; requestId?: string }
/**
 * 查询控制请求的去向（session.ts 的 requestLanding，GET /api/requests/:requestId）：返回请求最后落到的会话；服务端没有这个请求的记录时为 null，
 * 按发起提交的会话处理。网络错误或请求仍可能切换会话时抛错，稍后再查。
 */
export type Landing = (requestId: string) => Promise<string | null>;
type Locks = Pick<LockManager, "request">;

/**
 * 键中的会话 id 编码：字母、数字、“_”“-”原样保留，其余每个 UTF-16 码元写成“%”加 4 位十六进制。
 * 编码可逆、不含分隔符“.”，对任意字符串（包括孤立代理项）都不抛错；按前缀查找时
 * 一个会话的前缀不会是另一个会话键的前缀（例如 a 与 a.b）。
 */
export const encodeId = (sessionId: string) => sessionId.replace(/[^A-Za-z0-9_-]/g, (c) => "%" + c.charCodeAt(0).toString(16).padStart(4, "0"));
/**
 * 插件会话节点在本文件各类记录中使用的“会话 id”：“plugin”、来源和节点 id 以 NUL 分隔。插件节点的输入框与主会话共用同一套
 * 草稿、在途提交、待放回记录和提示（architecture.md“取回草稿的交付”）。主会话用 pi 的会话 id（UUID），不含 NUL，
 * 两者不会相同；NUL 也不会出现在插件 id 中，来源和节点 id 的边界不会混淆。
 */
export const pluginDraftScope = (source: string, nodeId: string) => `plugin\u0000${source}\u0000${nodeId}`;
export const noticeKey = (sessionId: string) => `pi-pane.notice.${sessionId}`;
export const batchPrefix = (sessionId: string) => `pi-pane.restored.${encodeId(sessionId)}.`;
export const flightPrefix = (sessionId: string) => `pi-pane.inflight.${encodeId(sessionId)}.`;
const FLIGHT_ROOT = "pi-pane.inflight.";

/** 在途提交的页面已关闭、但锁可能尚未登记的保护期，以及没有 Web Locks 时判定为遗留记录的时长（大于发送的网络重试上限）。 */
export const FLIGHT_GRACE_MS = 2_000;
export const FLIGHT_STALE_MS = 130_000;
/** 在途记录的锁被其他页面持有时的重查间隔：提交的页面仍在等待结果，或刷新时旧页面尚未释放锁。 */
export const FLIGHT_HELD_RECHECK_MS = 1_000;
/** 去向查不到（网络错误或请求仍可能切换会话）时重查的间隔：从 FLIGHT_HELD_RECHECK_MS 起每次加倍，最长为这个值。 */
export const LANDING_RETRY_MAX_MS = 30_000;

/** 未能写入 localStorage 的记录：键 → 所属会话与值。读取时优先于 localStorage。 */
const memory = new Map<string, { sessionId: string; value: string }>();
/** 有记录只保存在内存中的会话。 */
export const unsavedSessions = new Store<ReadonlySet<string>>(new Set());
/** 提示记录变化的计数，输入框订阅后重新读取。 */
export const noticeChanged = new Store(0);
let unloadGuard = false;

function changed(): void {
  unsavedSessions.set(new Set([...memory.values()].map((entry) => entry.sessionId)));
  // 关闭或刷新页面会丢掉内存中的记录，请浏览器先确认。
  if (memory.size && !unloadGuard && typeof window !== "undefined") {
    unloadGuard = true;
    window.addEventListener("beforeunload", (event) => { if (memory.size) event.preventDefault(); });
  }
}

/** 写入或删除一条记录；写入失败时保存在内存并返回 false，不抛错。 */
function persist(storage: Storage, sessionId: string, key: string, value: string | null): boolean {
  const had = memory.delete(key);
  recordsChanged.set((n) => n + 1);
  try {
    if (value === null) storage.removeItem(key); else storage.setItem(key, value);
    if (had) changed();
    return true;
  } catch {
    if (value !== null) memory.set(key, { sessionId, value });
    changed();
    return false;
  }
}
function read(storage: Storage, key: string): string | null {
  return memory.get(key)?.value ?? storage.getItem(key);
}
function keys(storage: Storage, prefix: string): string[] {
  const found = new Set([...memory.keys()].filter((key) => key.startsWith(prefix)));
  for (let i = 0; i < storage.length; i++) { const key = storage.key(i); if (key?.startsWith(prefix)) found.add(key); }
  return [...found];
}
function parse(storage: Storage, key: string): any {
  try { return JSON.parse(read(storage, key) ?? "null"); } catch { return null; }
}
/** 本标签页写入或删除记录的计数，侧栏订阅后重新计算哪些会话在本浏览器中有记录（localSessions）。 */
export const recordsChanged = new Store(0);

/** 前缀下各键的时间部分（键为“前缀 + 时间-随机串”），取严格大于已有记录的值，同一毫秒内的先后也能区分。 */
function nextAt(storage: Storage, prefix: string): number {
  const last = Math.max(0, ...keys(storage, prefix).map((key) => Number(key.slice(prefix.length).split("-")[0]) || 0));
  return Math.max(Date.now(), last + 1);
}
const suffix = (at: number) => `${at}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * 输入框草稿按标签页分键：pi-pane.tabdraft.<编码后的会话 id>.<tabId>（tab.ts），只由该标签页写入，保存就是直接写入，不比较、不合并。
 * 已关闭标签页的草稿由打开同一会话的其他标签页收养（adoptDrafts）。旧版没有 tabId 的共用键 pi-pane.draft.<会话 id> 当作没有主人的键收养；
 * 新键用不同的前缀，任何会话 id 的旧键都不会与新键相同。
 */
export const draftPrefix = (sessionId: string) => `pi-pane.tabdraft.${encodeId(sessionId)}.`;
export const draftKey = (sessionId: string, tabId: string) => draftPrefix(sessionId) + tabId;
export const legacyDraftKey = (sessionId: string) => `pi-pane.draft.${sessionId}`;
/** 收养旧版共用键时在标签页之间串行用的锁。 */
export const legacyLock = (sessionId: string) => `pi-pane.adopt.${encodeId(sessionId)}`;
const parseNodes = (raw: string | null): DraftNode[] => { try { const nodes = JSON.parse(raw ?? "null"); return Array.isArray(nodes) ? normalize(nodes) : []; } catch { return []; } };

export function loadDraft(storage: Storage, sessionId: string, tabId: string): DraftNode[] {
  return parseNodes(read(storage, draftKey(sessionId, tabId)));
}
/** 保存本标签页的输入框草稿，空草稿删除记录。返回是否已写入 localStorage；写入成功时删除此前收养、因写入失败留下的原键（见 releaseAdopted）。 */
export function saveDraft(storage: Storage, sessionId: string, tabId: string, nodes: DraftNode[], locks: Locks | null = defaultLocks()): boolean {
  const saved = persist(storage, sessionId, draftKey(sessionId, tabId), isEmpty(nodes) ? null : JSON.stringify(normalize(nodes)));
  if (saved) void releaseAdopted(storage, sessionId, locks);
  return saved;
}

/**
 * 已收养、但本页写入失败而保留的原键：键 → 所属会话、原主（旧版共用键为 null）和收养时读到的值。再次扫描时跳过同一内容，
 * 本页之后写入该会话的草稿成功时删除原键。
 */
const adopted = new Map<string, { sessionId: string; owner: string | null; value: string }>();
/**
 * 删除已收养、因本页写入失败而保留的原键。删除与收养相同，在原主的锁内（不等待）进行，并核对值仍是收养时读到的那份：
 * 取不到锁（原主是刷新后仍在使用这个 tabId 的页面）时不删，下次写入成功时再试；值已变化（原主写入了新内容）时不删，
 * 不再跳过它，由之后的收养按新内容处理。
 */
async function releaseAdopted(storage: Storage, sessionId: string, locks: Locks | null): Promise<void> {
  if (!locks) return;
  for (const [key, entry] of [...adopted]) {
    if (entry.sessionId !== sessionId) continue;
    await locks.request(entry.owner ? tabLock(entry.owner) : legacyLock(sessionId), { ifAvailable: true }, (lock) => {
      if (!lock || adopted.get(key) !== entry) return;
      adopted.delete(key);
      try { if (storage.getItem(key) === entry.value) storage.removeItem(key); } catch { /* 原键留给之后的收养。 */ }
    }).catch(() => {});
  }
}

/**
 * 把收养的草稿接进本页输入框：收养的内容在前、本页原有内容在后，用空行分隔，并立即写入本页的键。
 * 返回是否已写入 localStorage；undefined 表示输入框已不属于该会话（切换了会话或已卸载），不收养。
 * legacy：来自旧版共用键。
 */
export type Absorb = (nodes: DraftNode[], legacy: boolean) => boolean | undefined;

/**
 * 收养本会话中已关闭标签页的草稿，在打开会话、页面回到前台和其他标签页关闭（watchOwner）时调用。
 * 对每个其他 tabId 的键试取 pi-pane.tab.<tabId>（不等待）：取不到说明那个标签页还开着，跳过；
 * 取得说明它已关闭，在锁内重新读取（可能已被其他标签页收养），先由 absorb 写入本页的键，成功后才删除原键；写入失败时保留原键。
 * 旧版共用键用 legacyLock 串行，直接收养。没有 Web Locks 时无法判断标签页是否已关闭，不收养任何键。
 * 返回因仍开着而跳过的 tabId，调用方可用 watchOwner 等它关闭。
 */
export async function adoptDrafts(storage: Storage, sessionId: string, tabId: string, absorb: Absorb, locks: Locks | null = defaultLocks()): Promise<string[]> {
  if (!locks) return [];
  const prefix = draftPrefix(sessionId);
  const found: { key: string; owner: string | null }[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i); const owner = key?.startsWith(prefix) ? key.slice(prefix.length) : null;
    if (key && owner && owner !== tabId && TAB_ID.test(owner)) found.push({ key, owner });
  }
  if (storage.getItem(legacyDraftKey(sessionId)) !== null) found.push({ key: legacyDraftKey(sessionId), owner: null });
  const held: string[] = [];
  for (const { key, owner } of found) {
    const take = () => {
      const value = storage.getItem(key);
      if (value === null || adopted.get(key)?.value === value) return;
      const nodes = parseNodes(value);
      if (!isEmpty(nodes)) {
        const saved = absorb(nodes, owner === null);
        if (saved === undefined) return;
        if (!saved) { adopted.set(key, { sessionId, owner, value }); return; }
      }
      adopted.delete(key);
      try { storage.removeItem(key); } catch { /* 下次收养时重试。 */ }
    };
    await locks.request(owner ? tabLock(owner) : legacyLock(sessionId), { ifAvailable: true }, (lock) => {
      if (lock) take(); else if (owner && storage.getItem(key) !== null) held.push(owner);
    });
  }
  return held;
}

/** 等到的锁释放后再等多久才收养：刷新中的页面在这段时间内通常已重新取得同一个锁，它的草稿不会被收走。 */
export const ADOPT_SETTLE_MS = 3_000;
/**
 * 收养时仍开着的标签页关闭后再收养：在它的锁上排一个等待请求，取得（那个标签页关闭或正在刷新）后立即释放并调用 closed，
 * 调用方等 ADOPT_SETTLE_MS 后再调用 adoptDrafts。signal 中止时撤销等待。
 */
export function watchOwner(locks: Locks, owner: string, signal: AbortSignal, closed: () => void): void {
  locks.request(tabLock(owner), { signal }, () => { if (!signal.aborted) closed(); }).catch(() => { /* 已撤销。 */ });
}

export function loadNotice(storage: Storage, sessionId: string): Notice | null {
  const notice = parse(storage, noticeKey(sessionId));
  return notice && Number(notice.count) > 0 ? { count: Number(notice.count), at: Number(notice.at) || 0 } : null;
}
/** 放回归属不明的草稿时累加提示条数。 */
export function addNotice(storage: Storage, sessionId: string, count: number): void {
  const old = loadNotice(storage, sessionId);
  const notice: Notice = { count: (old?.count ?? 0) + count, at: Math.max(Date.now(), (old?.at ?? 0) + 1) };
  persist(storage, sessionId, noticeKey(sessionId), JSON.stringify(notice));
  noticeChanged.set((n) => n + 1);
}
/** 移除提示。给出 before 时只移除在该时间之前放回的提示，期间新放回的保留。 */
export function clearNotice(storage: Storage, sessionId: string, before?: number): void {
  const old = loadNotice(storage, sessionId);
  if (!old && !memory.has(noticeKey(sessionId)) && storage.getItem(noticeKey(sessionId)) === null) return;
  if (old && before !== undefined && old.at >= before) return;
  persist(storage, sessionId, noticeKey(sessionId), null);
  noticeChanged.set((n) => n + 1);
}

const composers = new Map<string, ComposerHandle>();

/**
 * 把取回的草稿交给 sessionId 的输入框。message 为放进本标签页挂载的输入框时显示的通知，null 表示不显示。
 * 返回 composer：已放进输入框；stored：已存入待放回记录；memory：localStorage 写入失败，暂存在内存；none：没有非空草稿。
 */
export function deliverRestored(storage: Storage, sessionId: string, drafts: RestoredDraft[], message: string | null = "排队中的消息已放回输入框"): "composer" | "stored" | "memory" | "none" {
  const kept = drafts.filter((draft) => !isEmpty(draft.nodes));
  if (!kept.length) return "none";
  const composer = composers.get(sessionId);
  if (composer) { composer.deliver(kept, message); return "composer"; }
  // 每批一个键，写入不需要读取旧值，取走时也只删除读到的键，跨标签页不会覆盖或误删其他批次。
  const prefix = batchPrefix(sessionId);
  const batch: Batch = { at: nextAt(storage, prefix), drafts: kept };
  return persist(storage, sessionId, prefix + suffix(batch.at), JSON.stringify(batch)) ? "stored" : "memory";
}

/**
 * 把该会话的全部待放回记录交给本标签页挂载的输入框，之后只删除本次读到的记录。后存入的批次排在前面，
 * 与输入框挂载时逐批放到现有草稿之前的结果一致。输入框未挂载时不取；写入抛错时保留记录。
 */
export function takePending(storage: Storage, sessionId: string): boolean {
  const composer = composers.get(sessionId);
  if (!composer) return false;
  const batches: { key: string; batch: Batch }[] = [];
  for (const key of keys(storage, batchPrefix(sessionId))) {
    const batch = parse(storage, key);
    if (batch && Array.isArray(batch.drafts) && batch.drafts.every((d: any) => Array.isArray(d?.nodes))) {
      batches.push({ key, batch: { at: Number(batch.at) || 0, drafts: batch.drafts.map((d: any) => ({ nodes: normalize(d.nodes), uncertain: d.uncertain === true })) } });
    } else persist(storage, sessionId, key, null);
  }
  if (!batches.length) return false;
  batches.sort((a, b) => b.batch.at - a.batch.at || (a.key < b.key ? 1 : -1));
  composer.deliver(batches.flatMap(({ batch }) => batch.drafts), "取回的消息已放回输入框");
  for (const { key } of batches) persist(storage, sessionId, key, null);
  return true;
}

/** 输入框挂载时登记；返回注销函数。待放回记录由调用方用 takePending 取走。 */
export function attachComposer(sessionId: string, composer: ComposerHandle): () => void {
  composers.set(sessionId, composer);
  return () => { if (composers.get(sessionId) === composer) composers.delete(sessionId); };
}

/** 本页面正在等待结果的在途提交：键 → 释放 Web Lock 的回调。 */
const live = new Map<string, () => void>();

/** 解码键中的会话 id（encodeId 的逆运算）。 */
const decodeId = (value: string) => value.replace(/%([0-9a-f]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
/**
 * 在本浏览器中有草稿（任一标签页）、待放回记录或归属不明提示的会话 id。侧栏据此列出还没写入存档、但有这些记录的会话，
 * 例如冷启动的第一条消息被拒绝后用户切到了别的会话，消息放进新会话的待放回记录，用户能从侧栏回到它。
 * 在途提交不算：它记在发起提交的会话名下，结束或取回时放进去向会话。
 */
export function localSessions(storage: Storage): Set<string> {
  const found = new Set<string>();
  const all = new Set(memory.keys());
  for (let i = 0; i < storage.length; i++) { const key = storage.key(i); if (key) all.add(key); }
  for (const key of all) {
    const match = /^pi-pane\.(?:tabdraft|restored)\.([^.]+)\./.exec(key);
    if (match) found.add(decodeId(match[1]!));
    else if (key.startsWith("pi-pane.notice.")) found.add(key.slice("pi-pane.notice.".length));
  }
  return found;
}

/** 当前环境的 Web Locks；不可用时（例如非安全上下文）为 null。 */
const defaultLocks = (): Locks | null => (globalThis as { navigator?: { locks?: Locks } }).navigator?.locks ?? null;

/**
 * 提交前登记在途提交：内容存入 localStorage，并在提交期间持有以该键命名的 Web Lock，
 * 页面关闭时锁随之释放，其他页面据此判断记录已无人等待。调用方随后清空输入框，结束时必须调用 finishSubmit 或 settleSubmit。
 */
export function beginSubmit(storage: Storage, sessionId: string, nodes: DraftNode[], locks: Locks | null = defaultLocks(), requestId?: string): Flight {
  const prefix = flightPrefix(sessionId);
  const at = nextAt(storage, prefix);
  const flight: Flight = { sessionId, key: prefix + suffix(at), nodes: normalize(nodes), at, ...(requestId ? { requestId } : {}) };
  persist(storage, sessionId, flight.key, JSON.stringify({ at, nodes: flight.nodes, ...(requestId ? { requestId } : {}) }));
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  live.set(flight.key, release);
  void locks?.request(flight.key, () => held);
  return flight;
}

/**
 * 结束在途提交。sent：已送达，丢弃记录；failed：确定没有执行，原样放回；unknown：结果无法确认，放回并标记归属不明。
 * 放回不覆盖输入框中的现有内容，之后才删除记录。owner：放回的会话，默认是发起提交的会话。
 */
export function finishSubmit(storage: Storage, flight: Flight, end: "sent" | "failed" | "unknown", owner = flight.sessionId): void {
  if (end !== "sent") deliverRestored(storage, owner, [{ nodes: flight.nodes, uncertain: end === "unknown" }], end === "unknown" ? "结果无法确认的消息已放回输入框" : null);
  persist(storage, flight.sessionId, flight.key, null);
  live.get(flight.key)?.();
  live.delete(flight.key);
}

/**
 * 结束带 requestId 的在途提交（主会话输入框）。没送达时先查去向，放回去向会话（输入框挂载在本页时直接放入，否则存为待放回记录），
 * 再删除记录、释放锁；整个过程本页一直持有记录的锁。查不到去向时把结果（end）写进记录、释放锁，由 recoverFlights 稍后按去向放回。
 * 返回放回的会话；送达时为 null，交给恢复时为 undefined。
 */
export async function settleSubmit(storage: Storage, flight: Flight, end: "sent" | "failed" | "unknown", landing: Landing): Promise<string | null | undefined> {
  if (end === "sent") { finishSubmit(storage, flight, end); return null; }
  if (!flight.requestId) { finishSubmit(storage, flight, end); return flight.sessionId; }
  let owner: string;
  try { owner = (await landing(flight.requestId)) ?? flight.sessionId; }
  catch {
    rewriteFlight(storage, flight.sessionId, flight.key, JSON.stringify({ at: flight.at, nodes: flight.nodes, requestId: flight.requestId, end }));
    live.get(flight.key)?.();
    live.delete(flight.key);
    return undefined;
  }
  finishSubmit(storage, flight, end, owner);
  return owner;
}

/**
 * 改写在途记录（写明结果 end）。写入失败时：共享存储中已有这条记录的副本就保留它，不在内存里另存一份新值，
 * 记录只有一份，任何页面取回并删除它之后不会再放回一次；代价是结果退回未写明的状态，按无法确认放回。
 * 共享存储中没有副本（初次写入就失败，记录只在本页内存中）时照常存在内存。
 */
function rewriteFlight(storage: Storage, sessionId: string, key: string, value: string): void {
  recordsChanged.set((n) => n + 1);
  try { storage.setItem(key, value); if (memory.delete(key)) changed(); return; } catch { /* 下面按是否有共享副本处理。 */ }
  let shared = false;
  try { shared = storage.getItem(key) !== null; } catch { /* 按没有副本处理。 */ }
  if (shared) { if (memory.delete(key)) changed(); return; }
  memory.set(key, { sessionId, value }); changed();
}

/** 恢复时去向查不到的记录：键 → 下次查询的时间和当前间隔。 */
const retries = new Map<string, { next: number; delay: number }>();
/** 本页正在取回的在途记录：另一次扫描跳过它们，由正在处理的扫描安排重查。 */
const recovering = new Set<string>();

/**
 * 取回已无页面等待结果的在途提交（例如提交后刷新或关闭了页面、发送页查不到去向），扫描全部会话的在途记录。
 * 有 Web Locks 时以锁是否仍被持有判断：锁被持有时不取走，稍后重查，锁释放后记录仍在才取回；没有 Web Locks 时只取超过 FLIGHT_STALE_MS 的记录。
 * 取得锁后重读记录：有 requestId 的按 landing 查到的去向放回（服务端没有记录时放回发起提交的会话，查不到时按 LANDING_RETRY_MAX_MS 退避重查），
 * 没有 requestId 的（插件会话的提交、旧版记录）放回发起提交的会话。记录里写明 end 为 failed 的按确定失败放回，其余按结果无法确认放回。
 * 去向未定时不限次数，直到服务端给出已定的去向：服务端在请求结束后的有限时间内结算（architecture.md“会话切换”），记录过期或服务端重启后也返回已定（没有记录）；
 * 只有服务端一直连不上时才持续重查，每条记录最多每 LANDING_RETRY_MAX_MS 查一次，页面关闭即停止。单次查询的超时由 landing 自己负责（session.ts 为 10 秒）。
 * 各条记录同时处理，一条记录的查询不挡住其他记录；本页另一次扫描正在处理的记录跳过。
 * 返回还需多少毫秒后再检查（有尚在保护期内、锁被持有或去向未定的记录时），没有则为 null。
 */
export async function recoverFlights(storage: Storage, landing: Landing, locks: Locks | null = defaultLocks(), now = Date.now()): Promise<number | null> {
  let recheck: number | null = null;
  const later = (ms: number) => { recheck = Math.min(recheck ?? ms, ms); };
  const tasks: Promise<void>[] = [];
  for (const key of keys(storage, FLIGHT_ROOT)) {
    if (live.has(key) || recovering.has(key)) continue;
    const match = /^pi-pane\.inflight\.([^.]+)\./.exec(key);
    const sessionId = match ? decodeId(match[1]!) : "";
    const record = parse(storage, key);
    if (!match || !record || !Array.isArray(record.nodes)) { persist(storage, sessionId, key, null); continue; }
    const retry = retries.get(key);
    if (retry && retry.next > now) { later(retry.next - now); continue; }
    // 发送页写明结果后释放的记录不需要保护期。
    const wait = record.end ? 0 : (locks ? FLIGHT_GRACE_MS : FLIGHT_STALE_MS) - (now - (Number(record.at) || 0));
    if (wait > 0) { later(wait); continue; }
    // 持有该记录的锁时取回。提交的页面仍在等待、另一页面正在取回、或刷新时旧页面尚未释放锁时拿不到锁，稍后重查。
    const recover = async () => {
      // 等待锁期间记录可能已被结束或被其他页面取走。
      const value = parse(storage, key);
      if (live.has(key) || !value || !Array.isArray(value.nodes)) return;
      let owner = sessionId;
      if (typeof value.requestId === "string") {
        try { owner = (await landing(value.requestId)) ?? sessionId; }
        catch {
          const delay = Math.min(LANDING_RETRY_MAX_MS, (retry?.delay ?? FLIGHT_HELD_RECHECK_MS / 2) * 2);
          retries.set(key, { next: now + delay, delay }); later(delay);
          return;
        }
        if (read(storage, key) === null) return;
      }
      retries.delete(key);
      const failed = value.end === "failed";
      deliverRestored(storage, owner, [{ nodes: normalize(value.nodes), uncertain: !failed }], failed ? null : "结果无法确认的消息已放回输入框");
      persist(storage, sessionId, key, null);
    };
    recovering.add(key);
    const task = locks ? locks.request(key, { ifAvailable: true }, async (held) => {
      if (held) await recover();
      else if (read(storage, key) !== null) later(FLIGHT_HELD_RECHECK_MS);
    }) : recover();
    tasks.push(Promise.resolve(task).catch(() => {}).finally(() => { recovering.delete(key); }));
  }
  await Promise.all(tasks);
  return recheck;
}
