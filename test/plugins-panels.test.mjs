import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { piFixture } from "./fixtures/helpers.mjs";
import { startServer, request } from "./fixtures/client.mjs";
import { checkPanelContent, panelPage } from "../packages/server/dist/plugins/panels.js";
import { fromLatest, newItems, prependPage, readOlder, reread, TIMELINE_PAGE_LIMIT } from "../packages/web/src/lib/timeline.ts";
import { PanelLoader, rowOffers } from "../packages/web/src/lib/panel-loader.ts";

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
  // 第二轮 P1：游标要经查询参数原样传回，未配对的代理项会被换成 U+FFFD，按无效处理；完整的补充字符合法。
  for (const cursor of ["a\uD800", "\uDC00b", "\u{1F600}".slice(0, 1)]) rejects({ type: "timeline", items: [], hasMoreBefore: true, beforeCursor: cursor }, /beforeCursor/);
  checkPanelContent({ type: "timeline", items: [], hasMoreBefore: true, beforeCursor: "游标\u{1F600}" });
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
 * 内存里的讨论板插件：条目旧在前；fetch() 不带 page 时返回最新 size 条，带 page 时按游标取更早的条目（即 PanelLoader 的 FetchContent）。
 * 游标是“该 id 之前”，条目被删除后游标失效。calls 记下每次请求（不带 page 的记 null）；
 * hold 为 true 时请求挂起（为 "pages" 时只挂起带 page 的请求），release() 放行；failPages 为 true 时带 page 的请求失败，failLatest 为 true 时不带 page 的请求失败。
 */
function board(n, size = 2) {
  const b = {
    items: Array.from({ length: n }, (_, i) => item(i + 1)), size, calls: [], failPages: false, failLatest: false, hold: false, waiting: [],
    slice(pool, count) { const items = pool.slice(Math.max(0, pool.length - count)); const more = pool.length > items.length; return { type: "timeline", items: structuredClone(items), hasMoreBefore: more, ...(more ? { beforeCursor: "<" + items[0].id } : {}) }; },
    latest() { return b.slice(b.items, b.size); },
    async fetch(page) {
      b.calls.push(page ?? null);
      if (b.hold === true || (b.hold === "pages" && page)) await new Promise((resolve) => b.waiting.push(resolve));
      if (!page) { if (b.failLatest) throw new Error("讨论板服务不可用"); return b.latest(); }
      if (b.failPages) throw new Error("讨论板服务不可用");
      const at = b.items.findIndex((x) => "<" + x.id === page.before);
      if (at < 0) throw new Error("游标无效");
      return b.slice(b.items.slice(0, at), page.limit);
    },
    release() { const list = b.waiting; b.waiting = []; for (const resolve of list) resolve(); },
  };
  return b;
}
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
let laneId = 0;
/** 新建控制器并完成首次刷新；每个控制器默认用自己的 lane。 */
async function loaded(b, lane = "lane-" + ++laneId) {
  const loader = new PanelLoader(lane, b.fetch);
  const changes = [];
  loader.subscribe((view, added) => changes.push({ view, added }));
  loader.refresh();
  await until(() => !loader.view.running);
  return { loader, changes };
}
/** 加载更多直到显示 count 条。 */
async function expand(loader, count) {
  while (loader.view.timeline.items.length < count) { loader.loadOlder(); await until(() => !loader.view.running); }
}
const shown = (loader) => seqs(loader.view.timeline);

test("timeline 首页：不带游标的 hasMoreBefore 只提示，不能加载；hasMoreBefore 为 false 时忽略游标", async () => {
  const legacy = fromLatest({ type: "timeline", items: [item(4), item(5)], hasMoreBefore: true });
  assert.equal(legacy.before, null); assert.equal(legacy.unpaged, true);
  const calls = [];
  const loader = new PanelLoader("legacy", async (page) => { calls.push(page ?? null); return { type: "timeline", items: [item(4), item(5)], hasMoreBefore: true }; });
  loader.refresh(); await until(() => !loader.view.running);
  loader.loadOlder(); await tick();
  assert.deepEqual(calls, [null], "没有游标时不发分页请求");
  const extra = fromLatest({ type: "timeline", items: [item(1)], hasMoreBefore: false, beforeCursor: "多余" });
  assert.equal(extra.before, null); assert.equal(extra.unpaged, false);
});

