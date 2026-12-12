import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { piFixture } from "./fixtures/helpers.mjs";
import { startServer, request } from "./fixtures/client.mjs";
import { checkPanelContent, panelPage } from "../packages/server/dist/plugins/panels.js";
import { addedCount, applyLatest, applyOlder } from "../packages/web/src/lib/timeline.ts";

const item = (n, extra = {}) => ({ id: "e" + n, seq: n, badge: "发言", author: "甲", markdown: "第 " + n + " 条", time: "2026-01-01T00:00:00.000Z", ...extra });
const timeline = (items, more = false, extra = {}) => ({ type: "timeline", items, hasMoreBefore: more, ...(more ? { beforeCursor: "c" + (items[0]?.seq ?? 0) } : {}), ...extra });
const rejects = (value, pattern, page) => assert.throws(() => checkPanelContent(value, page), (error) => error.code === "invalidPluginResult" && error.status === 502 && pattern.test(error.message));

test("timeline 内容校验：字段、id 唯一、beforeCursor 与 hasMoreBefore", () => {
  const ok = timeline([item(1, { refs: [{ id: "e0", label: "引用" }], note: "已被合并" }), item(2)], true);
  assert.equal(checkPanelContent(ok), ok);
  checkPanelContent(timeline([], false));
  checkPanelContent({ ...timeline([item(1)]), beforeCursor: "多余但合法" });
  rejects({ type: "timeline", items: {}, hasMoreBefore: false }, /items 不是数组/);
  rejects({ type: "timeline", items: [] }, /hasMoreBefore/);
  rejects({ type: "timeline", items: [], hasMoreBefore: true }, /缺少 beforeCursor/);
  rejects({ type: "timeline", items: [], hasMoreBefore: true, beforeCursor: "" }, /beforeCursor/);
  rejects({ type: "timeline", items: [], hasMoreBefore: true, beforeCursor: "x".repeat(1025) }, /beforeCursor/);
  checkPanelContent({ type: "timeline", items: [], hasMoreBefore: true, beforeCursor: "x".repeat(1024) });
  for (const bad of [{ id: "" }, { seq: 1.5 }, { seq: "1" }, { badge: undefined }, { author: 1 }, { markdown: null }, { time: undefined }, { note: 1 }])
    rejects(timeline([item(1, bad)]), /条目字段无效/);
  rejects(timeline([item(1, { refs: [{ id: "x" }] })]), /refs 无效/);
  rejects(timeline([item(1, { refs: "x" })]), /refs 无效/);
  rejects(timeline([item(1), item(2, { id: "e1" })]), /id 重复/);
});

test("steps 内容校验：状态取值、id 唯一、progress 范围", () => {
  const ok = { type: "steps", title: "会议", steps: [{ id: "a", title: "开场", status: "done", detail: "**好**", nodeId: "x:1", time: "t" }, { id: "b", title: "讨论", status: "active" }], progress: { current: 1, total: 3 } };
  assert.equal(checkPanelContent(ok), ok);
  for (const status of ["pending", "active", "done", "failed", "skipped"]) checkPanelContent({ type: "steps", steps: [{ id: "a", title: "t", status }] });
  checkPanelContent({ type: "steps", steps: [], progress: { current: 0, total: 0 } });
  rejects({ type: "steps", steps: [{ id: "a", title: "t", status: "paused" }] }, /步骤字段无效/);
  rejects({ type: "steps", steps: [{ id: "a", title: "t", status: "done", nodeId: "" }] }, /步骤字段无效/);
  rejects({ type: "steps", steps: [{ id: "a", title: "t", status: "done", detail: 1 }] }, /步骤字段无效/);
  rejects({ type: "steps", steps: [{ id: "a", title: "t", status: "done" }, { id: "a", title: "u", status: "done" }] }, /id 重复/);
  rejects({ type: "steps", title: 1, steps: [] }, /title/);
  rejects({ type: "steps" }, /steps 不是数组/);
  for (const progress of [{ current: 2, total: 1 }, { current: -1, total: 1 }, { current: 0.5, total: 1 }, { current: 0 }, 3])
    rejects({ type: "steps", steps: [], progress }, /progress/);
});

