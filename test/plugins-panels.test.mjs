import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { piFixture } from "./fixtures/helpers.mjs";
import { startServer, request } from "./fixtures/client.mjs";
import { checkPanelContent, panelPage } from "../packages/server/dist/plugins/panels.js";
import { fromLatest, newCount, prependPage, readOlder, reread, TimelineController, TIMELINE_PAGE_LIMIT } from "../packages/web/src/lib/timeline.ts";

const item = (n, extra = {}) => ({ id: "e" + n, seq: n, badge: "发言", author: "甲", markdown: "第 " + n + " 条", time: "2026-01-01T00:00:00.000Z", ...extra });
const timeline = (items, more = false, extra = {}) => ({ type: "timeline", items, hasMoreBefore: more, ...(more ? { beforeCursor: "c" + (items[0]?.seq ?? 0) } : {}), ...extra });
const rejects = (value, pattern, page) => assert.throws(() => checkPanelContent(value, page), (error) => error.code === "invalidPluginResult" && error.status === 502 && pattern.test(error.message));
const seqs = (state) => state.items.map((i) => i.seq);
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(check, ms = 2000) {
  const end = Date.now() + ms;
  while (!check()) { assert.ok(Date.now() < end, "等待超时"); await tick(); }
}

test("timeline 内容校验：字段、id 唯一、beforeCursor、条数上限", () => {
  const ok = timeline([item(1, { refs: [{ id: "e0", label: "引用" }], note: "已被合并" }), item(2)], true);
  assert.deepEqual(checkPanelContent(ok), ok);
  assert.notEqual(checkPanelContent(ok), ok, "返回 JSON 往返后的副本");
  checkPanelContent(timeline([], false));
  checkPanelContent({ ...timeline([item(1)]), beforeCursor: "多余但合法" });
  // 扩展之前的插件：hasMoreBefore 为 true、没有 beforeCursor 的首页合法。
  const legacy = { type: "timeline", items: [item(1), item(2)], hasMoreBefore: true };
  assert.deepEqual(checkPanelContent(legacy), legacy);
  rejects({ type: "timeline", items: {}, hasMoreBefore: false }, /items 不是数组/);
  rejects({ type: "timeline", items: [] }, /hasMoreBefore/);
  rejects({ type: "timeline", items: [], hasMoreBefore: true, beforeCursor: "" }, /beforeCursor/);
  rejects({ type: "timeline", items: [], hasMoreBefore: true, beforeCursor: "x".repeat(1025) }, /beforeCursor/);
  checkPanelContent({ type: "timeline", items: [], hasMoreBefore: true, beforeCursor: "x".repeat(1024) });
  for (const bad of [{ id: "" }, { seq: "1" }, { seq: Number.NaN }, { seq: Infinity }, { badge: undefined }, { author: 1 }, { markdown: null }, { time: undefined }, { note: 1 }])
    rejects(timeline([item(1, bad)]), /条目字段无效/);
  // seq 按协议是 number：分数也合法。
  checkPanelContent(timeline([item(1, { seq: 1.5 })]));
  rejects(timeline([item(1, { refs: [{ id: "x" }] })]), /refs 无效/);
  rejects(timeline([item(1, { refs: "x" })]), /refs 无效/);
  // 稀疏数组的空位经 JSON 传给浏览器后是 null，按无效处理。
  rejects(timeline([item(1, { refs: new Array(1) })]), /refs 无效/);
  rejects(timeline([item(1, { refs: [{ id: "a", label: "甲" }, , { id: "b", label: "乙" }] })]), /refs 无效/);
  rejects(timeline([item(1), item(2, { id: "e1" })]), /id 重复/);
  // 带 page 时条数不能超过 limit。
  checkPanelContent(timeline([item(1), item(2)]), { before: "c", limit: 2 });
  rejects(timeline([item(1), item(2)]), /超过 limit/, { before: "c", limit: 1 });
  rejects({ type: "timeline", items: [item(1)], hasMoreBefore: false, extra: 1n }, /无法转成 JSON/);
});

