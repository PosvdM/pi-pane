// 提示的位置与弹层读取失败（#43 审查返工）在 Chrome 中的验证：提示列在文档流中占位，不盖住横幅和标题栏的按钮；
// 弹层读取失败时错误和“重试”留在弹层内，超过提示的 8 秒仍可见。
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { until } from "./fixtures/helpers.mjs";
import { byId, idle, newSession, send, setup } from "./fixtures/web-e2e.mjs";

const pluginDir = fileURLToPath(new URL("./fixtures/ui-plugin/", import.meta.url));
const plugin = () => globalThis.__uiPlugin;
const chatId = page => page.evaluate(() => document.querySelector('[data-testid="chat"]')?.getAttribute("data-session-id") ?? null);
const LONG_ERROR = "测试用的很长的错误提示：" + "后台服务暂时不可用，请检查网络连接和服务状态后再试一次。".repeat(5);
const FORM_TITLE = "请确认这次部署使用的发布渠道和回滚方案";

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
 * 横幅的“处理”和标题栏右侧的按钮都能被点中：按钮中心的最上层元素是按钮本身或其后代，且与每条提示的矩形不相交。
 * view 为会话视图的选择器（主会话 [data-testid="chat"]，插件会话 [data-testid="plugin-session"]）。
 */
async function assertReachable(page, view, label) {
  const result = await page.evaluate(view => {
    const root = document.querySelector(view);
    const buttons = [...root.querySelectorAll('[data-testid="node-pending-banner"] button, .chat-head .head-meta button')];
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
  assert.ok(result.toasts >= 2, `${label}：检查时提示仍在显示`);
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

test("#43 提示列在文档流中占位：宽窗口和窄窗口下，很长的错误提示和需手动关闭的插件通知都不盖住待处理横幅和标题栏的按钮", { timeout: 180_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }), allowedErrors: [/status of 409/] }); if (!s) return;
  const { page, fixture } = s;
  await page.setViewportSize({ width: 1400, height: 900 });
  await newSession(page, fixture);
  await send(page, "你好");
  await idle(s);
  const id = await chatId(page);
  plugin().addForm({ id: "deploy", title: FORM_TITLE, nodeId: "pane:session:" + id, fields: [{ id: "note", label: "说明", type: "text" }] });
  await byId(page, "node-pending-banner").filter({ hasText: FORM_TITLE }).waitFor();
  // 需手动关闭的插件通知（error 级，plugin-api.md“通知”），整个用例中一直显示。
  plugin().notify({ id: "sticky-error", level: "error", title: "插件后台报告的错误，需要手动关闭：" + "同步任务连续失败。".repeat(4) });
  await byId(page, "notification").filter({ hasText: "插件后台报告的错误" }).waitFor();

  const chat = '[data-testid="chat"]';
  // 宽窗口，侧栏打开。
  await errorToast(page);
  await assertReachable(page, chat, "1400 宽");
  await handle(page, chat);

  // 窄窗口，侧栏打开：工作区只有 520 像素宽，提示占满工作区的右侧。
  await page.setViewportSize({ width: 800, height: 800 });
  await errorToast(page);
  await assertReachable(page, chat, "800 宽");
  await handle(page, chat);

  // 更窄的窗口，侧栏收起：“☰”不被提示盖住，也不盖住提示。
  await page.locator(".sidebar-toggle").click();
  await page.setViewportSize({ width: 700, height: 800 });
  await errorToast(page);
  await assertReachable(page, chat, "700 宽");
  const [toggle, column] = await Promise.all([page.locator(".sidebar-toggle").boundingBox(), page.locator('[data-testid="toast"]').first().boundingBox()]);
  assert.ok(toggle.x + toggle.width <= column.x, "“☰”在提示的左侧，不相交");
  await handle(page, chat);
  // 提示消失后提示列收回，会话视图回到工作区顶部。
  await byId(page, "toast").first().locator('[aria-label="关闭"]').click();
  await byId(page, "notification").locator('[aria-label="关闭"]').click();
  // 提示列内滚动时，关闭通知后剩下的提示可能移到鼠标下，悬停会暂停计时：先把鼠标移到输入框上方的消息区。
  const messages = await page.locator(".messages").boundingBox();
  await page.mouse.move(messages.x + messages.width / 2, messages.y + messages.height - 10);
  await until(async () => (await page.locator('[data-testid="toast"], [data-testid="notification"]').count()) === 0);
  const [main, head] = await Promise.all([page.locator(".main").boundingBox(), page.locator(".chat-head").boundingBox()]);
  assert.ok(Math.abs(head.y - main.y) <= 1, `提示全部消失后标题栏回到工作区顶部（标题栏 y=${head.y}，工作区 y=${main.y}）`);

  // 插件会话视图（800 宽，侧栏打开）：待处理横幅和标题栏的节点动作同样不被插件通知盖住。
  await page.locator(".sidebar-toggle").click();
  await page.setViewportSize({ width: 800, height: 800 });
  await page.locator('[data-node-id="uitest:session:a"]').first().click();
  await byId(page, "plugin-session").waitFor();
  plugin().addForm({ id: "plugin-deploy", title: FORM_TITLE, nodeId: "uitest:session:a", fields: [{ id: "note", label: "说明", type: "text" }] });
  plugin().notify({ id: "sticky-error-2", level: "error", title: "插件后台报告的错误，需要手动关闭：" + "同步任务连续失败。".repeat(4) });
  plugin().notify({ id: "sticky-info", level: "info", title: "需要手动关闭的通知：" + "请稍后查看任务结果。".repeat(4), sticky: true });
  const pluginView = '[data-testid="plugin-session"]';
  await page.locator(pluginView).locator('[data-testid="node-pending-banner"]').filter({ hasText: FORM_TITLE }).waitFor();
  await until(async () => (await byId(page, "notification").count()) === 2);
  await assertReachable(page, pluginView, "插件会话 800 宽");
  await handle(page, pluginView);
});

