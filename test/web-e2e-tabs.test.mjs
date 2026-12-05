import test from "node:test";
import assert from "node:assert/strict";
import { screenshot, startWebServer } from "./fixtures/browser.mjs";
import { until } from "./fixtures/helpers.mjs";
import { setup, byId, newSession, send, sessionView, idle, records, slowReply, secondTab, observePage, watchRestart } from "./fixtures/web-e2e.mjs";

test("Chrome 两个标签页并发发送时以真实 409 要求确认且只排队执行一次", { timeout: 120_000 }, async t => {
  const longReply = "并发测试的首条慢速输出：" + "甲乙丙丁戊己庚辛壬癸".repeat(12);
  const s = await setup(t, {
    turns: [{ segments: [{ type: "text", text: "会话预热完成" }] }, slowReply(longReply)],
    fallback: { segments: [{ type: "text", text: "第二个标签页只执行一次" }] },
  }, { allowedErrors: [/Failed to load resource: the server responded with a status of 409 \(Conflict\)/] }); if (!s) return;
  const { page, fixture } = s;
  await newSession(page, fixture);
  await send(page, "预热同一会话");
  await idle(s);
  await byId(page, "session-item").waitFor();
  const other = await secondTab(s);
  const stale = await sessionView(s, other);
  const pending = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let intercepted;
  const captured = new Promise(resolve => { intercepted = resolve; });
  // 暂存第二页在空闲状态产生的真实 UI 请求，等第一页开始运行后再交给服务端。
  await other.route("**/api/sessions/*/control", async route => {
    const body = route.request().postDataJSON(); pending.push(body);
    if (pending.length === 1) { intercepted(body); await gate; }
    await route.continue();
  });
  try {
    await send(other, "来自第二个标签页");
    const body = await captured;
    assert.equal(body.expectedRevision, stale.controlRevision);
    assert.equal(body.command.type, "prompt");
    await send(page, "来自第一个标签页");
    await until(async () => (await sessionView(s)).status === "running");
    const changed = await sessionView(s);
    assert.ok(changed.controlRevision > stale.controlRevision);
    const conflictResponse = other.waitForResponse(response => response.url().endsWith("/control") && response.status() === 409);
    release();
    const conflict = await conflictResponse;
    assert.equal((await conflict.json()).error, "revisionChanged");
    await byId(other, "choice-dialog").waitFor();
    assert.ok((await byId(other, "choice-dialog").textContent()).includes("会话已开始运行"));
    for (const choice of ["steer", "follow_up", "cancel"]) assert.equal(await byId(other, "choice-dialog").locator(`[data-choice="${choice}"]`).count(), 1);
    assert.equal(await byId(other, "composer").textContent(), "来自第二个标签页", "冲突未确认时必须保留草稿");
    assert.equal(pending.length, 1, "用户确认前不得自动重发");
    const before = (await records(fixture.env.FAKE_REQUEST_LOG)).filter(record => record.kind === "request");
    assert.deepEqual(before.map(record => record.lastUser), ["预热同一会话", "来自第一个标签页"]);
    await screenshot(other, "e2e-tabs-revision-conflict");
    await byId(other, "choice-dialog").locator('[data-choice="follow_up"]').click();
    await byId(other, "choice-dialog").waitFor({ state: "detached" });
    await page.waitForFunction(() => document.querySelector('[data-testid="queue"]')?.textContent.includes("来自第二个标签页"));
    await other.waitForFunction(() => document.querySelector('[data-testid="composer"]').textContent === "" && !document.querySelector('[data-testid="composer"]').hasAttribute("aria-busy"));
    assert.equal(pending.length, 2);
    assert.equal(pending[1].command.type, "follow_up");
    assert.notEqual(pending[1].requestId, pending[0].requestId);
    await idle(s);
    await until(async () => (await records(fixture.env.FAKE_REQUEST_LOG)).filter(record => record.kind === "done").length === 3);
    const requests = (await records(fixture.env.FAKE_REQUEST_LOG)).filter(record => record.kind === "request");
    assert.equal(requests.length, 3);
    assert.equal(requests.filter(record => record.lastUser === "来自第二个标签页").length, 1);
    await other.waitForFunction(() => document.querySelectorAll('[data-testid="user-message"]').length === 3);
    assert.equal((await byId(other, "user-message").allTextContents()).filter(text => text === "来自第二个标签页").length, 1);
    await screenshot(other, "e2e-tabs-sent-once");
  } finally { release(); await other.unroute("**/api/sessions/*/control"); }
});

