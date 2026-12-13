// 提示列（#43）在 Chrome 中的验证：提示列浮在消息区之上，不占布局空间，不盖住标题栏、待处理横幅和输入框的按钮，
// 最新的提示在最上面并且可见；弹层和弹窗内的失败留在弹层内，超过提示的 8 秒仍可见。
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { until } from "./fixtures/helpers.mjs";
import { byId, idle, newSession, send, setup } from "./fixtures/web-e2e.mjs";
import { allowConflicts, rejectedPrompt } from "./fixtures/conflicts.mjs";

const pluginDir = fileURLToPath(new URL("./fixtures/ui-plugin/", import.meta.url));
const plugin = () => globalThis.__uiPlugin;
const chatId = page => page.evaluate(() => document.querySelector('[data-testid="chat"]')?.getAttribute("data-session-id") ?? null);
const LONG_ERROR = "测试用的很长的错误提示：" + "后台服务暂时不可用，请检查网络连接和服务状态后再试一次。".repeat(5);
const FORM_TITLE = "请确认这次部署使用的发布渠道和回滚方案";
/** 切换模型被拒。 */
const rejectedModel = { path: /^\/api\/sessions\/[^/]+\/control$/, kind: "set_model", error: "rpcRejected" };

/** 让下一次发送被服务端拒绝，出现一条很长的 error 提示；输入框放回原文后撤掉拦截。 */
async function errorToast(page) {
  await page.route("**/api/sessions/*/control", route => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "rpcRejected", message: LONG_ERROR }) }));
  await byId(page, "composer").fill("会被拒绝的消息");
  await byId(page, "composer").press("Escape");
  await byId(page, "composer").press("Enter");
  await page.locator('[data-testid="toast"].error').filter({ hasText: "测试用的很长的错误提示" }).first().waitFor();
  await until(async () => page.evaluate(() => !document.querySelector('[data-testid="composer"]')?.hasAttribute("aria-busy")));
  await page.unroute("**/api/sessions/*/control");
}

/**
 * 横幅的“处理”、标题栏右侧的按钮和“☰”都能被点中：按钮中心的最上层元素是按钮本身或其后代，且与每条提示的矩形不相交。
 * view 为会话视图的选择器（主会话 [data-testid="chat"]，插件会话 [data-testid="plugin-session"]），least 为检查时至少在显示的提示条数。
 */
async function assertReachable(page, view, label, least = 2) {
  const result = await page.evaluate(view => {
    const root = document.querySelector(view);
    const buttons = [...root.querySelectorAll('[data-testid="node-pending-banner"] button, .chat-head .head-meta button'), document.querySelector(".sidebar-toggle")];
    // 提示多时提示列内滚动：只比较提示在提示列中可见的部分。
    const clip = (r, c) => c ? { left: Math.max(r.left, c.left), right: Math.min(r.right, c.right), top: Math.max(r.top, c.top), bottom: Math.min(r.bottom, c.bottom) } : r;
    const toasts = [...document.querySelectorAll('[data-testid="toast"], [data-testid="notification"]')]
      .map(el => clip(el.getBoundingClientRect(), el.closest('[data-testid="toast-column"]')?.getBoundingClientRect()));
    const meets = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    return {
      toasts: toasts.length,
      buttons: buttons.map(button => {
        const r = button.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { text: button.textContent, reachable: !!hit && (hit === button || button.contains(hit)), overlaps: toasts.some(t => meets(t, r)), at: [Math.round(r.left), Math.round(r.top)] };
      }),
    };
  }, view);
  assert.ok(result.toasts >= least, `${label}：检查时提示仍在显示`);
  assert.ok(result.buttons.some(b => b.text === "处理"), `${label}：横幅上有“处理”按钮`);
  for (const b of result.buttons) {
    assert.ok(b.reachable, `${label}：按钮“${b.text}”（${b.at}）的中心被别的元素盖住`);
    assert.ok(!b.overlaps, `${label}：按钮“${b.text}”（${b.at}）与提示相交`);
  }
}

/** 正常点击（不加 force）横幅上的“处理”能打开表单弹窗，再用“稍后处理”关闭。 */
async function handle(page, view) {
  await page.locator(view).locator('[data-testid="node-pending-banner"]').filter({ hasText: FORM_TITLE }).getByRole("button", { name: "处理" }).click({ timeout: 5000 });
  await byId(page, "form-dialog").filter({ hasText: FORM_TITLE }).waitFor();
  await byId(page, "form-later").click();
  await byId(page, "form-dialog").waitFor({ state: "detached" });
}

/** 会话视图各部分的位置和尺寸（标题栏、消息区、输入框区域），用于比较提示出现前后布局没有变化。 */
async function layout(page, view) {
  return page.evaluate(view => {
    const root = document.querySelector(view);
    const box = el => { if (!el) return null; const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round); };
    return { head: box(root.querySelector(".chat-head")), messages: box(root.querySelector(".messages")), composer: box(root.querySelector(".composer-wrap")), banners: [...root.querySelectorAll('[data-testid="node-pending-banner"]')].map(box) };
  }, view);
}

/**
 * 提示列浮在消息区之上：提示列在消息区内，提示列的空白处和提示之间的空隙取到的最上层元素在消息区内（不拦截点击）。
 */
async function assertFloating(page, view, label) {
  const result = await page.evaluate(view => {
    const messages = document.querySelector(view).querySelector(".messages").getBoundingClientRect();
    const column = document.querySelector('[data-testid="toast-column"]').getBoundingClientRect();
    const items = [...document.querySelectorAll('[data-testid="toast-column"] [data-testid="toast"], [data-testid="toast-column"] [data-testid="notification"]')].map(el => el.getBoundingClientRect()).sort((a, b) => a.top - b.top);
    const under = (x, y) => { const hit = document.elementFromPoint(x, y); return !!hit && !!hit.closest(".messages"); };
    const gaps = [];
    for (let i = 1; i < items.length; i++) if (items[i].top - items[i - 1].bottom >= 2 && items[i].top < column.bottom) gaps.push(under(items[i].left + 20, (items[i].top + items[i - 1].bottom) / 2));
    return {
      inside: column.top >= messages.top - 1 && column.bottom <= messages.bottom + 1 && column.left >= messages.left - 1 && column.right <= messages.right + 1,
      column: [column.top, column.bottom].map(Math.round), messages: [messages.top, messages.bottom].map(Math.round),
      blank: items[0] && items[0].left - column.left > 30 ? under(column.left + 10, items[0].top + 10) : true,
      gaps,
    };
  }, view);
  assert.ok(result.inside, `${label}：提示列（${result.column}）应在消息区（${result.messages}）内`);
  assert.ok(result.blank, `${label}：提示列左侧的空白处应能点到消息区`);
  assert.ok(result.gaps.length > 0 && result.gaps.every(Boolean), `${label}：提示之间的空隙应能点到消息区（${JSON.stringify(result.gaps)}）`);
}