test("timeline 加载更多：按游标取更早的一页，同 id 保留较新的一份，没有新条目时停止", async () => {
  const b = board(7);
  let state = fromLatest(b.latest());
  assert.deepEqual(seqs(state), [6, 7]); assert.equal(state.before, "<e6"); assert.equal(state.extended, false);
  state = await readOlder(state, (page) => b.fetch(page), 3);
  assert.deepEqual(b.calls.at(-1), { before: "<e6", limit: 3 });
  assert.deepEqual(seqs(state), [3, 4, 5, 6, 7]); assert.equal(state.before, "<e3"); assert.equal(state.extended, true);
  // 与已加载的条目重叠时只放入新条目，保留已有的那份。
  const mixed = prependPage(state, timeline([item(2), item(3, { note: "旧副本" })], true));
  assert.deepEqual(seqs(mixed), [2, 3, 4, 5, 6, 7]); assert.equal(mixed.items[1].note, undefined); assert.equal(mixed.before, "c2");
  // 违反协议、忽略 page 的插件返回最新一段：没有新条目，停止加载。
  const ignored = prependPage(state, b.latest());
  assert.deepEqual(seqs(ignored), [3, 4, 5, 6, 7]); assert.equal(ignored.before, null);
  assert.equal(prependPage(state, timeline([], true)).before, null);
  // 失败时抛错；控制器保留已显示的条目，提示错误，之后可以重试。
  const { loader } = await loaded(board(7));
  loader.loadOlder(); await until(() => !loader.view.running);
  assert.deepEqual(shown(loader), [1, 2, 3, 4, 5, 6, 7]);
  const f = board(7); const failing = (await loaded(f)).loader;
  f.failPages = true; failing.loadOlder(); await until(() => !failing.view.running);
  assert.deepEqual(failing.view.error, { kind: "older", message: "讨论板服务不可用" }); assert.deepEqual(shown(failing), [6, 7]);
  f.failPages = false; failing.loadOlder(); await until(() => !failing.view.running);
  assert.equal(failing.view.error, null); assert.deepEqual(shown(failing), [1, 2, 3, 4, 5, 6, 7]);
});

test("timeline 刷新：同一分页边界变化后用新的游标", async () => {
  // 最新一段原来就是全部条目；之后补录了更早的条目，同一个首条带上了游标。
  const first = fromLatest(timeline([item(4), item(5)], false));
  assert.equal(first.before, null);
  const { state } = await reread(first, { type: "timeline", items: [item(4), item(5)], hasMoreBefore: true, beforeCursor: "Y" }, async () => assert.fail("没有向上加载过时不重读"));
  assert.deepEqual(seqs(state), [4, 5]); assert.equal(state.before, "Y");
  // 向上加载过：重读时用最新一段的新游标，旧游标不再使用。
  const b = board(5);
  let loadedState = await readOlder(fromLatest(b.latest()), (page) => b.fetch(page));
  assert.deepEqual(seqs(loadedState), [1, 2, 3, 4, 5]); assert.equal(loadedState.before, null);
  b.items.unshift(item(0)); b.calls.length = 0;
  loadedState = (await reread(loadedState, b.latest(), (page) => b.fetch(page))).state;
  assert.deepEqual(b.calls, [{ before: "<e4", limit: 3 }]);
  assert.deepEqual(seqs(loadedState), [1, 2, 3, 4, 5]); assert.equal(loadedState.before, "<e1", "补录后可以继续加载");
});

