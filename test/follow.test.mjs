// 按服务端记录的请求去向跟随（packages/web/src/lib/switches.ts 的 Follower，architecture.md“会话切换”）。
import test from "node:test";
import assert from "node:assert/strict";
import { Follower, FOLLOW_RETRY_MAX_MS, FOLLOW_RETRY_MS, SWITCH_LIMIT, SWITCH_RETENTION_MS, SWITCHES_KEY } from "../packages/web/src/lib/switches.ts";

class MemoryStorage {
  items = new Map();
  get length() { return this.items.size; }
  key(i) { return [...this.items.keys()][i] ?? null; }
  getItem(key) { return this.items.has(key) ? this.items.get(key) : null; }
  setItem(key, value) { this.items.set(key, String(value)); }
  removeItem(key) { this.items.delete(key); }
}

/**
 * 模拟页面：nav 是导航代次，open 同步加一并记下打开的会话；去向查询由测试逐个放行（answer），超时用拒绝模拟；计时器手动触发。
 */
function page({ storage = new MemoryStorage(), tab = "T1", now = 1_000 } = {}) {
  const env = {
    storage, nav: 0, at: null, opened: [], queries: [], timers: [], now,
  };
  env.follower = new Follower({
    storage, tab: () => tab, nav: () => env.nav, now: () => env.now,
    open: (id) => { env.nav++; env.at = id; env.opened.push(id); env.follower.opening(id); return Promise.resolve(); },
    landing: (requestId) => new Promise((resolve, reject) => { env.queries.push({ requestId, resolve, reject }); }),
    setTimer: (callback, ms) => { const timer = { callback, ms }; env.timers.push(timer); return timer; },
    clearTimer: (timer) => { env.timers = env.timers.filter((t) => t !== timer); },
  });
  /** 用户手动打开会话 id。 */
  env.navigate = (id) => { env.nav++; env.at = id; return env.follower.opening(id); };
  /** 放行第 i 个查询并等待处理完。 */
  env.answer = async (i, landing) => { const q = env.queries[i]; if (landing instanceof Error) q.reject(landing); else q.resolve(landing); await flush(); };
  env.fire = async () => { const timers = env.timers; env.timers = []; for (const t of timers) t.callback(); await flush(); };
  env.stored = () => JSON.parse(storage.getItem(SWITCHES_KEY) ?? "{}");
  return env;
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("第三轮 P1（/name）：每个控制请求都登记，不按类型挑选；去向与发起会话不同就跟随，相同时不动", async () => {
  const p = page(); p.navigate("A");
  p.follower.track("R-name", "A", p.nav);
  const followed = p.follower.follow("R-name");
  await p.answer(0, { sessionId: "B", settled: true }); await followed;
  assert.deepEqual(p.opened, ["B"], "服务端为设置名称冷启动到 B，页面跟随");
  assert.ok(p.follower.followed("R-name"));
  p.follower.track("R-model", "B", p.nav);
  const same = p.follower.follow("R-model");
  await p.answer(1, { sessionId: "B", settled: true }); await same;
  assert.deepEqual(p.opened, ["B"], "去向就是发起会话时不打开");
  assert.deepEqual(p.timers, [], "去向已定，不再重查");
  assert.deepEqual(p.stored(), {}, "去向已定的登记从 sessionStorage 删除");
});

test("第三轮 P1（复制标签页）：sessionStorage 中的登记带 tabId，复制出来的标签页（新 tabId）丢弃复制来的登记，不跟随", async () => {
  const storage = new MemoryStorage();
  const origin = page({ storage, tab: "T1" }); origin.navigate("A");
  origin.follower.track("R1", "A", origin.nav);
  assert.equal(origin.stored().R1.tab, "T1");
  // 复制标签页：sessionStorage 原样复制，新页取得新的 tabId 后打开同一个会话。
  const copy = new MemoryStorage(); copy.setItem(SWITCHES_KEY, storage.getItem(SWITCHES_KEY));
  const duplicate = page({ storage: copy, tab: "T2" });
  assert.deepEqual(duplicate.navigate("A"), [], "复制来的登记不恢复");
  assert.deepEqual(JSON.parse(copy.getItem(SWITCHES_KEY) ?? "{}"), {}, "并从复制页的 sessionStorage 删除");
  // 原页刷新后（同一 tabId）仍恢复。
  const reloaded = page({ storage, tab: "T1" });
  assert.deepEqual(reloaded.navigate("A"), ["R1"]);
});

test("第三轮 P2（切走刷新）：用户从发起会话导航离开或刷新后不在发起会话上，登记删除，之后回到原会话不再复活", async () => {
  const storage = new MemoryStorage();
  const p = page({ storage }); p.navigate("A");
  p.follower.track("R-new", "A", p.nav);
  // 切到 D 后刷新：新页打开 D。
  const fresh = page({ storage });
  assert.deepEqual(fresh.navigate("D"), []);
  assert.deepEqual(fresh.stored(), {}, "不在发起会话上：删除");
  assert.deepEqual(fresh.navigate("A"), [], "回到 A 也不复活");
  // 不刷新时，手动导航同样删除。
  const q = page({ storage }); q.navigate("A"); q.follower.track("R2", "A", q.nav);
  q.navigate("D");
  assert.deepEqual(q.stored(), {});
  assert.deepEqual(page({ storage }).navigate("A"), []);
});

test("第三轮：登记超过保留期时删除；只保留最近 SWITCH_LIMIT 条；旧版没有 tabId 的登记丢弃", () => {
  const storage = new MemoryStorage();
  storage.setItem(SWITCHES_KEY, JSON.stringify({ old: "A" }));
  const p = page({ storage }); p.navigate("A");
  assert.deepEqual(p.navigate("A"), []);
  p.follower.track("R1", "A", p.nav);
  p.now += SWITCH_RETENTION_MS + 1;
  assert.deepEqual(page({ storage, now: p.now }).navigate("A"), [], "超过保留期");
  for (let i = 0; i < SWITCH_LIMIT + 5; i++) p.follower.track("N" + i, "A", p.nav);
  assert.equal(Object.keys(p.stored()).length, SWITCH_LIMIT);
  assert.ok(!("N0" in p.stored()) && ("N" + (SWITCH_LIMIT + 4)) in p.stored(), "删除最早的");
});

test("第三轮 P2（/new 停在 B）：去向未定时退避重查直到已定，不依赖替换事件；间隔加倍、不超过上限；超时按未定处理", async () => {
  const p = page(); p.navigate("A");
  p.follower.track("R", "A", p.nav);
  const first = p.follower.follow("R");
  await p.answer(0, { sessionId: "B", settled: false }); await first;
  assert.deepEqual(p.opened, ["B"], "跟随到尚未定的 B");
  assert.equal(p.stored().R.at, "B", "sessionStorage 中的登记改到 B，打开 B 时不被删除");
  const delays = [];
  for (let i = 1; i <= 7; i++) {
    delays.push(p.timers[0].ms); await p.fire();
    await p.answer(i, i === 3 ? new Error("超时") : { sessionId: "B", settled: false });
  }
  assert.deepEqual(delays, [FOLLOW_RETRY_MS, 2_000, 4_000, 8_000, 16_000, FOLLOW_RETRY_MAX_MS, FOLLOW_RETRY_MAX_MS]);
  await p.fire();
  await p.answer(8, { sessionId: "C", settled: true });
  assert.deepEqual(p.opened, ["B", "C"], "B→C 的替换事件没收到，重查到 C");
  assert.deepEqual(p.timers, [], "已定后不再重查");
  assert.deepEqual(p.stored(), {});
});

test("第三轮 P2（/new 跳回 B）：同一请求的查询按编号取最新结果，晚返回的旧结果被丢弃；每次查询各自核对发出时的导航代次", async () => {
  const p = page(); p.navigate("A");
  p.follower.track("R", "A", p.nav);
  // 控制响应和替换事件各查一次。
  const byResponse = p.follower.follow("R"); p.follower.replaced();
  assert.equal(p.queries.length, 2);
  await p.answer(1, { sessionId: "C", settled: true });
  assert.deepEqual(p.opened, ["C"]);
  await p.answer(0, { sessionId: "B", settled: false }); await byResponse;
  assert.deepEqual(p.opened, ["C"], "旧查询返回未定的 B，不从 C 跳回 B");
  assert.deepEqual(p.timers, []);
});

test("第三轮：用户手动导航后，在途查询的结果和重查都不再带走页面", async () => {
  const p = page(); p.navigate("A");
  p.follower.track("R", "A", p.nav);
  const followed = p.follower.follow("R");
  p.navigate("D");
  await p.answer(0, { sessionId: "B", settled: false }); await followed;
  assert.deepEqual(p.opened, [], "查询发出后用户切到 D：结果丢弃");
  assert.deepEqual(p.timers, [], "不再重查");
  assert.equal(p.follower.stillHere("R", 1), false);
  // 跟随后的视图仍算这次请求的视图。
  const q = page(); q.navigate("A"); const origin = q.nav;
  q.follower.track("S", "A", origin);
  const f = q.follower.follow("S"); await q.answer(0, { sessionId: "B", settled: true }); await f;
  assert.equal(q.follower.stillHere("S", origin), true);
  q.navigate("B");
  assert.equal(q.follower.stillHere("S", origin), false, "手动重新打开后不再算");
});

test("第三轮：刷新后恢复登记，按记录的会话继续跟随", async () => {
  const storage = new MemoryStorage();
  const p = page({ storage }); p.navigate("A"); p.follower.track("R", "A", p.nav);
  const reloaded = page({ storage });
  const resume = reloaded.navigate("A");
  assert.deepEqual(resume, ["R"]);
  const followed = reloaded.follower.resume("R");
  await reloaded.answer(0, { sessionId: "B", settled: true }); await followed;
  assert.deepEqual(reloaded.opened, ["B"]);
});