test("#43 弹层读取失败：模型列表、会话信息、分叉选择和插件设置在弹层内显示错误和“重试”，超过提示的 8 秒仍可见，重试成功后列出内容", { timeout: 180_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { allowedErrors: [/status of 500/] }); if (!s) return;
  const { page, fixture } = s;
  await newSession(page, fixture);
  await send(page, "第一条消息");
  await idle(s);
  const failing = new Set();
  const failure = route => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal", message: "测试用的读取失败" }) });
  await page.route("**/api/sessions/*/query", route => failing.has(route.request().postDataJSON()?.type) ? failure(route) : route.continue());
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
  await byId(page, "model-picker").locator('[data-testid="load-retry"]').click();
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
  await page.unroute("**/api/banners/removable");
  await byId(page, "settings").locator('[data-testid="load-retry"]').click();
  await until(async () => (await byId(page, "settings").locator('[data-testid="load-error"]').count()) === 0);
});

test("#43 弹窗内操作失败：切换模型被拒、持久表单的“查询结果”没有成功时，错误显示在弹窗内，超过提示的 8 秒仍可见", { timeout: 180_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }), allowedErrors: [/status of 409/, /status of 403/] }); if (!s) return;
  const { page, fixture } = s;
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

test("#43 长草稿加多条通知（P1-4）：提示列有高度上限，输入框的“停止”“追加”“排队”和“发送”始终在窗口内、可以点中", { timeout: 180_000 }, async t => {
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
  const column = await byId(page, "toast-column").boundingBox(); const main = await page.locator("main.main").boundingBox();
  assert.ok(column.height <= main.height * 0.3 + 1, `提示列高 ${column.height}，不超过工作区（${main.height}）的 30%`);
  // 不加 force 点击“停止”：按钮可以点中，运行停止后出现“发送”。
  await byId(page, "stop").click({ timeout: 5000 });
  await byId(page, "send").waitFor();
  await idle(s);
  await assertActionsReachable(page, ["send"], "停止后");
  assert.match(await byId(page, "composer").innerText(), /第 25 行草稿/, "草稿还在输入框中");
});