test("#43 提示浮在消息区之上：宽窗口和窄窗口下，很长的错误提示和需手动关闭的插件通知不改变会话视图的布局，不盖住待处理横幅、标题栏的按钮和“☰”", { timeout: 180_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page, fixture } = s;
  const conflicts = allowConflicts(page, [rejectedPrompt]);
  await page.setViewportSize({ width: 1400, height: 900 });
  await newSession(page, fixture);
  await send(page, "你好");
  await idle(s);
  const id = await chatId(page);
  const chat = '[data-testid="chat"]';
  plugin().addForm({ id: "deploy", title: FORM_TITLE, nodeId: "pane:session:" + id, fields: [{ id: "note", label: "说明", type: "text" }] });
  await byId(page, "node-pending-banner").filter({ hasText: FORM_TITLE }).waitFor();
  const before = await layout(page, chat);
  // 需手动关闭的插件通知（error 级，plugin-api.md“通知”），整个用例中一直显示。
  plugin().notify({ id: "sticky-error", level: "error", title: "插件后台报告的错误，需要手动关闭：" + "同步任务连续失败。".repeat(4) });
  await byId(page, "notification").filter({ hasText: "插件后台报告的错误" }).waitFor();

  // 宽窗口，侧栏打开。
  await errorToast(page);
  assert.deepEqual(await layout(page, chat), before, "提示出现前后，标题栏、横幅、消息区和输入框的位置和尺寸不变");
  await assertReachable(page, chat, "1400 宽");
  await assertFloating(page, chat, "1400 宽");
  await handle(page, chat);

  // 窄窗口，侧栏打开：工作区只有 520 像素宽，提示占满消息区的右侧。
  await page.setViewportSize({ width: 800, height: 800 });
  await errorToast(page);
  await assertReachable(page, chat, "800 宽");
  await assertFloating(page, chat, "800 宽");
  await handle(page, chat);

  // 更窄的窗口，侧栏收起。
  await page.locator(".sidebar-toggle").click();
  await page.setViewportSize({ width: 700, height: 800 });
  await errorToast(page);
  await assertReachable(page, chat, "700 宽");
  await assertFloating(page, chat, "700 宽");
  await handle(page, chat);
  await byId(page, "toast").first().locator('[aria-label="关闭"]').click();
  await byId(page, "notification").locator('[aria-label="关闭"]').click();
  await conflicts.verify();

  // 插件会话视图（800 宽，侧栏打开）：待处理横幅和标题栏的节点动作同样不被插件通知盖住。
  await page.locator(".sidebar-toggle").click();
  await page.setViewportSize({ width: 800, height: 800 });
  await page.locator('[data-node-id="uitest:session:a"]').first().click();
  await byId(page, "plugin-session").waitFor();
  plugin().addForm({ id: "plugin-deploy", title: FORM_TITLE, nodeId: "uitest:session:a", fields: [{ id: "note", label: "说明", type: "text" }] });
  const pluginView = '[data-testid="plugin-session"]';
  await page.locator(pluginView).locator('[data-testid="node-pending-banner"]').filter({ hasText: FORM_TITLE }).waitFor();
  const pluginBefore = await layout(page, pluginView);
  plugin().notify({ id: "sticky-error-2", level: "error", title: "插件后台报告的错误，需要手动关闭：" + "同步任务连续失败。".repeat(4) });
  plugin().notify({ id: "sticky-info", level: "info", title: "需要手动关闭的通知：" + "请稍后查看任务结果。".repeat(4), sticky: true });
  await until(async () => (await byId(page, "notification").count()) === 2);
  assert.deepEqual(await layout(page, pluginView), pluginBefore, "插件会话视图：通知出现前后布局不变");
  await assertReachable(page, pluginView, "插件会话 800 宽");
  await assertFloating(page, pluginView, "插件会话 800 宽");
  await handle(page, pluginView);
});

/**
 * 提示 el 在提示列的可见区内：提示不高于提示列时整条可见，否则至少上边可见；提示上部的中心取到的最上层元素是这条提示。
 */
async function assertVisible(page, locator, label) {
  const result = await locator.evaluate(el => {
    const r = el.getBoundingClientRect();
    const column = el.closest('[data-testid="toast-column"]');
    const c = column ? column.getBoundingClientRect() : { top: 0, bottom: innerHeight };
    const top = Math.max(c.top, 0); const bottom = Math.min(c.bottom, innerHeight);
    const whole = r.height <= bottom - top + 1;
    const shown = whole ? r.top >= top - 1 && r.bottom <= bottom + 1 : r.top >= top - 1 && r.top + 20 <= bottom;
    const y = Math.max(r.top, top) + Math.min(12, r.height / 2);
    const hit = document.elementFromPoint(r.left + r.width / 2, y);
    const cx = column ? column.getBoundingClientRect() : { left: 0, right: innerWidth };
    return { shown: shown && r.width >= 1, hit: !!hit && el.contains(hit), toast: [r.top, r.bottom].map(Math.round), column: [top, bottom].map(Math.round), x: [r.left, r.right, cx.left, cx.right].map(Math.round) };
  });
  assert.ok(result.shown, `${label}：提示（纵坐标 ${result.toast}）应在提示列的可见区（${result.column}）内，横坐标（提示、提示列）${result.x}`);
  assert.ok(result.hit, `${label}：提示（纵坐标 ${result.toast}）上部应能点中`);
}

test("#43 新提示可见（第一轮 P1-1）：提示列滚到底部后发送被拒，长通知之后到达的带“打开”的通知，都出现在提示列的可见区内", { timeout: 180_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page, fixture } = s;
  const conflicts = allowConflicts(page, [rejectedPrompt]);
  await page.setViewportSize({ width: 1200, height: 768 });
  await newSession(page, fixture);
  await send(page, "你好");
  await idle(s);
  const long = id => ({ id, level: "error", title: `插件后台报告的错误（${id}）`, body: "同步任务连续失败，请检查网络连接和服务状态。\n\n".repeat(4) + "详细信息：" + "超时。".repeat(40) });
  // 一条长通知之后到达的带“打开”的 info 通知（5 秒后自动消失），到达时就在可见区内。
  plugin().notify(long("first"));
  await byId(page, "notification").filter({ hasText: "（first）" }).waitFor();
  plugin().notify({ id: "open-me", level: "info", title: "任务甲有新的结果", nodeId: "uitest:session:a" });
  const info = byId(page, "notification").filter({ hasText: "任务甲有新的结果" });
  await info.waitFor();
  await assertVisible(page, info, "长通知之后的 info 通知");
  assert.equal(await info.getByRole("button", { name: "打开" }).count(), 1);

  // 再来几条长通知，使提示列需要滚动；滚到底部后发送被拒，新的错误提示仍在可见区内。
  for (const id of ["second", "third", "fourth", "fifth"]) plugin().notify(long(id));
  await until(async () => (await byId(page, "notification").filter({ hasText: "插件后台报告的错误" }).count()) === 5);
  // 提示列本身不拦截点击，鼠标停在提示上滚动滚轮时滚动的是提示列。
  const column = byId(page, "toast-column");
  const top = await byId(page, "notification").filter({ hasText: "（fifth）" }).boundingBox();
  await page.mouse.move(top.x + top.width / 2, top.y + 20);
  await page.mouse.wheel(0, 200);
  await until(async () => (await column.evaluate(el => el.scrollTop)) > 0);
  const scrolled = await column.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop > 0; });
  assert.ok(scrolled, "提示列内容超出高度，可以滚动");
  await page.mouse.move(5, 760);
  await page.route("**/api/sessions/*/control", route => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "rpcRejected", message: "测试用的发送被拒" }) }));
  await byId(page, "composer").fill("会被拒绝的消息");
  await byId(page, "composer").press("Escape");
  await byId(page, "composer").press("Enter");
  const rejected = page.locator('[data-testid="toast"].error').filter({ hasText: "测试用的发送被拒" });
  await rejected.waitFor();
  await assertVisible(page, rejected, "提示列滚到底部后的发送被拒");
  await page.waitForTimeout(1000);
  await assertVisible(page, rejected, "发送被拒 1 秒后");
  await page.unroute("**/api/sessions/*/control");
  await conflicts.verify();
});