test("timeline 刷新：只按条数重读，历史条目的修改、删除、重排和时间更正都不改变显示的范围", async () => {
  const b = board(9);
  const fetchPage = (page) => b.fetch(page);
  let state = await readOlder(fromLatest(b.latest()), fetchPage, 5);
  assert.deepEqual(seqs(state), [3, 4, 5, 6, 7, 8, 9]);
  // 修改和删除已加载的历史条目（删的正是最早的 e3），最新一段不变：读回原来的条数，多出一条更早的 e2，它不算新条目。
  b.items[3].note = "已被合并"; b.items.splice(2, 1); b.calls.length = 0;
  let result = await reread(state, b.latest(), fetchPage);
  assert.deepEqual(seqs(result.state), [2, 4, 5, 6, 7, 8, 9]);
  assert.equal(result.state.items[1].note, "已被合并");
  assert.deepEqual(b.calls.map((c) => c.limit), [5]);
  assert.deepEqual(result.added, { count: 0, exact: true });
  // 同一 id 换了位置：只保留一份，范围不变。
  const swapped = await reread({ items: [item(3), item(4), item(5)], before: "c3", unpaged: false, extended: true },
    timeline([item(4), item(3), item(5)], true), async () => assert.fail("条数已够"));
  assert.deepEqual(seqs(swapped.state), [4, 3, 5]);
  // 第二轮 P1：原来最早的条目被更正时间、排到了最新一段里。仍读回原来的 12 条，不缩回首页。
  const c = board(12); const cf = (page) => c.fetch(page);
  state = await readOlder(fromLatest(c.latest()), cf, 10);
  assert.deepEqual(seqs(state), range(1, 12));
  c.items.push(c.items.shift());
  result = await reread(state, c.latest(), cf);
  assert.deepEqual(seqs(result.state), [...range(2, 12), 1]);
  assert.equal(result.state.extended, true);
  assert.deepEqual(result.added, { count: 0, exact: true });
});

test("timeline 刷新：新条目多于首页时全部读回并如实计数，超过 50 条时截到原条数加 50 并按下限计数", async () => {
  // 第二轮 P1：停在历史处，首页 5 条，一次追加 10 条。
  const b = board(20, 5); const fetchPage = (page) => b.fetch(page);
  let state = await readOlder(fromLatest(b.latest()), fetchPage, 10);
  assert.deepEqual(seqs(state), range(6, 20));
  for (let n = 21; n <= 30; n++) b.items.push(item(n));
  let result = await reread(state, b.latest(), fetchPage);
  assert.deepEqual(seqs(result.state), range(6, 30), "原来的 15 条都还在");
  assert.deepEqual(result.added, { count: 10, exact: true });
  // 没有向上加载过：显示最新一段；里面没有原来的条目时只知道下限。
  const flat = fromLatest(timeline([item(19), item(20)], true));
  assert.deepEqual(newItems(flat, fromLatest(timeline([item(29), item(30)], true))), { count: 2, exact: false });
  assert.deepEqual(newItems(flat, fromLatest(timeline([item(20), item(21)], true))), { count: 1, exact: true });
  // 一次追加 60 条：只多读 50 条，原来较早的 10 条退出显示；读回的结果里仍有原来的条目，计数准确。
  for (let n = 31; n <= 90; n++) b.items.push(item(n));
  state = result.state; b.calls.length = 0;
  result = await reread(state, b.latest(), fetchPage);
  assert.equal(result.state.items.length, state.items.length + TIMELINE_PAGE_LIMIT);
  assert.deepEqual(seqs(result.state), range(16, 90));
  assert.deepEqual(result.added, { count: 60, exact: true });
  // 一次追加的条目多到读回的范围里没有任何原来的条目：计数是下限。
  for (let n = 91; n <= 400; n++) b.items.push(item(n));
  state = result.state;
  result = await reread(state, b.latest(), fetchPage);
  assert.equal(result.state.items.length, state.items.length + TIMELINE_PAGE_LIMIT);
  assert.deepEqual(result.added, { count: state.items.length + TIMELINE_PAGE_LIMIT, exact: false });
  // 插件一直说还有更早的条目，且每页都是新的：最多读到原来的条数加 50。
  let counter = 0;
  const endless = async (page) => timeline(Array.from({ length: page.limit }, () => item(--counter + 1000)), true);
  const prev = { items: [item(1), item(2), item(3)], before: "c1", unpaged: false, extended: true };
  const capped = await reread(prev, timeline([item(9)], true), endless);
  assert.equal(capped.state.items.length, prev.items.length + TIMELINE_PAGE_LIMIT);
});

