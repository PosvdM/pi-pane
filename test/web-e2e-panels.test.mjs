import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { until } from "./fixtures/helpers.mjs";
import { byId, setup } from "./fixtures/web-e2e.mjs";

const pluginDir = fileURLToPath(new URL("./fixtures/ui-plugin/", import.meta.url));
const plugin = () => globalThis.__uiPlugin;
const node = (page, id) => page.locator(`[data-node-id="${id}"]`).first();
const say = { fallback: { segments: [{ type: "text", text: "好的" }] } };
// 插件抛错、宿主超时和插件结果无效时，面板请求以 502、504 结束，Chrome 会在控制台记一条资源加载失败。
const options = { serverOptions: () => ({ plugins: [pluginDir], pluginTimeoutMs: 1500 }), allowedErrors: [/status of 50[24]/] };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("steps 面板：标题、进度、各步状态、安全渲染、点击步骤打开节点、panelChanged 刷新、插件结果无效", { timeout: 120_000 }, async (t) => {
  const s = await setup(t, say, options); if (!s) return;
  const { page } = s;
  await node(page, "uitest:session:a").waitFor();
  plugin().meeting();
  plugin().setSteps({
    title: "评审会议", progress: { current: 1, total: 3 },
    steps: [
      { id: "s1", title: "开场", status: "done", time: "2026-01-01T00:00:00.000Z" },
      { id: "s2", title: "讨论", status: "active", nodeId: "uitest:session:a",
        detail: "第 **2** 版 <img src=x onerror=\"window.__pwned=1\"> [危险链接](javascript:window.__pwned=1)" },
      { id: "s3", title: "表决", status: "pending" },
      { id: "s4", title: "附议", status: "skipped" },
      { id: "s5", title: "合并", status: "failed", detail: "超过预算" },
    ],
  });
  await node(page, "uitest:group:meeting").click();
  const panel = byId(page, "node-panel");
  await panel.filter({ has: byId(page, "steps-panel") }).waitFor();
  assert.equal(await panel.getAttribute("data-panel-id"), "uitest.meeting", "会议分组默认显示会议进度");
  assert.equal(await byId(page, "steps-title").textContent(), "评审会议");
  assert.match(await byId(page, "steps-progress").textContent(), /1 \/ 3/);
  assert.deepEqual(await byId(page, "step").evaluateAll((list) => list.map((el) => [el.dataset.stepId, el.dataset.status])),
    [["s1", "done"], ["s2", "active"], ["s3", "pending"], ["s4", "skipped"], ["s5", "failed"]]);
  const active = page.locator('[data-testid="step"][data-step-id="s2"]');
  assert.match(await active.textContent(), /讨论进行中/);
  assert.equal(await active.locator("strong").textContent(), "2", "detail 按 Markdown 渲染");
  assert.equal(await byId(page, "steps-panel").locator("img").count(), 0, "原始 HTML 不渲染");
  assert.equal(await byId(page, "steps-panel").locator('a[href^="javascript"]').count(), 0, "危险链接被过滤");
  assert.equal(await page.evaluate(() => window.__pwned), undefined);

  // panelChanged：修订号变化后重新拉取。
  plugin().setSteps({ title: "评审会议", progress: { current: 2, total: 3 },
    steps: [{ id: "s1", title: "开场", status: "done" }, { id: "s2", title: "讨论", status: "done", nodeId: "uitest:session:a" }, { id: "s3", title: "表决", status: "active" }] });
  await page.locator('[data-testid="step"][data-step-id="s3"][data-status="active"]').waitFor();
  assert.match(await byId(page, "steps-progress").textContent(), /2 \/ 3/);
  assert.equal(await byId(page, "step").count(), 3);

  // 插件返回无效内容：服务端拒绝，面板保留已显示的内容并提示错误；之后的有效内容清除错误。
  plugin().setSteps({ steps: [{ id: "bad", title: "未知状态", status: "paused" }] });
  await byId(page, "panel-error").filter({ hasText: "插件面板内容无效" }).waitFor();
  assert.equal(await byId(page, "step").count(), 3, "重新拉取失败时保留已显示的步骤");
  plugin().setSteps({ steps: [{ id: "s9", title: "收尾", status: "active" }] });
  await page.locator('[data-testid="step"][data-step-id="s9"]').waitFor();
  assert.equal(await byId(page, "panel-error").count(), 0);
  assert.equal(await byId(page, "steps-progress").count(), 0, "没有 progress 时不显示进度");

  // 带 nodeId 的步骤可点击打开节点。
  plugin().setSteps({ steps: [{ id: "s2", title: "讨论", status: "active", nodeId: "uitest:session:a" }] });
  await page.locator('[data-testid="step"][data-step-id="s2"]').click();
  await page.getByText("开始任务甲").waitFor();
});