test("steps 内容校验：状态取值、id 唯一、progress 范围、只认 JSON 里的字段", () => {
  const ok = { type: "steps", title: "会议", steps: [{ id: "a", title: "开场", status: "done", detail: "**好**", nodeId: "x:1", time: "t" }, { id: "b", title: "讨论", status: "active" }], progress: { current: 1, total: 3 } };
  assert.deepEqual(checkPanelContent(ok), ok);
  for (const status of ["pending", "active", "done", "failed", "skipped"]) checkPanelContent({ type: "steps", steps: [{ id: "a", title: "t", status }] });
  checkPanelContent({ type: "steps", steps: [], progress: { current: 0, total: 0 } });
  checkPanelContent({ type: "steps", steps: [], progress: { current: 0.5, total: 1 } });
  rejects({ type: "steps", steps: [{ id: "a", title: "t", status: "paused" }] }, /步骤字段无效/);
  rejects({ type: "steps", steps: [{ id: "a", title: "t", status: "done", nodeId: "" }] }, /步骤字段无效/);
  rejects({ type: "steps", steps: [{ id: "a", title: "t", status: "done", detail: 1 }] }, /步骤字段无效/);
  rejects({ type: "steps", steps: [{ id: "a", title: "t", status: "done" }, { id: "a", title: "u", status: "done" }] }, /id 重复/);
  rejects({ type: "steps", title: 1, steps: [] }, /title/);
  rejects({ type: "steps" }, /steps 不是数组/);
  for (const progress of [{ current: 2, total: 1 }, { current: -1, total: 1 }, { current: 0, total: Infinity }, { current: 0 }, 3])
    rejects({ type: "steps", steps: [], progress }, /progress/);
  // 类实例：status 在原型的 getter 上，JSON 里没有，浏览器收不到，按无效处理。
  class Step { constructor() { this.id = "a"; this.title = "开场"; } get status() { return "done"; } }
  rejects({ type: "steps", steps: [new Step()] }, /步骤字段无效/);
});

test("其他面板类型只检查 type；带分页参数时必须返回 timeline", () => {
  for (const value of [{ type: "markdown", markdown: "x" }, { type: "list", items: [] }, { type: "hologram", frames: [] }]) assert.deepEqual(checkPanelContent(value), value);
  for (const value of [null, undefined, [], "x", {}, { type: "" }, { type: 1 }]) rejects(value, /缺少 type|无法转成 JSON/);
  rejects({ type: "list", items: [] }, /加载更多时必须返回 timeline/, { before: "c", limit: 5 });
  checkPanelContent(timeline([]), { before: "c", limit: 5 });
});

test("分页参数：before 与 limit 的取值", () => {
  assert.equal(panelPage(null, null), undefined);
  assert.deepEqual(panelPage("c", null), { before: "c", limit: 50 });
  assert.deepEqual(panelPage("c", "1"), { before: "c", limit: 1 });
  assert.deepEqual(panelPage("c", "200"), { before: "c", limit: 200 });
  for (const [before, limit] of [[null, "5"], ["", "5"], ["x".repeat(1025), "5"], ["c", "0"], ["c", "201"], ["c", "1.5"], ["c", "-1"], ["c", ""], ["c", "1e2"]])
    assert.throws(() => panelPage(before, limit), (error) => error.code === "invalidPanelPage" && error.status === 400, `${before?.length} ${limit}`);
});

/**
 * 内存里的讨论板插件：条目旧在前；latest() 是不带 page 的最新 size 条，fetch(page) 按游标取更早的条目。
 * 游标是“该 id 之前”，条目被删除后游标失效。calls 记下每次带 page 的请求；hold 为 true 时请求挂起，release() 放行。
 */
