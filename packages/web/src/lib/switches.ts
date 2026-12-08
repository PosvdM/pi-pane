// 本标签页发出、可能使会话切换的控制请求（冷启动的首次发送、/new、/fork、/clone），见 architecture.md“会话切换”。
// 服务端在原会话快照的 replacedBy 中带回引起切换的 requestId，本页只跟随在这里登记过的切换，其他标签页或扩展引起的切换只显示横幅。
// 登记保存在 sessionStorage（每个标签页一份，刷新后不变），所以刷新后仍能认出本页发出的请求；sessionStorage 不可用时只保存在内存中。
// 纯逻辑，存储由调用方传入，可在 Node.js 中测试。

/** from：发出请求时的会话；cold：冷启动的发送，切换后把原会话中本页的草稿和记录并入新会话；to：切换到的会话；carried：已并入。 */
export interface SwitchRecord { from: string; cold: boolean; to?: string; carried?: boolean }

export const SWITCHES_KEY = "pi-pane.switches";
/** 最多保留的登记条数，超出时删除最早的。 */
export const SWITCH_LIMIT = 20;

let memory: Record<string, SwitchRecord> = {};

function load(storage: Storage | null): Record<string, SwitchRecord> {
  if (!storage) return memory;
  try {
    const value = JSON.parse(storage.getItem(SWITCHES_KEY) ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return memory; }
}
function save(storage: Storage | null, records: Record<string, SwitchRecord>): void {
  const ids = Object.keys(records);
  for (const id of ids.slice(0, Math.max(0, ids.length - SWITCH_LIMIT))) delete records[id];
  memory = records;
  try { storage?.setItem(SWITCHES_KEY, JSON.stringify(records)); } catch { /* 只保存在内存中。 */ }
}

/** 发出请求之前登记。 */
export function rememberSwitch(storage: Storage | null, requestId: string, from: string, cold: boolean): void {
  const records = load(storage); delete records[requestId];
  records[requestId] = { from, cold };
  save(storage, records);
}
export function findSwitch(storage: Storage | null, requestId: string): SwitchRecord | undefined {
  const record = load(storage)[requestId];
  return record && typeof record.from === "string" ? record : undefined;
}
/** 记下切换到的会话。 */
export function settleSwitch(storage: Storage | null, requestId: string, to: string): void {
  const records = load(storage); const record = records[requestId]; if (!record) return;
  record.to = to; save(storage, records);
}
export function markCarried(storage: Storage | null, requestId: string): void {
  const records = load(storage); const record = records[requestId]; if (!record) return;
  record.carried = true; save(storage, records);
}
/** 已切换到 to、尚未并入的冷启动发送。 */
export function pendingCarries(storage: Storage | null, to: string): { requestId: string; from: string }[] {
  return Object.entries(load(storage)).filter(([, record]) => record.cold && record.to === to && !record.carried).map(([requestId, record]) => ({ requestId, from: record.from }));
}
/** 本页是否有从 from 发出、还不知道切换到哪里的请求。 */
export function awaitingSwitch(storage: Storage | null, from: string): boolean {
  return Object.values(load(storage)).some((record) => record.from === from && record.to === undefined);
}