/** 条目相对滚动容器顶部的位置。 */
const offsetOf = (page, id) => page.evaluate((id) => {
  const box = document.querySelector('[data-testid="timeline"]'); const item = box.querySelector(`[data-item-id="${id}"]`);
  return item.getBoundingClientRect().top - box.getBoundingClientRect().top;
}, id);
const atBottom = (page) => page.evaluate(() => { const el = document.querySelector('[data-testid="timeline"]'); return el.scrollHeight - el.scrollTop - el.clientHeight < 4; });
const ids = (page) => byId(page, "timeline-item").evaluateAll((list) => list.map((el) => el.dataset.itemId));
const seqOf = (id) => Number(id.slice("entry-".length));

test("timeline 面板：首页、向上加载更多、滚动保持、新条目跟随与提示、刷新时重读已加载的范围、加载中来新条目、插件报错、超时、只刷新受影响的节点", { timeout: 180_000 }, async (t) => {
  const s = await setup(t, say, options); if (!s) return;
  const { page } = s;
  await page.setViewportSize({ width: 1280, height: 600 });
  await node(page, "uitest:session:a").waitFor();
  const board = plugin().board;
  plugin().boardAdd(60, { notify: false });
  plugin().meeting();
  await node(page, "uitest:resource:board").click();
  await byId(page, "timeline").waitFor();
  assert.equal(await byId(page, "node-panel").getAttribute("data-panel-id"), "uitest.timeline");
  assert.deepEqual(await ids(page), ["entry-56", "entry-57", "entry-58", "entry-59", "entry-60"], "首页是最新的 5 条，旧在前");
  await until(() => atBottom(page), 5000);
  const first = page.locator('[data-item-id="entry-56"]');
  assert.match(await first.textContent(), /#56/); assert.match(await first.textContent(), /纪要/); assert.match(await first.textContent(), /书记/);
  assert.equal(await first.locator("strong").textContent(), "正文", "正文按 Markdown 渲染");

  // 第一次加载更多：带插件给的游标和 50 条上限，保持原来看到的条目位置。
  await byId(page, "timeline").evaluate((el) => { el.scrollTop = 0; });
  const anchor = await offsetOf(page, "entry-56");
  await byId(page, "timeline-more").click();
  await page.locator('[data-item-id="entry-6"]').waitFor({ state: "attached" });
  assert.deepEqual(board.calls.at(-1), { before: "游标/" + Buffer.from("entry-56").toString("base64"), limit: 50 });
  assert.equal((await ids(page)).length, 55);
  assert.ok(Math.abs(await offsetOf(page, "entry-56") - anchor) < 3, "加载更早的条目后，原来看到的条目不移动");
  // 第二次：取到最早的 5 条后不再提供加载更多。
  await byId(page, "timeline").evaluate((el) => { el.scrollTop = 0; });
  await byId(page, "timeline-more").click();
  await page.locator('[data-item-id="entry-1"]').waitFor({ state: "attached" });
  await byId(page, "timeline-more").waitFor({ state: "detached" });
  let list = await ids(page);
  assert.equal(list.length, 60); assert.deepEqual(list.map(seqOf), [...list.map(seqOf)].sort((a, b) => a - b));

  // 不在底部时来新条目：位置不动，显示“N 条新条目”，点击后到底部。
  await byId(page, "timeline").evaluate((el) => { el.scrollTop = 0; });
  const top = await offsetOf(page, "entry-1");
  plugin().boardAdd(2);
  await page.locator('[data-item-id="entry-62"]').waitFor({ state: "attached" });
  await byId(page, "timeline-unread").filter({ hasText: "2 条新条目" }).waitFor();
  assert.ok(Math.abs(await offsetOf(page, "entry-1") - top) < 3, "不在底部时新条目不改变滚动位置");
  assert.equal((await ids(page)).length, 62, "最新一段接得上，保留更早的条目");
  await byId(page, "timeline-unread").click();
  await byId(page, "timeline-unread").waitFor({ state: "detached" });
  assert.ok(await atBottom(page));
  // 在底部时来新条目：跟随到底部，不提示。条目里的原始 HTML 不渲染；引用指向已加载的条目时可跳转。
  plugin().boardAdd(1, { extra: { markdown: "<img src=x onerror=\"window.__pwned=1\"> 引用正文", note: "已被合并", refs: [{ id: "entry-1", label: "引用 #1" }, { id: "missing", label: "未加载" }] } });
  await page.locator('[data-item-id="entry-63"]').waitFor();
  await until(() => atBottom(page), 5000);
  assert.equal(await byId(page, "timeline-unread").count(), 0);
  const quoted = page.locator('[data-item-id="entry-63"]');
  assert.equal(await quoted.locator("img").count(), 0); assert.equal(await page.evaluate(() => window.__pwned), undefined);
  assert.equal(await quoted.locator('[data-testid="timeline-note"]').textContent(), "已被合并");
  assert.ok(await quoted.locator('[data-testid="timeline-ref"]').filter({ hasText: "未加载" }).isDisabled());
  await quoted.locator('[data-testid="timeline-ref"]').filter({ hasText: "引用 #1" }).click();
  await page.locator('[data-item-id="entry-1"].flash').waitFor();

  // 只影响其他节点的 panelChanged 不重新拉取。
  const calls = board.calls.length;
  plugin().touchPanel("uitest.timeline", "uitest:resource:other");
  await sleep(500);
  assert.equal(board.calls.length, calls);

  // 一次来了超过一页的新条目：重读已加载的范围，更早的条目都还在，在底部时跟随。
  await byId(page, "timeline").evaluate((el) => { el.scrollTop = el.scrollHeight; });
  plugin().boardAdd(10);
  await page.locator('[data-item-id="entry-73"]').waitFor();
  list = await ids(page);
  assert.equal(list.length, 73); assert.equal(new Set(list).size, 73);
  assert.deepEqual(list.map(seqOf), [...list.map(seqOf)].sort((a, b) => a - b));
  await until(() => atBottom(page), 5000);

  // 重新打开节点：从最新一段开始。
  await node(page, "uitest:session:a").click();
  await page.getByText("开始任务甲").waitFor();
  await node(page, "uitest:resource:board").click();
  await until(async () => (await ids(page)).join() === "entry-69,entry-70,entry-71,entry-72,entry-73", 5000);

  // 加载中来新条目：加载和刷新串行执行，加载结果应用后再刷新，结果不重复、不倒序。
  board.mode = "hold";
  await byId(page, "timeline-more").click();
  await byId(page, "timeline-more").filter({ hasText: "加载中…" }).waitFor();
  assert.ok(await byId(page, "timeline-more").isDisabled());
  plugin().boardAdd(1);
  await sleep(500);
  assert.equal(await page.locator('[data-item-id="entry-74"]').count(), 0, "加载中先不应用最新一段");
  board.mode = "ok"; board.release();
  await page.locator('[data-item-id="entry-74"]').waitFor({ state: "attached" });
  await until(async () => (await ids(page)).length === 56, 5000);
  list = await ids(page);
  assert.equal(list[0], "entry-19"); assert.equal(new Set(list).size, list.length);
  assert.deepEqual(list.map(seqOf), [...list.map(seqOf)].sort((a, b) => a - b));

  // 插件报错：保留已加载的条目，显示错误和“重试”。
  board.mode = "fail";
  await byId(page, "timeline-more").click();
  await byId(page, "timeline-more-error").filter({ hasText: "讨论板服务不可用" }).waitFor();
  assert.equal(await byId(page, "timeline-more").textContent(), "重试");
  assert.equal((await ids(page)).length, 56);
  // 插件不返回：宿主超时后同样提示，可以重试。
  board.mode = "hang";
  await byId(page, "timeline-more").click();
  await byId(page, "timeline-more-error").filter({ hasText: "超时" }).waitFor({ timeout: 10_000 });
  // 插件返回其他类型：服务端按插件结果无效拒绝。
  board.mode = "invalid";
  await byId(page, "timeline-more").click();
  await byId(page, "timeline-more-error").filter({ hasText: "加载更多时必须返回 timeline" }).waitFor();
  // 恢复后重试成功，取到最早的条目。
  board.mode = "ok";
  await byId(page, "timeline-more").click();
  await page.locator('[data-item-id="entry-1"]').waitFor({ state: "attached" });
  await byId(page, "timeline-more").waitFor({ state: "detached" });
  assert.equal(await byId(page, "timeline-more-error").count(), 0);
  list = await ids(page);
  assert.equal(list.length, 74); assert.equal(new Set(list).size, 74);
});

test("timeline 面板：不支持分页的插件（没有 beforeCursor）的首页正常显示，只提示还有更早的条目", { timeout: 120_000 }, async (t) => {
  const s = await setup(t, say, options); if (!s) return;
  const { page } = s;
  await node(page, "uitest:session:a").waitFor();
  const board = plugin().board;
  board.legacy = true;
  plugin().boardAdd(8, { notify: false });
  plugin().meeting();
  await node(page, "uitest:resource:board").click();
  await byId(page, "timeline-unpaged").waitFor();
  assert.deepEqual(await ids(page), ["entry-4", "entry-5", "entry-6", "entry-7", "entry-8"]);
  assert.equal(await byId(page, "timeline-more").count(), 0);
  assert.equal(await byId(page, "panel-error").count(), 0);
  assert.equal(board.calls.filter(Boolean).length, 0, "没有游标时不发分页请求");
  // 插件开始给游标：同一首条的刷新带来游标，可以加载更早的条目。
  board.legacy = false;
  plugin().touchPanel("uitest.timeline", "uitest:resource:board");
  await byId(page, "timeline-more").click();
  await page.locator('[data-item-id="entry-1"]').waitFor({ state: "attached" });
  assert.equal(await byId(page, "timeline-unpaged").count(), 0);
  assert.equal((await ids(page)).length, 8);
});

test("timeline 面板：同一分页边界补录后可以继续加载；已加载的历史条目被更正、删除、换位后，刷新显示插件当前的内容", { timeout: 120_000 }, async (t) => {
  const s = await setup(t, say, options); if (!s) return;
  const { page } = s;
  await node(page, "uitest:session:a").waitFor();
  const board = plugin().board;
  plugin().boardAdd(5, { notify: false });
  plugin().meeting();
  await node(page, "uitest:resource:board").click();
  await until(async () => (await ids(page)).length === 5, 5000);
  assert.equal(await byId(page, "timeline-more").count(), 0, "最新一段就是全部条目");
  // 补录 3 条更早的条目：最新一段的首条不变，但带上了游标。
  plugin().boardPrepend(3);
  plugin().touchPanel("uitest.timeline", "uitest:resource:board");
  await byId(page, "timeline-more").click();
  await page.locator('[data-item-id="early-1"]').waitFor({ state: "attached" });
  assert.deepEqual(await ids(page), ["early-1", "early-2", "early-3", "entry-1", "entry-2", "entry-3", "entry-4", "entry-5"]);
  // 更正已加载的历史：early-1 加附注，删掉 early-2，entry-1 和 entry-2 换位。
  board.items.find((x) => x.id === "early-1").note = "已被合并";
  board.items.splice(board.items.findIndex((x) => x.id === "early-2"), 1);
  const a = board.items.findIndex((x) => x.id === "entry-1");
  [board.items[a], board.items[a + 1]] = [board.items[a + 1], board.items[a]];
  plugin().touchPanel("uitest.timeline", "uitest:resource:board");
  await page.locator('[data-item-id="early-1"] [data-testid="timeline-note"]').filter({ hasText: "已被合并" }).waitFor();
  await until(async () => (await ids(page)).join() === board.items.map((x) => x.id).join(), 5000);
  assert.equal(await page.locator('[data-item-id="early-2"]').count(), 0);
});

test("timeline 面板：条目不满一屏时加载更早的条目，原来看到的条目不移动", { timeout: 120_000 }, async (t) => {
  const s = await setup(t, say, options); if (!s) return;
  const { page } = s;
  await page.setViewportSize({ width: 1280, height: 900 });
  await node(page, "uitest:session:a").waitFor();
  const board = plugin().board;
  board.pageSize = 2;
  plugin().boardAdd(40, { notify: false, extra: { markdown: "短" } });
  plugin().meeting();
  await node(page, "uitest:resource:board").click();
  await until(async () => (await ids(page)).length === 2, 5000);
  assert.ok(await byId(page, "timeline").evaluate((el) => el.scrollHeight <= el.clientHeight), "首页不满一屏");
  const anchor = await offsetOf(page, "entry-39");
  await byId(page, "timeline-more").click();
  await page.locator('[data-item-id="entry-1"]').waitFor({ state: "attached" });
  assert.ok(await byId(page, "timeline").evaluate((el) => el.scrollHeight > el.clientHeight), "加载后超过一屏");
  assert.ok(Math.abs(await offsetOf(page, "entry-39") - anchor) < 3, "原来看到的条目不移动");
});

test("timeline 面板：加载更多进行中来了新条目，首页请求等加载更多结束后才发，多次通知合并成一次，阅读位置不跳", { timeout: 120_000 }, async (t) => {
  const s = await setup(t, say, options); if (!s) return;
  const { page } = s;
  await page.setViewportSize({ width: 1280, height: 600 });
  await node(page, "uitest:session:a").waitFor();
  plugin().boardAdd(60, { notify: false });
  plugin().meeting();
  await node(page, "uitest:resource:board").click();
  await until(async () => (await ids(page)).length === 5, 5000);
  // 拦住加载更多；期间来两次 panelChanged（不同的渲染批次）。
  const held = []; const passed = []; let holding = true;
  await page.route(/\/panels\/uitest\.timeline/, (route) => { if (holding) held.push(route); else { passed.push(route.request().url()); void route.continue(); } });
  await byId(page, "timeline").evaluate((el) => { el.scrollTop = 0; });
  const anchor = await offsetOf(page, "entry-56");
  await byId(page, "timeline-more").click();
  await until(() => held.length === 1, 5000);
  assert.match(held[0].request().url(), /before=/);
  plugin().boardAdd(1);
  await sleep(300);
  plugin().touchPanel("uitest.timeline", "uitest:resource:board");
  await sleep(500);
  assert.equal(held.length, 1, "加载更多在途时不发首页请求");
  holding = false;
  await held[0].continue();
  await page.locator('[data-item-id="entry-61"]').waitFor({ state: "attached" });
  await page.locator('[data-item-id="entry-6"]').waitFor({ state: "attached" });
  await sleep(300);
  assert.ok(Math.abs(await offsetOf(page, "entry-56") - anchor) < 3, "原来看到的条目不移动");
  await byId(page, "timeline-unread").filter({ hasText: "1 条新条目" }).waitFor();
  assert.equal(passed.filter((url) => !/before=/.test(url)).length, 1, "两次通知合并成一次首页请求");
});

// 下面几个用例要让插件挂起一会儿，宿主超时放宽，免得挂起期间先超时。
const patient = { ...options, serverOptions: () => ({ plugins: [pluginDir], pluginTimeoutMs: 15_000 }) };

/** 打开讨论板（60 条），加载一次更早的条目，显示 entry-6…entry-60。 */
async function expandedBoard(t) {
  const s = await setup(t, say, patient); if (!s) return null;
  const { page } = s;
  await page.setViewportSize({ width: 1280, height: 600 });
  await node(page, "uitest:session:a").waitFor();
  const board = plugin().board;
  plugin().boardAdd(60, { notify: false });
  plugin().meeting();
  await node(page, "uitest:resource:board").click();
  await until(async () => (await ids(page)).length === 5, 5000);
  await byId(page, "timeline-more").click();
  await until(async () => (await ids(page)).length === 55, 5000);
  return { page, board, latestIds: (n) => board.items.slice(-n).map((x) => x.id).join() };
}

test("timeline 面板：显示的最早条目被更正时间、排到最新一段里，刷新后已展开的历史不收回", { timeout: 120_000 }, async (t) => {
  const b = await expandedBoard(t); if (!b) return;
  const { page, board, latestIds } = b;
  const at = board.items.findIndex((x) => x.id === "entry-6");
  const [moved] = board.items.splice(at, 1); moved.time = new Date(Date.UTC(2026, 0, 1, 2, 0)).toISOString(); board.items.push(moved);
  plugin().touchPanel("uitest.timeline", "uitest:resource:board");
  await until(async () => (await ids(page)).join() === latestIds(55), 5000);
  assert.ok(await byId(page, "timeline-more").isEnabled(), "仍可继续加载更早的条目");
});

test("timeline 面板：停在历史处时一次追加多于首页的条目，全部读回，提示的条数等于新增数", { timeout: 120_000 }, async (t) => {
  const b = await expandedBoard(t); if (!b) return;
  const { page, latestIds } = b;
  await byId(page, "timeline").evaluate((el) => { el.scrollTop = 0; });
  plugin().boardAdd(10);
  await page.locator('[data-item-id="entry-70"]').waitFor({ state: "attached" });
  await byId(page, "timeline-unread").waitFor();
  assert.match(await byId(page, "timeline-unread").textContent(), /^10 条新条目/);
  await until(async () => (await ids(page)).join() === latestIds(65), 5000);
});

test("timeline 面板：重读失败时保留原来的范围并提示错误，期间排队的刷新仍按原来的条数重读，重试后读回全部", { timeout: 120_000 }, async (t) => {
  const b = await expandedBoard(t); if (!b) return;
  const { page, board, latestIds } = b;
  // 重读的分页请求挂起期间又来一次更新，随后分页失败；排队的刷新同样失败。
  board.mode = "hold";
  const before = board.calls.length;
  plugin().boardAdd(1);
  await until(() => board.calls.length === before + 2, 5000);
  plugin().boardAdd(1);
  await sleep(300);
  board.mode = "fail"; board.release();
  await until(() => board.calls.length >= before + 3, 5000);
  await sleep(1000);
  assert.deepEqual(board.calls.slice(before).map((c) => c?.limit ?? null), [null, 51, null, 52], "排队的刷新仍按原来的 55 条重读");
  assert.equal((await ids(page)).join(), latestIds(57).split(",").slice(0, -2).join(), "失败时保留原来的范围");
  await byId(page, "panel-error").filter({ hasText: "讨论板服务不可用" }).waitFor();
  assert.ok(await byId(page, "timeline-more").isDisabled(), "刷新失败期间不能加载更多");
  // 恢复后重试：读回原来的 55 条和 2 条新条目。
  board.mode = "ok";
  await byId(page, "panel-retry").click();
  await until(async () => (await ids(page)).join() === latestIds(57), 5000);
  assert.equal(await byId(page, "panel-error").count(), 0);
});

test("timeline 面板：多批重读进行中关闭面板，之后不再发请求；马上重开时新请求等旧请求结束", { timeout: 180_000 }, async (t) => {
  const s = await setup(t, say, patient); if (!s) return;
  const { page } = s;
  await page.setViewportSize({ width: 1280, height: 600 });
  await node(page, "uitest:session:a").waitFor();
  const board = plugin().board;
  plugin().boardAdd(300, { notify: false });
  plugin().meeting();
  await node(page, "uitest:resource:board").click();
  await until(async () => (await ids(page)).length === 5, 5000);
  for (let n = 55; n <= 255; n += 50) {
    await byId(page, "timeline-more").click();
    await until(async () => (await ids(page)).length === n, 5000);
  }
  // 重读第一批（200 条）挂起时切到其他节点，再马上切回来。
  board.mode = "hold";
  const before = board.calls.length;
  plugin().boardAdd(1);
  await until(() => board.calls.length === before + 2, 5000);
  assert.deepEqual(board.calls.slice(before), [null, { before: "游标/" + Buffer.from("entry-297").toString("base64"), limit: 200 }]);
  await node(page, "uitest:session:a").click();
  await page.getByText("开始任务甲").waitFor();
  await node(page, "uitest:resource:board").click();
  await sleep(500);
  assert.equal(board.calls.length, before + 2, "旧请求在途时重开的面板不发请求");
  assert.equal(await byId(page, "panel-loading").count(), 1);
  board.mode = "ok"; board.release();
  await until(async () => (await ids(page)).join() === "entry-297,entry-298,entry-299,entry-300,entry-301", 5000);
  await sleep(500);
  assert.deepEqual(board.calls.slice(before + 2), [null], "关闭的面板不再发下一批，重开的面板只取首页");
});

test("列表面板重新拉取失败后，保留的旧行不能再提交行动作（含已打开的附带表单），重新拉取成功后恢复", { timeout: 120_000 }, async (t) => {
  const s = await setup(t, say, options); if (!s) return;
  const { page } = s;
  await node(page, "uitest:session:a").click();
  await byId(page, "node-panel").waitFor();
  await byId(page, "panel-tab").filter({ hasText: "任务清单" }).click();
  const panel = page.locator('[data-testid="node-panel"][data-panel-id="uitest.checklist"]');
  const action = panel.locator('[data-testid="panel-row-action"]');
  await action.waitFor();
  assert.equal(await action.isDisabled(), false);
  plugin().setFailList(true);
  plugin().touchPanel("uitest.checklist");
  await panel.locator('[data-testid="panel-error"]').filter({ hasText: "清单服务不可用" }).waitFor();
  assert.equal(await panel.locator('[data-testid="panel-row"]').count(), 1, "保留已显示的行");
  assert.ok(await action.isDisabled(), "旧行的动作禁用");
  plugin().setFailList(false);
  plugin().touchPanel("uitest.checklist");
  await panel.locator('[data-testid="panel-error"]').waitFor({ state: "detached" });
  assert.equal(await action.isDisabled(), false);
  // 附带表单已经打开时刷新失败：提交后不调用插件，提示面板内容已变化。
  const retries = () => plugin().calls.invoke.filter((c) => c.actionId === "uitest.retry" && c.target?.rowId === "row1").length;
  await action.click();
  await byId(page, "form-dialog").filter({ hasText: "返工说明" }).waitFor();
  plugin().setFailList(true);
  plugin().touchPanel("uitest.checklist");
  await panel.locator('[data-testid="panel-error"]').waitFor();
  await byId(page, "form-dialog").locator("textarea").fill("旧行");
  await byId(page, "form-submit").click();
  await sleep(500);
  assert.equal(retries(), 0, "刷新失败后不提交旧行的动作");
  await byId(page, "toast").filter({ hasText: "面板内容已变化" }).waitFor();
  // 恢复后正常提交。
  plugin().setFailList(false);
  await panel.locator('[data-testid="panel-retry"]').click();
  await panel.locator('[data-testid="panel-error"]').waitFor({ state: "detached" });
  await action.click();
  await byId(page, "form-dialog").locator("textarea").fill("新行");
  await byId(page, "form-submit").click();
  await until(() => retries() === 1, 5000);
});