test("PanelLoader 串行执行：所有请求一次一个，加载中的多次通知合并成一次刷新，等当前任务结束后再取最新一段", async () => {
  const b = board(60, 3);
  const { loader, changes } = await loaded(b);
  assert.deepEqual(b.calls, [null]); assert.deepEqual(shown(loader), [58, 59, 60]);
  b.hold = true; b.calls.length = 0;
  loader.loadOlder(); loader.loadOlder();
  await tick();
  assert.deepEqual(b.calls, [{ before: "<e58", limit: 50 }], "加载中再点不发第二个请求");
  assert.equal(loader.view.busy, true);
  // 第二轮 P1：加载中来了两次通知：不发首页请求。
  for (let n = 61; n <= 62; n++) { b.items.push(item(n)); loader.refresh(); await tick(); }
  assert.equal(b.calls.length, 1, "分页请求在途时不发首页请求");
  // 放行后：先应用加载结果，然后只取一次最新一段并重读。
  b.hold = false; b.release();
  await until(() => !loader.view.running);
  assert.deepEqual(b.calls, [{ before: "<e58", limit: 50 }, null, { before: "<e60", limit: 52 }]);
  const states = changes.map((c) => c.view.timeline).filter((s, i, list) => s && s !== list[i - 1]).map(seqs);
  assert.deepEqual(states.slice(-2), [range(8, 60), range(8, 62)], "先应用加载结果，两次通知合并成一次刷新");
  assert.deepEqual(changes.findLast((c) => c.added).added, { count: 2, exact: true });
  // 首页请求在途时的通知同样合并：结束后再取一次。
  b.hold = true; b.calls.length = 0;
  loader.refresh(); await tick(); loader.refresh(); loader.refresh(); await tick();
  assert.deepEqual(b.calls, [null]);
  b.hold = false; b.release();
  await until(() => !loader.view.running);
  assert.equal(b.calls.filter((c) => c === null).length, 2);
  loader.dispose();
});

test("PanelLoader 刷新失败：保留刷新前的显示和展开范围，排队的刷新仍以它为准，重试成功后读回全部", async () => {
  // 第二轮 P2：重读第一页失败，期间又来了更新。
  const b = board(12, 2);
  const { loader } = await loaded(b);
  await expand(loader, 12);
  assert.deepEqual(shown(loader), range(1, 12));
  b.hold = "pages"; b.failPages = true; b.calls.length = 0;
  b.items.push(item(13)); loader.refresh();
  await until(() => b.calls.length === 2);
  b.items.push(item(14)); loader.refresh();
  b.hold = false; b.release();
  await until(() => !loader.view.running);
  assert.deepEqual(shown(loader), range(1, 12), "失败时不应用部分结果");
  assert.equal(loader.view.timeline.extended, true);
  assert.deepEqual(loader.view.error, { kind: "refresh", message: "讨论板服务不可用" });
  assert.deepEqual(b.calls.map((c) => c?.limit ?? null), [null, 11, null, 12], "排队的刷新仍按刷新前的 12 条重读");
  // 刷新失败期间不能加载更多。
  loader.loadOlder(); await tick(); assert.equal(loader.view.running, false);
  // 恢复后重试：读回原来的 12 条和 2 条新条目，清除错误。
  b.failPages = false; loader.refresh();
  await until(() => !loader.view.running);
  assert.deepEqual(shown(loader), range(1, 14)); assert.equal(loader.view.error, null);
  // 首页请求失败也一样保留。
  b.failLatest = true; loader.refresh(); await until(() => !loader.view.running);
  assert.deepEqual(shown(loader), range(1, 14)); assert.equal(loader.view.error.kind, "refresh");
  loader.dispose();
});