test("#43 “停止”可以点中（第一轮 P1-2）：1000×400 下 4 条待处理横幅加一条带正文的通知、1000×600 下 7 条横幅时，“停止”在窗口内、不被盖住，横幅和标题栏的按钮也不被盖住", { timeout: 180_000 }, async t => {
  const running = { fallback: { segments: [{ type: "text", text: "运行中" }, { type: "hang" }] } };
  const s = await setup(t, running, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page, fixture } = s;
  await page.setViewportSize({ width: 1000, height: 400 });
  await newSession(page, fixture);
  await send(page, "开始一轮不会结束的运行");
  await byId(page, "stop").waitFor();
  const id = await chatId(page);
  const chat = '[data-testid="chat"]';
  const addForms = async (from, to) => {
    for (let i = from; i <= to; i++) plugin().addForm({ id: "f" + i, title: `待处理事项 ${i}`, nodeId: "pane:session:" + id, fields: [{ id: "note", label: "说明", type: "text" }] });
    await until(async () => (await byId(page, "node-pending-banner").count()) === to);
  };
  await addForms(1, 4);
  plugin().notify({ id: "sticky-info", level: "info", title: "需要手动关闭的通知", body: "任务已经排队，完成后会再通知。", sticky: true });
  await byId(page, "notification").filter({ hasText: "需要手动关闭的通知" }).waitFor();
  await assertActionsReachable(page, ["stop", "steer", "follow-up"], "1000×400，4 条横幅");
  await assertReachable(page, chat, "1000×400，4 条横幅", 1);

  await page.setViewportSize({ width: 1000, height: 600 });
  await addForms(5, 7);
  await assertActionsReachable(page, ["stop"], "1000×600，7 条横幅");
  await assertReachable(page, chat, "1000×600，7 条横幅", 1);
  // 不加 force 点击“停止”。
  await byId(page, "stop").click({ timeout: 5000 });
  await byId(page, "send").waitFor();
});