function board(n, size = 2) {
  const b = {
    items: Array.from({ length: n }, (_, i) => item(i + 1)), size, calls: [], fail: false, hold: false, waiting: [],
    slice(pool, count) { const items = pool.slice(Math.max(0, pool.length - count)); const more = pool.length > items.length; return { type: "timeline", items: structuredClone(items), hasMoreBefore: more, ...(more ? { beforeCursor: "<" + items[0].id } : {}) }; },
    latest() { return b.slice(b.items, b.size); },
    async fetch(page) {
      b.calls.push(page);
      if (b.hold) await new Promise((resolve) => b.waiting.push(resolve));
      if (b.fail) throw new Error("讨论板服务不可用");
      const at = b.items.findIndex((x) => "<" + x.id === page.before);
      if (at < 0) throw new Error("游标无效");
      return b.slice(b.items.slice(0, at), page.limit);
    },
    release() { const list = b.waiting; b.waiting = []; for (const resolve of list) resolve(); },
  };
  return b;
}

test("timeline 首页：不带游标的 hasMoreBefore 只提示，不能加载；hasMoreBefore 为 false 时忽略游标", async () => {
  const legacy = fromLatest({ type: "timeline", items: [item(4), item(5)], hasMoreBefore: true });
  assert.equal(legacy.before, null); assert.equal(legacy.unpaged, true);
  const calls = [];
  const controller = new TimelineController({ type: "timeline", items: [item(4), item(5)], hasMoreBefore: true }, async (page) => { calls.push(page); return timeline([]); }, () => {});
  controller.loadOlder(); await tick();
  assert.equal(calls.length, 0, "没有游标时不发分页请求");
  const extra = fromLatest({ type: "timeline", items: [item(1)], hasMoreBefore: false, beforeCursor: "多余" });
  assert.equal(extra.before, null); assert.equal(extra.unpaged, false);
});

test("timeline 加载更多：按游标取更早的一页，同 id 保留较新的一份，没有新条目时停止", async () => {
  const b = board(7);
  let state = fromLatest(b.latest());
  assert.deepEqual(seqs(state), [6, 7]); assert.equal(state.before, "<e6"); assert.equal(state.extended, false);
  ({ state } = await readOlder(state, b.fetch, 3));
  assert.deepEqual(b.calls.at(-1), { before: "<e6", limit: 3 });
  assert.deepEqual(seqs(state), [3, 4, 5, 6, 7]); assert.equal(state.before, "<e3"); assert.equal(state.extended, true);
  // 与已加载的条目重叠时只放入新条目，保留已有的那份。
  const mixed = prependPage(state, timeline([item(2), item(3, { note: "旧副本" })], true));
  assert.deepEqual(seqs(mixed), [2, 3, 4, 5, 6, 7]); assert.equal(mixed.items[1].note, undefined); assert.equal(mixed.before, "c2");
  // 违反协议、忽略 page 的插件返回最新一段：没有新条目，停止加载。
  const ignored = prependPage(state, b.latest());
  assert.deepEqual(seqs(ignored), [3, 4, 5, 6, 7]); assert.equal(ignored.before, null);
  assert.equal(prependPage(state, timeline([], true)).before, null);
  // 失败：状态不变，返回错误。
  b.fail = true;
  const failed = await readOlder(state, b.fetch);
  assert.equal(failed.state, state); assert.equal(failed.error, "讨论板服务不可用");
});

test("timeline 刷新：同一分页边界变化后用新的游标", async () => {
  // 最新一段原来就是全部条目；之后补录了更早的条目，同一个首条带上了游标。
  const first = fromLatest(timeline([item(4), item(5)], false));
  assert.equal(first.before, null);
  const { state } = await reread(first, { type: "timeline", items: [item(4), item(5)], hasMoreBefore: true, beforeCursor: "Y" }, async () => assert.fail("没有向上加载过时不重读"));
  assert.deepEqual(seqs(state), [4, 5]); assert.equal(state.before, "Y");
  // 向上加载过：重读时用最新一段的新游标，旧游标不再使用。
  const b = board(5);
  let loaded = (await readOlder(fromLatest(b.latest()), b.fetch)).state;
  assert.deepEqual(seqs(loaded), [1, 2, 3, 4, 5]); assert.equal(loaded.before, null);
  b.items.unshift(item(0)); b.calls.length = 0;
  loaded = (await reread(loaded, b.latest(), b.fetch)).state;
  assert.deepEqual(b.calls, [{ before: "<e4", limit: 3 }]);
  assert.deepEqual(seqs(loaded), [1, 2, 3, 4, 5]); assert.equal(loaded.before, "<e1", "补录后可以继续加载");
});