test("Chrome 服务端同端口重启后旧页自动重连，新页直接进入主界面", { timeout: 90_000 }, async t => {
  const s = await setup(t, { turns: [] }, {
    allowedErrors: [/Failed to load resource: net::ERR_INTERNET_DISCONNECTED/],
  }); if (!s) return;
  const { page, context, fixture } = s;
  await page.waitForFunction(() => !document.querySelector('[data-testid="net-banner"]'));
  const origin = s.server.origin;
  const before = await (await fetch(origin + "/api/instance")).json();
  await context.setOffline(true);
  await byId(page, "net-banner").waitFor();
  await s.server.close(); s.server = null;
  s.server = await startWebServer(fixture, { port: Number(new URL(origin).port) });
  assert.equal(s.server.origin, origin);
  assert.notEqual((await (await fetch(origin + "/api/instance")).json()).instanceId, before.instanceId);
  await context.setOffline(false);
  await page.waitForFunction(() => !document.querySelector('[data-testid="net-banner"]'), undefined, { timeout: 30_000 });
  await byId(page, "sidebar").waitFor();
  const other = observePage(await context.newPage()); s.pages.push(other); other.setDefaultTimeout(15_000);
  await other.goto(origin);
  await byId(other, "sidebar").waitFor();
  await other.waitForFunction(() => !document.querySelector('[data-testid="net-banner"]'));
  await screenshot(other, "e2e-restart-new-tab");
});

test("Chrome 打开主会话的页面在服务端同端口重启后保持连接，会话不在新实例中时回到会话列表", { timeout: 120_000 }, async t => {
  // 重启阶段的 404 由 watchRestart 按标签页、会话和查询类型核对后放行，这里不放行任何 404。
  const s = await setup(t, { turns: [{ segments: [{ type: "text", text: "重启前的回复" }] }] }, {
    allowedErrors: [/Failed to load resource: net::ERR_INTERNET_DISCONNECTED/],
  }); if (!s) return;
  const { page, fixture } = s;
  await newSession(page, fixture);
  await send(page, "重启前的会话");
  await idle(s);
  const watch = watchRestart(page, await byId(page, "chat").getAttribute("data-session-id"));
  await restartOffline(s);
  await watch.reconnected();
  await watch.verify();
});

test("Chrome 会话信息弹窗打开时服务端同端口重启，会话不在新实例中：弹窗关闭，会话列表可以操作", { timeout: 120_000 }, async t => {
  const s = await setup(t, { turns: [{ segments: [{ type: "text", text: "重启前的回复" }] }] }, {
    allowedErrors: [/Failed to load resource: net::ERR_INTERNET_DISCONNECTED/],
  }); if (!s) return;
  const { page, fixture } = s;
  await newSession(page, fixture);
  await send(page, "重启前的会话");
  await idle(s);
  await byId(page, "usage").click();
  await byId(page, "session-info").waitFor();
  await page.waitForFunction(() => document.querySelector('[data-testid="session-info"]')?.textContent.includes("Tokens"));
  const watch = watchRestart(page, await byId(page, "chat").getAttribute("data-session-id"));
  await restartOffline(s);
  await watch.reconnected();
  await byId(page, "session-info").waitFor({ state: "detached" });
  // 会话列表可以操作：点“新建会话”能打开对话框。
  await byId(page, "new-session").click({ timeout: 5000 });
  await byId(page, "new-session-dialog").waitFor();
  await watch.verify();
});

test("Chrome 重启后旧页重取快照以非 404 失败时按退避重试，快照恢复后得到 404 回到会话列表", { timeout: 120_000 }, async t => {
  const s = await setup(t, { turns: [{ segments: [{ type: "text", text: "重启前的回复" }] }] }, {
    allowedErrors: [/Failed to load resource: net::ERR_INTERNET_DISCONNECTED/, /status of 500 \(Internal Server Error\) @ http:\/\/127\.0\.0\.1:\d+\/api\/sessions\/[^/]+\/snapshot$/],
  }); if (!s) return;
  const { page, fixture } = s;
  await newSession(page, fixture);
  await send(page, "重启前的会话");
  await idle(s);
  const id = await byId(page, "chat").getAttribute("data-session-id");
  // 重启后快照请求先返回 500（WebSocket 正常），并记下请求时间。
  const failed = [];
  await page.route(`**/api/sessions/${id}/snapshot`, route => { failed.push(Date.now()); return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal", message: "模拟的快照故障" }) }); });
  const watch = watchRestart(page, id);
  await restartOffline(s);
  await page.waitForFunction(() => !document.querySelector('[data-testid="net-banner"]'), undefined, { timeout: 30_000 });
  await until(() => failed.length >= 1);
  await page.waitForTimeout(3000);
  // 退避 0.5、1、2 秒：3 秒内至多 4 次请求，且相邻两次间隔不小于 400 ms。
  assert.ok(failed.length >= 2 && failed.length <= 4, `快照请求 ${failed.length} 次`);
  for (let i = 1; i < failed.length; i++) assert.ok(failed[i] - failed[i - 1] >= 400, `第 ${i} 次重试间隔 ${failed[i] - failed[i - 1]} ms`);
  await page.unroute(`**/api/sessions/${id}/snapshot`);
  await watch.reconnected();
  await watch.verify();
});

/** 页面先断网，服务端在同一端口重启后再恢复网络。 */
async function restartOffline(s) {
  const origin = s.server.origin;
  await s.context.setOffline(true);
  await byId(s.page, "net-banner").waitFor();
  await s.server.close(); s.server = null;
  s.server = await startWebServer(s.fixture, { port: Number(new URL(origin).port) });
  await s.context.setOffline(false);
}