test("#43 已滚到底的聊天记录收到通知后仍停在底部（第一轮 P1-3）：消息区高度和最后一条消息的位置不变", { timeout: 180_000 }, async t => {
  const reply = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 行回复`).join("\n\n");
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: reply }] } }, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page, fixture } = s;
  await page.setViewportSize({ width: 1200, height: 768 });
  await newSession(page, fixture);
  await send(page, "第一条");
  await idle(s);
  await send(page, "第二条");
  await idle(s);
  const measure = () => page.evaluate(() => {
    const messages = document.querySelector('[data-testid="chat"] .messages');
    const item = messages && [...messages.querySelectorAll(".msg")].at(-1);
    if (!item) return null;
    const last = item.getBoundingClientRect();
    const box = messages.getBoundingClientRect();
    return { height: messages.clientHeight, scrollTop: Math.round(messages.scrollTop), atBottom: messages.scrollHeight - messages.scrollTop - messages.clientHeight < 2, last: [Math.round(last.top), Math.round(last.bottom)], bottom: Math.round(box.bottom) };
  });
  // 消息区重新渲染的瞬间可能没有消息，取到完整的一次再比较。
  let before;
  await until(async () => (before = await measure())?.atBottom);
  assert.ok(before.scrollTop > 0, "消息区可以滚动");
  plugin().notify({ id: "sticky-plain", level: "info", title: "需要手动关闭的通知，没有正文", sticky: true });
  await byId(page, "notification").filter({ hasText: "没有正文" }).waitFor();
  await page.waitForTimeout(300);
  let after;
  await until(async () => !!(after = await measure()));
  assert.equal(after.height, before.height, "消息区高度不变");
  assert.ok(after.atBottom, "消息区仍滚在底部");
  assert.deepEqual(after.last, before.last, "最后一条消息的位置不变");
  assert.ok(after.last[1] <= after.bottom + 1, `最后一条消息（底边 ${after.last[1]}）在消息区（底边 ${after.bottom}）内`);
});

test("#43 弹层读取失败：模型列表、会话信息、分叉选择和插件设置在弹层内显示错误和“重试”，超过提示的 8 秒仍可见，重试期间错误保留、按钮显示“正在重试…”，重试成功后列出内容", { timeout: 180_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { allowedErrors: [/status of 500/] }); if (!s) return;
  const { page, fixture } = s;
  await newSession(page, fixture);
  await send(page, "第一条消息");
  await idle(s);
  const failing = new Set();
  const failure = route => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal", message: "测试用的读取失败" }) });
  // held 中的查询类型先扣住，release() 后才放行，用于观察重试期间的显示。
  const held = new Map();
  const hold = type => { let release; const gate = new Promise(resolve => { release = resolve; }); held.set(type, gate); return () => { held.delete(type); release(); }; };
  await page.route("**/api/sessions/*/query", async route => {
    const type = route.request().postDataJSON()?.type;
    if (failing.has(type)) return failure(route);
    if (held.has(type)) await held.get(type);
    return route.continue();
  });
  /** 重试期间：错误和按钮仍在，按钮停用并显示“正在重试…”。 */
  const retrying = async (dialog, text) => {
    const error = byId(page, dialog).locator('[data-testid="load-error"]').filter({ hasText: text });
    const retry = byId(page, dialog).locator('[data-testid="load-retry"]');
    await until(async () => (await retry.textContent()) === "正在重试…");
    assert.equal(await error.count(), 1, `${text}：重试期间错误仍在`);
    assert.ok(await retry.isDisabled(), `${text}：重试期间按钮停用`);
  };
  /** 弹层 testid 内显示指定的错误和“重试”，等 10 秒以上（超过提示的 8 秒）后仍在。 */
  const stays = async (dialog, text) => {
    const error = byId(page, dialog).locator('[data-testid="load-error"]').filter({ hasText: text });
    await error.waitFor();
    assert.match(await error.textContent(), /测试用的读取失败/);
    await page.waitForTimeout(10_500);
    assert.equal(await error.count(), 1, `${text}：10 秒后错误仍在弹层内`);
    assert.ok(await byId(page, dialog).locator('[data-testid="load-retry"]').isVisible(), `${text}：“重试”仍可用`);
  };

  // 模型列表：失败时不显示成空列表，重试成功后列出模型。
  failing.add("models");
  await byId(page, "model-button").click();
  await stays("model-picker", "读取模型列表失败");
  assert.equal(await byId(page, "model-picker").locator(".option").count(), 0);
  failing.delete("models");
  const release = hold("models");
  await byId(page, "model-picker").locator('[data-testid="load-retry"]').click();
  await retrying("model-picker", "读取模型列表失败");
  assert.equal(await byId(page, "model-picker").getByText("加载中…").count(), 0, "重试期间不显示“加载中…”");
  release();
  await until(async () => (await byId(page, "model-picker").locator(".option").count()) > 0);
  assert.equal(await byId(page, "model-picker").locator('[data-testid="load-error"]').count(), 0);
  await page.keyboard.press("Escape");
  await byId(page, "model-picker").waitFor({ state: "detached" });

  // 会话信息：state 查询失败，重试成功后显示模型。
  failing.add("state");
  await byId(page, "usage").click();
  await stays("session-info", "读取会话信息失败");
  failing.delete("state");
  await byId(page, "session-info").locator('[data-testid="load-retry"]').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="session-info"]')?.textContent.includes("Tokens"));
  assert.equal(await byId(page, "session-info").locator('[data-testid="load-error"]').count(), 0);
  assert.doesNotMatch(await byId(page, "session-info").locator("tr").filter({ hasText: "模型" }).first().textContent(), /—/);
  await page.keyboard.press("Escape");
  await byId(page, "session-info").waitFor({ state: "detached" });

  // 分叉选择：失败时不显示“没有可分叉的用户消息”，重试成功后列出用户消息。
  failing.add("forkPoints");
  await byId(page, "composer").fill("/fork");
  await byId(page, "composer").press("Escape");
  await byId(page, "composer").press("Enter");
  await stays("fork-picker", "读取可分叉的消息失败");
  assert.equal(await byId(page, "fork-picker").getByText("没有可分叉的用户消息").count(), 0);
  failing.delete("forkPoints");
  await byId(page, "fork-picker").locator('[data-testid="load-retry"]').click();
  await byId(page, "fork-picker").locator(".option").filter({ hasText: "第一条消息" }).waitFor();
  await page.keyboard.press("Escape");
  await byId(page, "fork-picker").waitFor({ state: "detached" });

  // 设置：来源已移除的横幅读取失败时显示错误，不显示成“没有这类横幅”。
  await page.route("**/api/banners/removable", failure);
  await byId(page, "open-settings").click();
  await stays("settings", "读取来源已移除的横幅失败");
  // 重试期间插件一节（没有已配置的插件）仍显示错误，不消失。
  await page.unroute("**/api/banners/removable");
  let releaseBanners;
  const bannersGate = new Promise(resolve => { releaseBanners = resolve; });
  await page.route("**/api/banners/removable", async route => { await bannersGate; await route.continue(); });
  await byId(page, "settings").locator('[data-testid="load-retry"]').click();
  await retrying("settings", "读取来源已移除的横幅失败");
  releaseBanners();
  await until(async () => (await byId(page, "settings").locator('[data-testid="load-error"]').count()) === 0);
  await page.unroute("**/api/banners/removable");
});

test("#43 弹窗内操作失败：切换模型被拒、持久表单的“查询结果”没有成功时，错误显示在弹窗内，超过提示的 8 秒仍可见；关闭弹窗再打开时不带回上次的错误（第一轮 P2-4）", { timeout: 180_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }), allowedErrors: [/status of 403/] }); if (!s) return;
  const { page, fixture } = s;
  const conflicts = allowConflicts(page, [rejectedModel]);
  await newSession(page, fixture);
  await send(page, "你好");
  await idle(s);

  // 切换模型被拒：提示列在遮罩之下，弹层内显示错误，弹层不关；之后切换成功时关闭。
  await page.route("**/api/sessions/*/control", route => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "rpcRejected", message: "测试用的切换失败" }) }));
  await byId(page, "model-button").click();
  const option = byId(page, "model-picker").locator(".option").first();
  await option.click();
  const actionError = byId(page, "model-picker").locator('[data-testid="action-error"]').filter({ hasText: "测试用的切换失败" });
  await actionError.waitFor();
  await page.waitForTimeout(10_500);
  assert.equal(await actionError.count(), 1, "10 秒后错误仍在弹层内");
  await page.unroute("**/api/sessions/*/control");
  await option.click();
  await byId(page, "model-picker").waitFor({ state: "detached" });
  await conflicts.verify();

  // 持久表单的“查询结果”被拒（如重连期间的 403）：这次查询没有成功，弹窗不关，错误显示在弹窗内；之后查到已处理时关闭。
  plugin().addForm({ id: "slow", title: "提问：处理中的事项", pending: true, fields: [{ id: "x", label: "答复", type: "text" }] });
  await byId(page, "pending-item").filter({ hasText: "处理中的事项" }).click();
  await byId(page, "form-dialog").locator("input").fill("好");
  await byId(page, "form-submit").click();
  await byId(page, "form-dialog").waitFor({ state: "detached" });
  await byId(page, "pending-item").filter({ hasText: "等待处理" }).click();
  await byId(page, "form-busy").filter({ hasText: "等待处理" }).waitFor();
  await page.route("**/api/plugins/uitest/forms/slow", route => route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "invalidOrigin", message: "测试用的请求来源无效" }) }));
  await byId(page, "form-query").click();
  const queryError = byId(page, "form-dialog").locator('[data-testid="form-query-error"]').filter({ hasText: "这次查询没有成功" });
  await queryError.waitFor();
  await page.waitForTimeout(10_500);
  assert.equal(await queryError.count(), 1, "10 秒后错误仍在弹窗内");
  assert.equal(await byId(page, "form-busy").filter({ hasText: "等待处理" }).count(), 1);
  // 点“稍后处理”关闭弹窗，再打开同一事项：还没有查询，不显示上一次的错误。
  await byId(page, "form-later").click();
  await byId(page, "form-dialog").waitFor({ state: "detached" });
  await byId(page, "pending-item").filter({ hasText: "等待处理" }).click();
  await byId(page, "form-busy").filter({ hasText: "等待处理" }).waitFor();
  assert.equal(await byId(page, "form-dialog").locator('[data-testid="form-query-error"]').count(), 0, "重新打开的弹窗不带回上一次查询的错误");
  await page.unroute("**/api/plugins/uitest/forms/slow");
  plugin().finishPending({ status: "accepted", message: "答复已处理" });
  await byId(page, "form-query").click();
  await byId(page, "form-dialog").waitFor({ state: "detached" });
});

/** 输入框操作栏的按钮在视口内，按钮中心的最上层元素是按钮本身或其后代。 */
async function assertActionsReachable(page, ids, label) {
  const result = await page.evaluate(ids => ids.map(id => {
    const button = document.querySelector(`[data-testid="${id}"]`);
    if (!button) return { id, missing: true };
    const r = button.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { id, inside: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth, reachable: !!hit && (hit === button || button.contains(hit)), at: [Math.round(r.top), Math.round(r.bottom)], viewport: innerHeight };
  }), ids);
  for (const b of result) {
    assert.ok(!b.missing, `${label}：没有找到按钮 ${b.id}`);
    assert.ok(b.inside, `${label}：按钮 ${b.id}（纵坐标 ${b.at}）超出视口（高 ${b.viewport}）`);
    assert.ok(b.reachable, `${label}：按钮 ${b.id}（纵坐标 ${b.at}）的中心被别的元素盖住`);
  }
}

test("#43 长草稿加多条通知：输入框的“停止”“追加”“排队”和“发送”始终在窗口内、可以点中", { timeout: 180_000 }, async t => {
  const running = { fallback: { segments: [{ type: "text", text: "运行中" }, { type: "hang" }] } };
  const s = await setup(t, running, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page, fixture } = s;
  await page.setViewportSize({ width: 1200, height: 768 });
  await newSession(page, fixture);
  await send(page, "开始一轮不会结束的运行");
  await byId(page, "stop").waitFor();
  for (const id of ["first", "second"]) {
    plugin().notify({ id: "long-" + id, level: "error", title: `插件后台报告的错误（${id}）`, body: "同步任务连续失败，请检查网络连接和服务状态。\n\n".repeat(4) + "详细信息：" + "超时。".repeat(20) });
  }
  await until(async () => (await byId(page, "notification").count()) >= 2);
  await byId(page, "composer").fill(Array.from({ length: 25 }, (_, i) => `第 ${i + 1} 行草稿`).join("\n"));
  await byId(page, "composer").press("Escape");
  await assertActionsReachable(page, ["stop", "steer", "follow-up"], "运行中");
  // 不加 force 点击“停止”：按钮可以点中，运行停止后出现“发送”。
  await byId(page, "stop").click({ timeout: 5000 });
  await byId(page, "send").waitFor();
  await idle(s);
  await assertActionsReachable(page, ["send"], "停止后");
  assert.match(await byId(page, "composer").innerText(), /第 25 行草稿/, "草稿还在输入框中");
});

// 第二轮审查的复现。

/** 让下一次发送被服务端拒绝（409 rpcRejected，提示文字为 message），等提示出现后撤掉拦截。 */
async function rejectOnce(page, message) {
  await page.route("**/api/sessions/*/control", route => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "rpcRejected", message }) }));
  await byId(page, "composer").fill("会被拒绝的消息");
  await byId(page, "composer").press("Escape");
  await byId(page, "composer").press("Enter");
  await page.locator('[data-testid="toast"].error').filter({ hasText: message }).first().waitFor();
  await until(async () => page.evaluate(() => !document.querySelector('[data-testid="composer"]')?.hasAttribute("aria-busy")));
  await page.unroute("**/api/sessions/*/control");
}

test("#43 窄窗口侧栏展开（第二轮 P1）：700×700 下没有打开会话和打开会话后，普通错误和带“打开”的通知都可见、可点，不被侧栏盖住", { timeout: 180_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page, fixture } = s;
  const conflicts = allowConflicts(page, [rejectedPrompt]);
  await page.setViewportSize({ width: 700, height: 700 });
  await byId(page, "sidebar").waitFor();
  assert.ok(await page.evaluate(() => !document.querySelector(".layout").classList.contains("no-sidebar")), "侧栏默认展开");
  // 插件树出现后页面才收到插件的推送，再发通知。
  await page.locator('[data-node-id="uitest:session:a"]').first().waitFor();
  // 没有打开会话：带“打开”的 sticky 通知。
  plugin().notify({ id: "narrow-open", level: "info", title: "任务甲有新的结果", nodeId: "uitest:session:a", sticky: true });
  const note = byId(page, "notification").filter({ hasText: "任务甲有新的结果" });
  await note.waitFor({ state: "attached" });
  await assertVisible(page, note, "没有打开会话");
  const width = await note.evaluate(el => el.getBoundingClientRect().width);
  assert.ok(width >= 200, `通知宽 ${width}，应不小于 200`);
  const open = note.getByRole("button", { name: "打开" });
  const hit = await open.evaluate(el => { const r = el.getBoundingClientRect(); const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!h && el.contains(h); });
  assert.ok(hit, "“打开”的中心取到按钮本身");
  await note.locator('[aria-label="关闭"]').click();

  // 打开会话后（侧栏仍展开）：发送被拒的普通错误提示可见。
  await newSession(page, fixture);
  if (await page.evaluate(() => document.querySelector(".layout").classList.contains("no-sidebar"))) await page.locator(".sidebar-toggle").click();
  await rejectOnce(page, "测试用的窄窗口发送被拒");
  await assertVisible(page, page.locator('[data-testid="toast"].error').filter({ hasText: "测试用的窄窗口发送被拒" }), "打开会话后");
  await conflicts.verify();
});

test("#43 两条长标题横幅加长草稿（第二轮 P2）：1000×400、运行中的主会话，通知不盖住“处理”，“停止”可以点中", { timeout: 180_000 }, async t => {
  const running = { fallback: { segments: [{ type: "text", text: "运行中" }, { type: "hang" }] } };
  const s = await setup(t, running, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page, fixture } = s;
  await page.setViewportSize({ width: 1000, height: 400 });
  await newSession(page, fixture);
  await send(page, "开始一轮不会结束的运行");
  await byId(page, "stop").waitFor();
  const id = await chatId(page);
  for (const n of [1, 2]) plugin().addForm({ id: "long" + n, title: FORM_TITLE + n, nodeId: "pane:session:" + id, fields: [{ id: "note", label: "说明", type: "text" }] });
  await until(async () => (await byId(page, "node-pending-banner").count()) === 2);
  await byId(page, "composer").fill(Array.from({ length: 10 }, (_, i) => `第 ${i + 1} 行草稿`).join("\n"));
  await byId(page, "composer").press("Escape");
  plugin().notify({ id: "sticky-plain", level: "info", title: "需要手动关闭的通知", sticky: true });
  await byId(page, "notification").filter({ hasText: "需要手动关闭的通知" }).waitFor();
  await assertReachable(page, '[data-testid="chat"]', "两条横幅加长草稿", 1);
  await assertActionsReachable(page, ["stop"], "两条横幅加长草稿");
  await page.locator('[data-testid="node-pending-banner"]').nth(1).getByRole("button", { name: "处理" }).click({ timeout: 5000 });
  await byId(page, "form-dialog").waitFor();
});

test("#43 弹窗打开时（第二轮 P2）：被遮罩盖住的通知不进入键盘焦点顺序，Tab 不会走到通知里的按钮", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page, fixture } = s;
  await page.setViewportSize({ width: 800, height: 400 });
  await newSession(page, fixture);
  await send(page, "你好");
  await idle(s);
  await byId(page, "model-button").click();
  await byId(page, "model-picker").waitFor();
  plugin().notify({ id: "behind-modal", level: "info", title: "任务甲有新的结果", nodeId: "uitest:session:a", sticky: true });
  await byId(page, "notification").filter({ hasText: "任务甲有新的结果" }).waitFor();
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press("Tab");
    const inToasts = await page.evaluate(() => !!document.activeElement?.closest('[data-testid="toast-column"]'));
    assert.ok(!inToasts, `第 ${i + 1} 次 Tab 后焦点在被遮住的通知里`);
  }
  await page.keyboard.press("Escape");
  await byId(page, "model-picker").waitFor({ state: "detached" });
  // 弹窗关闭后通知恢复可以操作。
  await byId(page, "notification").getByRole("button", { name: "打开" }).click({ timeout: 5000 });
});

test("#43 长连续文字的通知（第二轮 P2）：提示列不横向滚动，之后到达的提示在可见区内", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page, fixture } = s;
  await page.setViewportSize({ width: 1000, height: 650 });
  await newSession(page, fixture);
  plugin().notify({ id: "long-name", level: "info", sticky: true, title: "构建产物 " + "release_candidate_build_artifact_".repeat(6) + "x86_64.tar.gz" });
  const long = byId(page, "notification").filter({ hasText: "构建产物" });
  await long.waitFor();
  const box = await long.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 10);
  await page.mouse.wheel(600, 0);
  await page.waitForTimeout(300);
  const column = byId(page, "toast-column");
  const sizes = await column.evaluate(el => { el.scrollLeft = 1000; return { left: el.scrollLeft, scroll: el.scrollWidth, client: el.clientWidth }; });
  assert.equal(sizes.left, 0, "提示列不能横向滚动");
  assert.ok(sizes.scroll <= sizes.client + 1, `提示列没有横向溢出（${sizes.scroll} > ${sizes.client}）`);
  await assertVisible(page, long, "长连续文字的通知");
  await page.mouse.move(5, 640);
  plugin().notify({ id: "after-long", level: "info", title: "之后到达的通知" });
  const after = byId(page, "notification").filter({ hasText: "之后到达的通知" });
  await after.waitFor();
  await assertVisible(page, after, "之后到达的通知");
});

test("#43 鼠标先停在提示出现的位置（第二轮 P2）：插件通知和普通错误提示都暂停计时，移开后才消失", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page, fixture } = s;
  const conflicts = allowConflicts(page, [rejectedPrompt]);
  await page.setViewportSize({ width: 1200, height: 768 });
  await newSession(page, fixture);
  await send(page, "你好");
  await idle(s);
  const column = await byId(page, "toast-column").boundingBox();
  const spot = { x: column.x + column.width - 150, y: column.y + 14 };
  await page.mouse.move(spot.x, spot.y);
  plugin().notify({ id: "under-mouse", level: "info", title: "出现在鼠标下的通知" });
  const note = byId(page, "notification").filter({ hasText: "出现在鼠标下的通知" });
  await note.waitFor();
  await page.waitForTimeout(7000);
  assert.equal(await note.count(), 1, "鼠标停在通知上，超过 5 秒仍在");
  await page.mouse.move(5, 760);
  await note.waitFor({ state: "detached", timeout: 10_000 });

  await page.mouse.move(spot.x, spot.y);
  await rejectOnce(page, "出现在鼠标下的错误");
  const error = page.locator('[data-testid="toast"].error').filter({ hasText: "出现在鼠标下的错误" });
  await page.waitForTimeout(10_000);
  assert.equal(await error.count(), 1, "鼠标停在错误提示上，超过 8 秒仍在");
  await page.mouse.move(5, 760);
  await error.waitFor({ state: "detached", timeout: 12_000 });
  await conflicts.verify();
});

test("#43 窄窗口没有打开会话（第二轮 P2）：侧栏收起时通知不盖住“☰”", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page } = s;
  // 先在宽窗口收起侧栏再缩窄：窄窗口下展开的侧栏浮层盖住“☰”（main 也是这样），收起要在宽窗口里点。
  await byId(page, "sidebar").waitFor();
  if (!await page.evaluate(() => document.querySelector(".layout").classList.contains("no-sidebar"))) await page.locator(".sidebar-toggle").click();
  await page.setViewportSize({ width: 400, height: 620 });
  // 插件树出现后页面才收到插件的推送，再发通知。
  await page.locator('[data-node-id="uitest:session:a"]').first().waitFor({ state: "attached" });
  plugin().notify({ id: "short", level: "info", title: "短通知", sticky: true });
  const note = byId(page, "notification").filter({ hasText: "短通知" });
  await note.waitFor();
  const result = await page.evaluate(() => {
    const toggle = document.querySelector(".sidebar-toggle"); const r = toggle.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && (hit === toggle || toggle.contains(hit));
  });
  assert.ok(result, "“☰”的中心取到按钮本身");
  await assertVisible(page, note, "短通知");
  await page.locator(".sidebar-toggle").click({ timeout: 5000 });
  await until(async () => page.evaluate(() => !document.querySelector(".layout").classList.contains("no-sidebar")));
});

test("#43 提示的键盘顺序（第二轮 P3）：DOM 顺序与显示顺序一致，最新的一条在最前，Tab 先到最新的一条", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page, fixture } = s;
  await page.setViewportSize({ width: 1000, height: 600 });
  await newSession(page, fixture);
  for (const n of [1, 2, 3]) {
    plugin().notify({ id: "n" + n, level: "info", title: `第 ${n} 条通知`, nodeId: "uitest:session:a", sticky: true });
    await byId(page, "notification").filter({ hasText: `第 ${n} 条通知` }).waitFor();
  }
  const order = await page.evaluate(() => {
    const items = [...document.querySelectorAll('[data-testid="toast-column"] [data-testid="notification"]')];
    return { dom: items.map(el => el.querySelector(".toast-title").textContent), visual: [...items].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map(el => el.querySelector(".toast-title").textContent) };
  });
  assert.deepEqual(order.dom, ["第 3 条通知", "第 2 条通知", "第 1 条通知"], "DOM 顺序最新在前");
  assert.deepEqual(order.visual, order.dom, "显示顺序与 DOM 顺序一致");
  // 从提示列之前最后一个可聚焦的元素按 Tab，焦点进入最新的一条。
  await byId(page, "composer").focus();
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press("Tab");
    const inToasts = await page.evaluate(() => document.activeElement?.closest('[data-testid="notification"]')?.querySelector(".toast-title")?.textContent ?? null);
    if (inToasts) { assert.equal(inToasts, "第 3 条通知", "Tab 先到最新的一条"); return; }
  }
  assert.fail("Tab 没有进入提示列");
});

// 第三轮审查的复现。第四轮换了做法：提示列的层级在所有交互浮层之下，位置只跟消息区走、不看侧栏，
// 计时只在鼠标停在提示上、焦点在提示里、页面在后台和弹窗打开时暂停，不检查遮挡；读屏播报由独立的播报区负责。

/** 元素中心的最上层元素是它本身或其后代。 */
const hitsSelf = locator => locator.evaluate(el => {
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return !!hit && (hit === el || el.contains(hit));
});

test("#43 窄窗口侧栏展开（第三轮 1）：400×620 下侧栏浮层在提示之上，提示和侧栏相交时侧栏顶栏的按钮和待处理条目仍能点中", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page } = s;
  await page.setViewportSize({ width: 400, height: 620 });
  await byId(page, "sidebar").waitFor();
  assert.ok(await page.evaluate(() => !document.querySelector(".layout").classList.contains("no-sidebar")), "侧栏默认展开");
  // 插件树出现后页面才收到插件的推送，再发表单和通知。
  await page.locator('[data-node-id="uitest:session:a"]').first().waitFor({ state: "attached" });
  plugin().addForm({ id: "narrow-pending", title: "待处理的事项", fields: [{ id: "note", label: "说明", type: "text" }] });
  await byId(page, "pending-item").filter({ hasText: "待处理的事项" }).waitFor();
  plugin().notify({ id: "narrow-sticky", level: "error", title: "插件后台报告的错误，需要手动关闭：" + "同步任务连续失败。".repeat(4), body: "详细信息：" + "超时。".repeat(40) });
  const note = byId(page, "notification").filter({ hasText: "插件后台报告的错误" });
  await note.waitFor({ state: "attached" });
  const overlap = await page.evaluate(() => {
    const a = document.querySelector('[data-testid="notification"]').getBoundingClientRect();
    const b = document.querySelector('[data-testid="sidebar"]').getBoundingClientRect();
    return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  });
  assert.ok(overlap, "通知和侧栏浮层相交（用例前提）");
  for (const id of ["add-menu-btn", "refresh-tree", "open-settings", "new-session", "pending-item"]) {
    assert.ok(await hitsSelf(byId(page, id).first()), `侧栏的 ${id} 中心取到它本身`);
  }
  // 正常点击（不加 force）待处理条目打开表单弹窗。
  await byId(page, "pending-item").filter({ hasText: "待处理的事项" }).click({ timeout: 5000 });
  await byId(page, "form-dialog").waitFor();
});

test("#43 斜杠补全（第三轮 2）：补全列表保持原来的层级，在窄窗口的侧栏浮层之下、提示之上", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page, fixture } = s;
  await page.setViewportSize({ width: 700, height: 450 });
  await newSession(page, fixture);
  await send(page, "你好");
  await idle(s);
  if (await page.evaluate(() => document.querySelector(".layout").classList.contains("no-sidebar"))) await page.locator(".sidebar-toggle").click();
  await until(async () => page.evaluate(() => !document.querySelector(".layout").classList.contains("no-sidebar")));
  plugin().notify({ id: "under-completion", level: "info", title: "任务甲有新的结果", body: "完成了三个步骤。", nodeId: "uitest:session:a", sticky: true });
  const note = byId(page, "notification").filter({ hasText: "任务甲有新的结果" });
  await note.waitFor();
  await byId(page, "composer").fill("/");
  await byId(page, "completion").waitFor();
  const result = await page.evaluate(() => {
    const list = document.querySelector('[data-testid="completion"]').getBoundingClientRect();
    const sidebar = document.querySelector('[data-testid="sidebar"]').getBoundingClientRect();
    const inside = (x, y, r) => x > r.left && x < r.right && y > r.top && y < r.bottom;
    // 侧栏里中心落在补全列表范围内的按钮和会话树节点：最上层是侧栏。
    const targets = [...document.querySelectorAll('[data-testid="sidebar"] button, [data-testid="sidebar"] [data-node-id]')].map(el => {
      const r = el.getBoundingClientRect();
      return { el, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }).filter(p => p.x < sidebar.right && inside(p.x, p.y, list));
    const sidebarWins = targets.map(p => { const hit = document.elementFromPoint(p.x, p.y); return !!hit?.closest('[data-testid="sidebar"]'); });
    // 提示和补全列表相交处，最上层是补全列表。
    const toast = document.querySelector('[data-testid="notification"]').getBoundingClientRect();
    const left = Math.max(toast.left, list.left, sidebar.right), right = Math.min(toast.right, list.right);
    const top = Math.max(toast.top, list.top), bottom = Math.min(toast.bottom, list.bottom);
    const shared = right > left && bottom > top;
    const hit = shared ? document.elementFromPoint((left + right) / 2, (top + bottom) / 2) : null;
    return { targets: targets.length, sidebarWins, shared, completionOnTop: !!hit?.closest('[data-testid="completion"]') };
  });
  assert.ok(result.targets > 0, "侧栏中有按钮或节点落在补全列表的范围内（用例前提）");
  assert.ok(result.sidebarWins.every(Boolean), `侧栏的按钮和节点不被补全列表盖住：${JSON.stringify(result.sidebarWins)}`);
  assert.ok(result.shared, "提示和补全列表相交（用例前提）");
  assert.ok(result.completionOnTop, "补全列表在提示之上");
});

test("#43 消息区很矮（第三轮 3）：1000×400、两条横幅加 10 行草稿时，提示列不越出消息区，限时通知按时消失", { timeout: 120_000 }, async t => {
  const running = { fallback: { segments: [{ type: "text", text: "运行中" }, { type: "hang" }] } };
  const s = await setup(t, running, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page, fixture } = s;
  await page.setViewportSize({ width: 1000, height: 400 });
  await newSession(page, fixture);
  await send(page, "开始一轮不会结束的运行");
  await byId(page, "stop").waitFor();
  const id = await chatId(page);
  for (const n of [1, 2]) plugin().addForm({ id: "short" + n, title: FORM_TITLE + n, nodeId: "pane:session:" + id, fields: [{ id: "note", label: "说明", type: "text" }] });
  await until(async () => (await byId(page, "node-pending-banner").count()) === 2);
  await byId(page, "composer").fill(Array.from({ length: 10 }, (_, i) => `第 ${i + 1} 行草稿`).join("\n"));
  await byId(page, "composer").press("Escape");
  await page.mouse.move(5, 395);
  plugin().notify({ id: "short-info", level: "info", title: "任务甲有新的结果", body: "完成了三个步骤，请查看。", nodeId: "uitest:session:a" });
  const note = byId(page, "notification").filter({ hasText: "任务甲有新的结果" });
  await note.waitFor({ state: "attached" });
  const shown = Date.now();
  const box = await page.evaluate(() => {
    const m = document.querySelector('[data-testid="chat"] .messages').getBoundingClientRect();
    const c = document.querySelector('[data-testid="toast-column"]').getBoundingClientRect();
    return { messages: [m.top, m.bottom].map(Math.round), column: [c.top, c.bottom].map(Math.round) };
  });
  assert.ok(box.column[0] >= box.messages[0] - 1 && box.column[1] <= box.messages[1] + 1, `提示列（${box.column}）在消息区（${box.messages}）内`);
  await note.waitFor({ state: "detached", timeout: 9000 });
  const elapsed = Date.now() - shown;
  assert.ok(elapsed >= 4000, `约 5 秒后消失，实际 ${elapsed} 毫秒`);
  await assertActionsReachable(page, ["stop"], "消息区很矮");
});

test("#43 计时暂停（第三轮 4）：页面在后台时、焦点在提示里时不计时，回到前台、焦点离开后按剩余时间消失", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page, fixture } = s;
  await page.setViewportSize({ width: 1200, height: 768 });
  await newSession(page, fixture);
  await send(page, "你好");
  await idle(s);
  await page.mouse.move(5, 760);
  // 模拟切到别的标签页：document.hidden 为 true 并发出 visibilitychange。
  const visibility = hidden => page.evaluate(hidden => {
    if (hidden) {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    } else { delete document.hidden; delete document.visibilityState; }
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  plugin().notify({ id: "background", level: "info", title: "后台期间到达的通知" });
  const background = byId(page, "notification").filter({ hasText: "后台期间到达的通知" });
  await background.waitFor({ state: "attached" });
  await visibility(true);
  await page.waitForTimeout(6500);
  assert.equal(await background.count(), 1, "页面在后台时超过 5 秒仍在");
  await visibility(false);
  await background.waitFor({ state: "detached", timeout: 9000 });

  plugin().notify({ id: "focused", level: "info", title: "焦点停留的通知", nodeId: "uitest:session:a" });
  const focused = byId(page, "notification").filter({ hasText: "焦点停留的通知" });
  await focused.waitFor();
  // 记下焦点的进出，失败时输出。
  await page.evaluate(() => {
    window.__focusLog = [];
    const name = el => el ? (el.textContent || el.tagName).slice(0, 12) : "null";
    document.addEventListener("focusin", e => window.__focusLog.push("in:" + name(e.target)), true);
    document.addEventListener("focusout", e => window.__focusLog.push("out:" + name(e.target) + "→" + name(e.relatedTarget)), true);
  });
  await focused.getByRole("button", { name: "打开" }).focus();
  assert.ok(await focused.evaluate(el => el.contains(document.activeElement)), "焦点在通知的“打开”上");
  await page.waitForTimeout(6500);
  assert.equal(await focused.count(), 1, `焦点在通知里时超过 5 秒仍在（焦点记录 ${JSON.stringify(await page.evaluate(() => window.__focusLog))}）`);
  await page.evaluate(() => document.activeElement?.blur());
  const left = Date.now();
  await focused.waitFor({ state: "detached", timeout: 9000 });
  assert.ok(Date.now() - left >= 500, "焦点离开后才继续计时");
});

test("#43 动作按钮（第三轮 5）：400 宽的窗口里，带“打开”和多个动作的通知，每个按钮都完整显示、能点中", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page } = s;
  // 侧栏收起（展开时窄窗口的侧栏浮层盖在提示之上）。
  await byId(page, "sidebar").waitFor();
  if (!await page.evaluate(() => document.querySelector(".layout").classList.contains("no-sidebar"))) await page.locator(".sidebar-toggle").click();
  await page.setViewportSize({ width: 400, height: 620 });
  await page.locator('[data-node-id="uitest:session:a"]').first().waitFor({ state: "attached" });
  plugin().notify({ id: "many-actions", level: "info", title: "任务甲需要处理", nodeId: "uitest:session:a", sticky: true,
    actions: ["uitest.retry", "uitest.steer", "uitest.note", "uitest.extra1", "uitest.extra2", "uitest.ping"] });
  const note = byId(page, "notification").filter({ hasText: "任务甲需要处理" });
  await note.waitFor();
  const buttons = await note.evaluate(el => {
    const box = el.getBoundingClientRect();
    return [...el.querySelectorAll(".toast-actions button")].map(b => {
      const r = b.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { text: b.textContent, whole: r.left >= box.left - 1 && r.right <= box.right + 1 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1 && r.left >= 0 && r.right <= innerWidth, hit: !!hit && (hit === b || b.contains(hit)) };
    });
  });
  assert.equal(buttons.length, 7, "“打开”和 6 个动作");
  for (const b of buttons) {
    assert.ok(b.whole, `按钮“${b.text}”整个在通知和窗口内`);
    assert.ok(b.hit, `按钮“${b.text}”的中心取到按钮本身`);
  }
  await note.getByRole("button", { name: "附加二" }).click({ timeout: 5000 });
});

test("#43 加载更早的消息（第三轮 6）：有需手动关闭的通知时，不关提示也能点“加载更早的消息”", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page } = s;
  await page.setViewportSize({ width: 1000, height: 600 });
  await byId(page, "sidebar").waitFor();
  assert.ok(await page.evaluate(() => !document.querySelector(".layout").classList.contains("no-sidebar")), "侧栏展开");
  await page.locator('[data-node-id="uitest:session:a"]').first().waitFor({ state: "attached" });
  plugin().branch("h", ["更早的消息"], ["当前的消息"]);
  plugin().upsert({ id: "uitest:session:h", source: "uitest", kind: "session", parentId: "uitest:group:tasks", title: "有历史的任务", status: "running",
    availability: "online", hasChildren: false, sortKey: "1h", revision: 0, capabilities: ["open", "subscribe"], sessionRef: { source: "uitest", id: "h" } });
  await page.locator('[data-node-id="uitest:session:h"]').first().click();
  await page.getByText("当前的消息", { exact: true }).waitFor();
  await until(() => plugin().listening("h") === 1);
  plugin().notify({ id: "sticky-older", level: "error", title: "插件后台报告的错误，需要手动关闭：" + "同步任务连续失败。".repeat(4), body: "详细信息：" + "超时。".repeat(20) });
  await byId(page, "notification").filter({ hasText: "插件后台报告的错误" }).waitFor();
  const older = page.getByRole("button", { name: "加载更早的消息" });
  assert.ok(await hitsSelf(older), "“加载更早的消息”的中心取到按钮本身");
  await older.click({ timeout: 5000 });
  await page.getByText("更早的消息", { exact: true }).waitFor();
  assert.equal(await byId(page, "notification").count(), 1, "通知仍在");
});

test("#43 读屏播报（第三轮 7）：弹窗打开期间到达的提示由独立的播报区播出，每条只加入一次，消失后不留文字；弹窗期间不计时", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page, fixture } = s;
  await page.setViewportSize({ width: 800, height: 400 });
  await newSession(page, fixture);
  await send(page, "你好");
  await idle(s);
  await page.mouse.move(5, 395);
  // 记下播报区每次新增的行。
  await page.evaluate(() => {
    const region = document.querySelector('[data-testid="toast-announcer"]');
    window.__spoken = [];
    new MutationObserver(records => {
      for (const r of records) for (const n of r.addedNodes) window.__spoken.push(n.textContent);
      for (const r of records) if (r.type === "characterData") window.__spoken.push("改写：" + r.target.textContent);
    }).observe(region, { childList: true, subtree: true, characterData: true });
  });
  plugin().notify({ id: "before-modal", level: "info", title: "弹窗之前的通知", sticky: true });
  await byId(page, "notification").filter({ hasText: "弹窗之前的通知" }).waitFor();
  await byId(page, "model-button").click();
  await byId(page, "model-picker").waitFor();
  plugin().notify({ id: "during-modal", level: "info", title: "弹窗期间到达的通知" });
  const during = byId(page, "notification").filter({ hasText: "弹窗期间到达的通知" });
  await during.waitFor({ state: "attached" });
  const region = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="toast-announcer"]');
    return { text: el.textContent, inert: !!el.closest("[inert]"), role: el.getAttribute("role"), live: el.getAttribute("aria-live"), columnInert: !!document.querySelector('[data-testid="toast-column"]').closest("[inert]") };
  });
  assert.ok(region.text.includes("弹窗期间到达的通知"), "播报区有弹窗期间到达的通知");
  assert.ok(!region.inert, "播报区不在 inert 之内");
  assert.equal(region.role, "status"); assert.equal(region.live, "polite");
  assert.ok(region.columnInert, "提示列在弹窗期间是 inert");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Accessibility.enable");
  const { nodes } = await cdp.send("Accessibility.getFullAXTree");
  const spoken = nodes.filter(n => !n.ignored && String(n.name?.value ?? "").includes("弹窗期间到达的通知"));
  assert.ok(spoken.length > 0, "无障碍树中有这条通知的文字");
  // 弹窗打开期间不计时。
  await page.waitForTimeout(6500);
  assert.equal(await during.count(), 1, "弹窗打开期间超过 5 秒仍在");
  await page.keyboard.press("Escape");
  await byId(page, "model-picker").waitFor({ state: "detached" });
  await during.waitFor({ state: "detached", timeout: 9000 });
  plugin().notify({ id: "after-modal", level: "info", title: "弹窗之后的通知", sticky: true });
  await byId(page, "notification").filter({ hasText: "弹窗之后的通知" }).waitFor();
  await byId(page, "notification").filter({ hasText: "弹窗之前的通知" }).locator('[aria-label="关闭"]').click();
  await byId(page, "notification").filter({ hasText: "弹窗之前的通知" }).waitFor({ state: "detached" });
  const after = await page.evaluate(() => ({ spoken: window.__spoken, text: document.querySelector('[data-testid="toast-announcer"]').textContent }));
  for (const title of ["弹窗之前的通知", "弹窗期间到达的通知", "弹窗之后的通知"]) {
    assert.equal(after.spoken.filter(text => text.includes(title)).length, 1, `“${title}”只加入播报区一次：${JSON.stringify(after.spoken)}`);
  }
  assert.ok(!after.spoken.some(text => text.startsWith("改写：")), "已有的行不被改写");
  assert.ok(!after.text.includes("弹窗之前的通知") && !after.text.includes("弹窗期间到达的通知"), "消失的提示不留在播报区");
  assert.ok(after.text.includes("弹窗之后的通知"), "仍在的提示留在播报区");
});