test("timeline 刷新：重读已加载的范围，历史条目的修改、删除和重排都以插件当前的内容为准", async () => {
  const b = board(9);
  let state = (await readOlder(fromLatest(b.latest()), b.fetch, 5)).state;
  assert.deepEqual(seqs(state), [3, 4, 5, 6, 7, 8, 9]);
  // 修改和删除已加载的历史条目（删的正是最早的 e3），最新一段不变。
  b.items[3].note = "已被合并"; b.items.splice(2, 1); b.calls.length = 0;
  state = (await reread(state, b.latest(), b.fetch)).state;
  assert.deepEqual(seqs(state), [1, 2, 4, 5, 6, 7, 8, 9]);
  assert.equal(state.items[2].note, "已被合并");
  assert.deepEqual(b.calls.map((c) => c.limit), [5, 50], "读到原来的条数后没见到原来最早的 e3，最多再读一页");
  // 同一 id 换了位置：只保留一份。
  const swapped = await reread({ items: [item(3), item(4), item(5)], before: "c3", unpaged: false, extended: true },
    timeline([item(4), item(3), item(5)], true), async () => assert.fail("已经读到原来最早的条目"));
  assert.deepEqual(seqs(swapped.state), [4, 3, 5]);
  const moved = await reread({ items: [item(2), item(3), item(4), item(5)], before: "c2", unpaged: false, extended: true },
    timeline([item(3), item(5)], true), async () => timeline([item(2), item(5), item(4)], false));
  assert.deepEqual(seqs(moved.state), [2, 4, 3, 5]);
  // 新来的条目多于一页：仍读回原来最早的条目，不丢已加载的历史。
  const big = board(20, 5);
  state = (await readOlder(fromLatest(big.latest()), big.fetch, 10)).state;
  assert.deepEqual(seqs(state), [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  for (let n = 21; n <= 28; n++) big.items.push(item(n));
  big.calls.length = 0;
  state = (await reread(state, big.latest(), big.fetch)).state;
  assert.deepEqual(seqs(state), Array.from({ length: 28 }, (_, i) => i + 1));
  assert.deepEqual(big.calls.map((c) => c.limit), [15, 45]);
});

test("timeline 刷新：重读有条数上限，中途失败时保留已读到的部分并可继续", async () => {
  // 插件一直说还有更早的条目，且每页都是新的：最多读到原来的条数加一页。
  let counter = 0;
  const endless = async (page) => { const items = Array.from({ length: page.limit }, () => item(--counter + 1000)); return timeline(items, true); };
  const prev = { items: [item(1), item(2), item(3)], before: "c1", unpaged: false, extended: true };
  const capped = await reread(prev, timeline([item(9)], true), endless);
  assert.equal(capped.state.items.length, prev.items.length + TIMELINE_PAGE_LIMIT);
  // 中途失败：显示已读到的部分和错误，游标停在失败的那一页。
  const b = board(9);
  let state = (await readOlder(fromLatest(b.latest()), b.fetch, 5)).state;
  b.items.push(item(10)); b.fail = true;
  const partial = await reread(state, b.latest(), b.fetch);
  assert.deepEqual(seqs(partial.state), [9, 10]); assert.equal(partial.error, "讨论板服务不可用"); assert.equal(partial.state.before, "<e9");
  b.fail = false;
  state = (await readOlder(partial.state, b.fetch)).state;
  assert.deepEqual(seqs(state), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(newCount(prev, timeline([item(3), item(4)])), 1);
});

test("timeline 串行执行：加载中只发一个请求，期间的最新一段合并成一次、等当前任务结束后再刷新", async () => {
  const b = board(60, 3);
  const views = [];
  const controller = new TimelineController(b.latest(), b.fetch, (view, added) => views.push({ view, added }));
  b.hold = true;
  controller.loadOlder(); controller.loadOlder();
  await tick();
  assert.equal(b.calls.length, 1, "加载中再点不发第二个请求");
  assert.equal(controller.view.busy, true);
  // 加载中来了两次最新一段：先不应用。
  for (let n = 61; n <= 62; n++) { b.items.push(item(n)); controller.setLatest(b.latest()); }
  await tick();
  assert.deepEqual(seqs(controller.view.state), [58, 59, 60]);
  // 加载结果先应用，然后只按最后一次最新一段刷新一次，重读到原来最早的条目。
  b.hold = false; b.release();
  await until(() => !controller.view.busy && controller.view.state.items.at(-1).seq === 62);
  const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const states = views.filter((v) => !v.view.busy).map((v) => seqs(v.view.state));
  assert.deepEqual(states, [range(8, 60), range(8, 62)], "先应用加载结果，两次最新一段合并成一次刷新");
  assert.equal(views.at(-1).added, 2);
  assert.deepEqual(b.calls, [{ before: "<e58", limit: 50 }, { before: "<e60", limit: 52 }]);
  // 加载失败只影响这一次的提示；之后成功的刷新清除错误。
  b.fail = true; controller.loadOlder(); await until(() => controller.view.error);
  assert.equal(controller.view.error, "讨论板服务不可用"); assert.equal(controller.view.busy, false);
  b.fail = false; b.items.push(item(63)); controller.setLatest(b.latest());
  await until(() => controller.view.state.items.at(-1).seq === 63);
  assert.equal(controller.view.error, null);
  controller.dispose();
});

test("面板 HTTP：分页参数原样交给插件，参数和插件结果无效时拒绝", { timeout: 60000 }, async () => {
  const plugin = fileURLToPath(new URL("./fixtures/pane-plugin/", import.meta.url));
  const f = await piFixture(); const server = await startServer(f, { plugins: [plugin], pluginTimeoutMs: 1000 });
  try {
    const api = "/api/plugins/sample/panels/";
    const latest = await request(server, api + "sample.log");
    assert.equal(latest.code, 200);
    assert.deepEqual(latest.value.items.map((i) => i.id), ["log-5", "log-6", "log-7"]);
    assert.equal(latest.value.beforeCursor, "before:5");
    const older = await request(server, api + "sample.log?before=" + encodeURIComponent(latest.value.beforeCursor) + "&limit=2");
    assert.deepEqual(older.value.items.map((i) => i.id), ["log-3", "log-4"]); assert.equal(older.value.beforeCursor, "before:3");
    const rest = await request(server, api + "sample.log?before=before%3A3");
    assert.deepEqual(rest.value.items.map((i) => i.id), ["log-1", "log-2"]); assert.equal(rest.value.hasMoreBefore, false);
    for (const query of ["?limit=5", "?before=", "?before=x&limit=0", "?before=x&limit=201", "?before=" + "x".repeat(1025)]) {
      const rejected = await request(server, api + "sample.log" + query);
      assert.equal(rejected.code, 400, query); assert.equal(rejected.value.error, "invalidPanelPage");
    }
    // 带分页参数请求非 timeline 面板：插件返回的类型不符，按插件结果无效拒绝。
    const wrong = await request(server, api + "sample.panel?before=x");
    assert.equal(wrong.code, 502); assert.equal(wrong.value.error, "invalidPluginResult");
    // 插件对无效游标抛错。
    const failed = await request(server, api + "sample.log?before=nope");
    assert.equal(failed.code, 502); assert.equal(failed.value.error, "pluginFailed");
    assert.equal((await request(server, api + "sample.panel")).value.type, "keyValue");
  } finally { await server.close(); await f.cleanup(); }
});