test("PanelLoader 失效：重读多批时失效后不再发请求，迟到的结果丢弃；同一 lane 的新实例等旧实例在途的请求结束后才发请求", async () => {
  // 第二轮 P2：重读第一批 200 条在途时关闭面板。
  const b = board(300, 5);
  const { loader, changes } = await loaded(b, "board");
  await expand(loader, 255);
  b.hold = "pages"; b.calls.length = 0;
  b.items.push(item(301)); loader.refresh();
  await until(() => b.calls.length === 2);
  assert.deepEqual(b.calls[1], { before: "<e297", limit: 200 });
  const seen = changes.length;
  loader.dispose();
  // 马上重开同一面板：新实例的首页请求等旧实例的请求结束。
  const reopened = new PanelLoader("board", b.fetch);
  reopened.refresh(); await tick(); await tick();
  assert.equal(b.calls.length, 2, "旧请求在途时新实例不发请求");
  b.hold = false; b.release();
  await until(() => !reopened.view.running);
  assert.deepEqual(b.calls.slice(2), [null], "旧实例不再发下一批，新实例只取首页");
  assert.equal(changes.length, seen, "失效后不再通知");
  assert.deepEqual(seqs(reopened.view.timeline), range(297, 301));
  // 失效后调用不发请求。
  loader.refresh(); loader.loadOlder(); await tick();
  assert.equal(b.calls.length, 3);
  reopened.dispose();
});

test("PanelLoader 其他面板类型：串行取最新内容；行动作只对当前内容里仍提供该动作、且没有刷新失败的行放行", async () => {
  let content = { type: "list", items: [{ id: "row1", title: "条目", actions: ["a.retry"] }] };
  let fail = false; const calls = [];
  const loader = new PanelLoader("list", async (page) => { calls.push(page ?? null); if (fail) throw new Error("清单服务不可用"); return structuredClone(content); });
  loader.refresh(); await until(() => !loader.view.running);
  assert.equal(loader.view.timeline, null);
  assert.equal(loader.allowsRow("row1", "a.retry"), true);
  assert.equal(loader.allowsRow("row1", "a.other"), false);
  assert.equal(loader.allowsRow("row2", "a.retry"), false);
  // 第二轮 P2：刷新失败后显示旧内容，旧行不能再提交。
  fail = true; loader.refresh(); await until(() => !loader.view.running);
  assert.equal(loader.view.content.items[0].id, "row1"); assert.equal(loader.view.error.kind, "refresh");
  assert.equal(loader.allowsRow("row1", "a.retry"), false);
  // 恢复后插件撤下了动作。
  fail = false; content = { type: "list", items: [{ id: "row1", title: "条目" }] }; loader.refresh(); await until(() => !loader.view.running);
  assert.equal(loader.view.error, null); assert.equal(loader.allowsRow("row1", "a.retry"), false);
  assert.equal(rowOffers({ type: "table", columns: [], rows: [{ rowId: "r", cells: {}, actions: ["x"] }] }, "r", "x"), true);
  assert.equal(rowOffers({ type: "markdown", markdown: "" }, "r", "x"), false);
  assert.deepEqual(calls, [null, null, null]);
  // 加载更多只用于 timeline。
  loader.loadOlder(); await tick(); assert.equal(calls.length, 3);
  loader.dispose();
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