test("其他面板类型只检查 type；带分页参数时必须返回 timeline", () => {
  for (const value of [{ type: "markdown", markdown: "x" }, { type: "list", items: [] }, { type: "hologram", frames: [] }]) assert.equal(checkPanelContent(value), value);
  for (const value of [null, [], "x", {}, { type: "" }, { type: 1 }]) rejects(value, /缺少 type/);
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

test("timeline 合并：最新一段接得上时保留更早条目，接不上时重新开始", () => {
  let { state, reset } = applyLatest(null, timeline([item(4), item(5)], true));
  assert.equal(reset, false); assert.deepEqual(state.items.map((i) => i.seq), [4, 5]); assert.equal(state.before, "c4");
  const edge = state.edge;
  state = applyOlder(state, edge, timeline([item(2), item(3)], true));
  assert.deepEqual(state.items.map((i) => i.seq), [2, 3, 4, 5]); assert.equal(state.before, "c2"); assert.equal(state.edge, edge + 1);
  // 代次不符的旧请求结果被丢弃。
  assert.equal(applyOlder(state, edge, timeline([item(1)])), state);
  // 接得上：第一条已加载；其后的以最新一段为准（e5 的内容更新），更早一端不变。
  const prev = state;
  ({ state, reset } = applyLatest(state, timeline([item(5, { note: "已被合并" }), item(6), item(7)], true)));
  assert.equal(reset, false); assert.deepEqual(state.items.map((i) => i.seq), [2, 3, 4, 5, 6, 7]);
  assert.equal(state.items[3].note, "已被合并"); assert.equal(state.before, "c2"); assert.equal(state.edge, prev.edge);
  assert.equal(addedCount(prev, state), 2);
  // 接得上时，加载中的更早一页仍然有效。
  state = applyOlder(state, prev.edge, timeline([item(1)]));
  assert.deepEqual(state.items.map((i) => i.seq), [1, 2, 3, 4, 5, 6, 7]); assert.equal(state.before, null);
  // 接不上：丢掉更早的条目，从最新一段重新开始，更早一端换代。
  const before = state;
  ({ state, reset } = applyLatest(state, timeline([item(10), item(11)], true)));
  assert.equal(reset, true); assert.deepEqual(state.items.map((i) => i.seq), [10, 11]); assert.equal(state.before, "c10"); assert.notEqual(state.edge, before.edge);
  // hasMoreBefore 为 false：最新一段就是全部。
  ({ state, reset } = applyLatest(state, timeline([item(11), item(12)], false)));
  assert.equal(reset, false); assert.deepEqual(state.items.map((i) => i.seq), [11, 12]); assert.equal(state.before, null);
  // 空的最新一段但还有更早的：接不上。
  assert.equal(applyLatest(state, timeline([], true)).reset, true);
});

test("timeline 合并：忽略 page 的旧插件和重叠的页不会重复或倒序", () => {
  let { state } = applyLatest(null, timeline([item(4), item(5)], true));
  // 旧插件忽略 page，返回同样的最新一段：没有新条目，当作没有更早的。
  let next = applyOlder(state, state.edge, timeline([item(4), item(5)], true));
  assert.deepEqual(next.items.map((i) => i.seq), [4, 5]); assert.equal(next.before, null);
  // 旧插件返回的最新一段多了新条目（排在已加载条目之后）：不把它们插到顶部。
  next = applyOlder(state, state.edge, timeline([item(4), item(5), item(6)], true));
  assert.deepEqual(next.items.map((i) => i.seq), [4, 5]); assert.equal(next.before, null);
  // 更早一页与已加载条目重叠：只取重叠之前的部分，之后不再加载。
  next = applyOlder(state, state.edge, timeline([item(3), item(4)], true));
  assert.deepEqual(next.items.map((i) => i.seq), [3, 4, 5]); assert.equal(next.before, null);
  // 空页：没有更早的条目。
  next = applyOlder(state, state.edge, timeline([], true));
  assert.equal(next.before, null); assert.deepEqual(next.items.map((i) => i.seq), [4, 5]);
  // hasMoreBefore 为 false 时忽略 beforeCursor。
  ({ state } = applyLatest(null, { type: "timeline", items: [item(1)], hasMoreBefore: false, beforeCursor: "多余" }));
  assert.equal(state.before, null);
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
