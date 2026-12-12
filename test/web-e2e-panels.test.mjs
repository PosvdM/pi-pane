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

test("timeline 面板：首页、向上加载更多、滚动保持、新条目跟随与提示、接不上时重新开始、加载中来新条目、插件报错、超时、只刷新受影响的节点", { timeout: 180_000 }, async (t) => {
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

  // 一次来了超过一页的新条目：最新一段接不上，丢掉更早的条目，从最新一段重新开始。
  await byId(page, "timeline").evaluate((el) => { el.scrollTop = el.scrollHeight; });
  plugin().boardAdd(10);
  await page.locator('[data-item-id="entry-73"]').waitFor();
  await until(async () => (await ids(page)).length === 5, 5000);
  assert.deepEqual(await ids(page), ["entry-69", "entry-70", "entry-71", "entry-72", "entry-73"]);

  // 加载中来新条目：新条目先显示，加载结果到达后按 id 合并，不重复。
  board.mode = "hold";
  await byId(page, "timeline-more").click();
  await byId(page, "timeline-more").filter({ hasText: "加载中…" }).waitFor();
  assert.ok(await byId(page, "timeline-more").isDisabled());
  plugin().boardAdd(1);
  await page.locator('[data-item-id="entry-74"]').waitFor();
  assert.equal((await ids(page)).length, 6);
  board.mode = "ok"; board.release();
  await page.locator('[data-item-id="entry-19"]').waitFor({ state: "attached" });
  list = await ids(page);
  assert.equal(list.length, 56); assert.equal(new Set(list).size, list.length);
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
