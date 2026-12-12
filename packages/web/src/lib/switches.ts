// 本标签页发出、可能使会话切换、还没得到结果的控制请求（冷启动的发送、/new、/fork、/clone），见 architecture.md“会话切换”。
// 登记保存在 sessionStorage（每个标签页一份，刷新后不变），只用于页面在得到结果之前刷新的情况：刷新后打开的会话是某条登记的发起会话时，
// 页面按服务端记录的去向跟随（session.ts 的 follow）。请求得到结果后删除登记。sessionStorage 不可用时只保存在内存中。
// 纯逻辑，存储由调用方传入，可在 Node.js 中测试。

export const SWITCHES_KEY = "pi-pane.switches";
/** 最多保留的登记条数，超出时删除最早的。 */
export const SWITCH_LIMIT = 20;

let memory: Record<string, string> = {};

function load(storage: Storage | null): Record<string, string> {
  if (!storage) return memory;
  try {
    const value = JSON.parse(storage.getItem(SWITCHES_KEY) ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return memory; }
}
function save(storage: Storage | null, records: Record<string, string>): void {
  const ids = Object.keys(records);
  for (const id of ids.slice(0, Math.max(0, ids.length - SWITCH_LIMIT))) delete records[id];
  memory = records;
  try { storage?.setItem(SWITCHES_KEY, JSON.stringify(records)); } catch { /* 只保存在内存中。 */ }
}

/** 发出请求之前登记：requestId 和发起请求的会话。 */
export function rememberSwitch(storage: Storage | null, requestId: string, from: string): void {
  const records = load(storage); delete records[requestId];
  records[requestId] = from;
  save(storage, records);
}
/** 请求得到结果后删除登记。 */
export function forgetSwitch(storage: Storage | null, requestId: string): void {
  const records = load(storage); if (!(requestId in records)) return;
  delete records[requestId]; save(storage, records);
}
/** 从会话 from 发出、还没得到结果的请求。 */
export function switchesFrom(storage: Storage | null, from: string): string[] {
  return Object.entries(load(storage)).filter(([, origin]) => origin === from).map(([requestId]) => requestId);
}
