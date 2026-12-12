// 本页执行 /new、/clone、/fork 后按控制请求的 requestId 跟随到新会话（#42 返工，architecture.md“会话切换”）：
// 控制响应的快照属于新会话时跟随；响应未到、先收到 pane_session_replaced 时读原会话快照，replacedBy.requestId 是本页登记的请求才跟随。
import test from "node:test";
import assert from "node:assert/strict";
import { until } from "./fixtures/helpers.mjs";
import { snapshot } from "./fixtures/client.mjs";
import { byId, idle, newSession, send, setup } from "./fixtures/web-e2e.mjs";

const reply = { fallback: { segments: [{ type: "text", text: "好的" }] } };
/**
 * 切换命令先使原会话的控制 revision 变化，页面 200 毫秒后查询状态（session.ts 的 scheduleStateRefresh），查询可能正好落在原会话进程换绑时，
 * 服务端回 409 notHosted，前端忽略这次查询。main 上同样如此，与跟随无关，所以放行会话查询的 409。
 */
const switching = { allowedErrors: [/status of 409 \(Conflict\) @ \S+\/api\/sessions\/[^/]+\/query$/] };
const chatId = page => page.evaluate(() => document.querySelector('[data-testid="chat"]')?.getAttribute("data-session-id") ?? null);
const composerText = page => page.evaluate(() => document.querySelector('[data-testid="composer"]')?.innerText ?? null);
/** 等页面离开会话 from，返回新的会话 id。 */
const leaves = (page, from) => until(async () => { const id = await chatId(page); return id !== null && id !== from && id; }, 30_000);
/** 输入框中输入文字并收起补全列表（不发送）。 */
async function typeText(page, text) { await byId(page, "composer").fill(text); await byId(page, "composer").press("Escape"); }
/** 新建会话并完成一轮对话，返回会话 id。 */
async function started(s) {
  const { page, fixture } = s;
  await newSession(page, fixture);
  await send(page, "第一轮");
  await until(async () => { if (await byId(page, "trust-yes").isVisible()) await byId(page, "trust-yes").click({ timeout: 3000 }).catch(() => {}); return byId(page, "assistant-message").filter({ hasText: "好的" }).count(); }, 30_000);
  await idle(s);
  return chatId(page);
}

test("本页执行 /new、/clone、/fork：按这次请求的 requestId 跟随到新会话，原会话快照的 replacedBy 带同一 requestId", { timeout: 180_000 }, async t => {
  const s = await setup(t, reply, switching); if (!s) return;
  const { page } = s;
  let from = await started(s);
  const types = { "/new": "new_session", "/clone": "clone", "/fork": "fork" };
  for (const command of ["/new", "/clone", "/fork"]) {
    const request = page.waitForRequest(r => r.url().endsWith("/control") && r.postDataJSON()?.command?.type === types[command], { timeout: 30_000 });
    await typeText(page, command);
    await byId(page, "composer").press("Enter");
    if (command === "/fork") {
      await byId(page, "fork-picker").waitFor();
      await byId(page, "fork-picker").locator(".option").first().click();
    }
    const { requestId } = (await request).postDataJSON();
    const to = await leaves(page, from);
    const original = await snapshot(s.server, from);
    assert.deepEqual([original.replacedBy?.newRef.id, original.replacedBy?.requestId], [to, requestId], `${command}：原会话快照的 replacedBy`);
    await until(async () => !(await byId(page, "composer").getAttribute("aria-busy")));
    assert.equal(await composerText(page), "", `${command} 后新会话的输入框是空的`);
    // 已跟随过的切换不再自动跳转：从侧栏回到原会话并刷新页面（按 lastSession 重新打开原会话）后，停在原会话并显示切换横幅。
    await byId(page, "refresh-tree").click();
    await page.locator(`[data-node-id="pane:session:${from}"]`).click();
    await until(async () => (await chatId(page)) === from);
    await page.reload(); await byId(page, "sidebar").waitFor();
    await until(async () => (await chatId(page)) === from);
    await byId(page, "replaced-banner").waitFor();
    await page.waitForTimeout(1_000);
    assert.equal(await chatId(page), from, `${command}：刷新后仍在原会话`);
    await byId(page, "replaced-banner").getByRole("button", { name: "打开新会话" }).click();
    await until(async () => (await chatId(page)) === to);
    if (command !== "/fork") {
      // 下一轮 /fork 需要一条用户消息：在新会话中发一条。
      const replies = await byId(page, "assistant-message").count();
      await send(page, `${command.slice(1)} 之后的消息`);
      await until(async () => (await byId(page, "assistant-message").count()) > replies);
      await idle(s);
    }
    from = to;
  }
});

test("/new 的控制响应晚于替换事件：按原会话快照的 replacedBy 认出本页的请求，在响应到达前跟随", { timeout: 120_000 }, async t => {
  const s = await setup(t, reply, switching); if (!s) return;
  const { page } = s;
  const from = await started(s);
  let release; const gate = new Promise(resolve => { release = resolve; }); let held = false;
  await page.route("**/api/sessions/*/control", async route => {
    if (route.request().postDataJSON()?.command?.type !== "new_session") { await route.continue(); return; }
    const response = await route.fetch(); held = true; await gate; await route.fulfill({ response }).catch(() => {});
  });
  await typeText(page, "/new");
  await byId(page, "composer").press("Enter");
  await until(() => held);
  const to = await leaves(page, from);
  assert.ok(held, "响应仍被扣住时已跟随");
  release(); await page.unroute("**/api/sessions/*/control");
  await page.waitForTimeout(1_000);
  assert.equal(await chatId(page), to, "迟到的响应不改变页面");
});
