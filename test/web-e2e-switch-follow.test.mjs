// 本页执行 /new、/clone、/fork 后按服务端记录的这次请求的去向跟随到新会话（#42，architecture.md“会话切换”）：
// 控制响应到达时、或响应之前收到 pane_session_replaced 时查询去向；只有发起请求的页面跟随，用户手动导航后不再被带走；原会话仍是普通的历史会话。
import test from "node:test";
import assert from "node:assert/strict";
import { until } from "./fixtures/helpers.mjs";
import { request, snapshot } from "./fixtures/client.mjs";
import { allowConflicts, notHostedQuery } from "./fixtures/conflicts.mjs";
import { byId, idle, newSession, send, setup } from "./fixtures/web-e2e.mjs";

const reply = { fallback: { segments: [{ type: "text", text: "好的" }] } };
/**
 * 切换命令先使原会话的控制 revision 变化，页面 200 毫秒后查询状态（session.ts 的 scheduleStateRefresh），查询可能正好落在原会话进程换绑时，
 * 服务端回 409 notHosted，前端忽略这次查询（统计和命令列表的查询同样）。main 上同样如此，与跟随无关，所以只放行这几种查询的 notHosted。
 */
const switching = page => allowConflicts(page, [notHostedQuery()]);
const chatId = page => page.evaluate(() => document.querySelector('[data-testid="chat"]')?.getAttribute("data-session-id") ?? null);
const composerText = page => page.evaluate(() => document.querySelector('[data-testid="composer"]')?.innerText ?? null);
const row = (page, id) => page.locator(`[data-node-id="pane:session:${id}"]`);
/** 等页面离开会话 from，返回新的会话 id。 */
const leaves = (page, from) => until(async () => { const id = await chatId(page); return id !== null && id !== from && id; }, 30_000);
/** 输入框中输入文字并收起补全列表（不发送）。 */
async function typeText(page, text) { await byId(page, "composer").fill(text); await byId(page, "composer").press("Escape"); }
const trustWhile = (page, done) => until(async () => { if (await byId(page, "trust-yes").isVisible()) await byId(page, "trust-yes").click({ timeout: 3000 }).catch(() => {}); return done(); }, 30_000);
/** 新建会话并完成一轮对话，返回会话 id。 */
async function started(s) {
  const { page, fixture } = s;
  await newSession(page, fixture);
  await send(page, "第一轮");
  await trustWhile(page, () => byId(page, "assistant-message").filter({ hasText: "好的" }).count());
  await idle(s);
  return chatId(page);
}
/**
 * 扣住 new_session 的控制响应：服务端照常处理，响应等 release 后才交给页面。release 时给出 transform 的，先用它改写响应体，
 * 用来模拟服务端在重绑定之后才生成响应（响应的快照已是新会话）的时序。
 */
async function holdNew(page) {
  let release; let delivered; const gate = new Promise(resolve => { release = resolve; }); const done = new Promise(resolve => { delivered = resolve; });
  const state = { held: false, error: undefined, release: (transform) => { release(transform); return done; } };
  await page.route("**/api/sessions/*/control", async route => {
    if (route.request().postDataJSON()?.command?.type !== "new_session") { await route.continue(); return; }
    const response = await route.fetch(); state.held = true; const transform = await gate;
    try { await route.fulfill(transform ? { response, json: await transform(await response.json()) } : { response }); }
    catch (error) { state.error = String(error); }
    finally { delivered(); }
  });
  return state;
}

test("本页执行 /new、/clone、/fork：跟随到这次请求的去向；从侧栏回到原会话再刷新，停在原会话", { timeout: 180_000 }, async t => {
  const s = await setup(t, reply); if (!s) return;
  const { page } = s;
  const conflicts = switching(page);
  let from = await started(s);
  const types = { "/new": "new_session", "/clone": "clone", "/fork": "fork" };
  for (const command of ["/new", "/clone", "/fork"]) {
    const sent = page.waitForRequest(r => r.url().endsWith("/control") && r.postDataJSON()?.command?.type === types[command], { timeout: 30_000 });
    await typeText(page, command);
    await byId(page, "composer").press("Enter");
    if (command === "/fork") {
      await byId(page, "fork-picker").waitFor();
      await byId(page, "fork-picker").locator(".option").first().click();
    }
    const { requestId } = (await sent).postDataJSON();
    const to = await leaves(page, from);
    assert.deepEqual((await request(s.server, "/api/requests/" + requestId)).value, { sessionId: to, settled: true }, `${command}：跟随到服务端记录的去向`);
    await until(async () => !(await byId(page, "composer").getAttribute("aria-busy")));
    assert.equal(await composerText(page), "", `${command} 后新会话的输入框是空的`);
    const last = command === "/fork";
    if (!last) {
      // 下一轮 /fork 需要一条用户消息：在新会话中发一条（新会话有了存档，也列在侧栏中）。
      const replies = await byId(page, "assistant-message").count();
      await send(page, `${command.slice(1)} 之后的消息`);
      await until(async () => (await byId(page, "assistant-message").count()) > replies);
      await idle(s);
    }
    // 已跟随过的切换不再自动跳转：从侧栏回到原会话并刷新页面（按 lastSession 重新打开原会话）后，停在原会话。
    await byId(page, "refresh-tree").click();
    await row(page, from).click();
    await until(async () => (await chatId(page)) === from);
    await page.reload(); await byId(page, "sidebar").waitFor();
    await until(async () => (await chatId(page)) === from);
    await page.waitForTimeout(1_000);
    assert.equal(await chatId(page), from, `${command}：刷新后仍在原会话`);
    assert.equal(await byId(page, "replaced-banner").count(), 0, `${command}：重新打开的原会话不显示切换横幅`);
    if (!last) { await row(page, to).click(); await until(async () => (await chatId(page)) === to); }
    from = to;
  }
  await conflicts.verify();
});

test("/new 的控制响应晚于替换事件：替换事件到达时按去向跟随，迟到的响应不改变页面", { timeout: 120_000 }, async t => {
  const s = await setup(t, reply); if (!s) return;
  const { page } = s;
  const conflicts = switching(page);
  const from = await started(s);
  const held = await holdNew(page);
  await typeText(page, "/new");
  await byId(page, "composer").press("Enter");
  await until(() => held.held);
  const to = await leaves(page, from);
  assert.ok(held.held, "响应仍被扣住时已跟随");
  await held.release(); await page.unroute("**/api/sessions/*/control");
  assert.equal(held.error, undefined, "扣住的响应已交给页面");
  await page.waitForTimeout(1_000);
  assert.equal(await chatId(page), to, "迟到的响应不改变页面");
  await conflicts.verify();
});

test("/new 跟随后手动回到原会话，迟到的 /new 响应不再把页面带走（P2-5）", { timeout: 120_000 }, async t => {
  const s = await setup(t, reply); if (!s) return;
  const { page } = s;
  const conflicts = switching(page);
  const from = await started(s);
  const held = await holdNew(page);
  await typeText(page, "/new");
  await byId(page, "composer").press("Enter");
  await until(() => held.held);
  const to = await leaves(page, from);
  await byId(page, "refresh-tree").click();
  await row(page, from).click();
  await until(async () => (await chatId(page)) === from);
  // 迟到的响应带新会话的快照（服务端在重绑定之后才生成响应时如此）。
  const fresh = await snapshot(s.server, to);
  await held.release(async body => ({ ...body, snapshot: fresh })); await page.unroute("**/api/sessions/*/control");
  await page.waitForTimeout(2_000);
  assert.equal(held.error, undefined, "扣住的响应已交给页面");
  assert.equal(await chatId(page), from, `迟到的响应不把页面从原会话带到 ${to}`);
  await conflicts.verify();
});

test("/new 跟随后从侧栏回到原会话：原会话是普通的历史会话，可以继续发送并重新托管（P1-2）", { timeout: 120_000 }, async t => {
  const s = await setup(t, reply); if (!s) return;
  const { page } = s;
  const conflicts = switching(page);
  const from = await started(s);
  await typeText(page, "/new");
  await byId(page, "composer").press("Enter");
  const to = await leaves(page, from);
  await byId(page, "refresh-tree").click();
  await row(page, from).click();
  await until(async () => (await chatId(page)) === from);
  assert.equal(await byId(page, "composer").getAttribute("contenteditable"), "true", "原会话的输入框可以编辑");
  const replies = await byId(page, "assistant-message").count();
  await send(page, "回到原会话后的消息");
  await until(async () => (await byId(page, "assistant-message").count()) > replies);
  await idle(s);
  assert.equal(await chatId(page), from);
  assert.equal((await snapshot(s.server, from)).hosted, true, "原会话重新托管");
  assert.notEqual(from, to);
  await conflicts.verify();
});

test("新建会话直接执行 /new：同一请求冷启动后再切换，页面停在最终的托管会话（P1-3）", { timeout: 120_000 }, async t => {
  const s = await setup(t, reply); if (!s) return;
  const { page, fixture } = s;
  const conflicts = switching(page);
  await newSession(page, fixture);
  const provisional = await chatId(page);
  const sent = page.waitForRequest(r => r.url().endsWith("/control") && r.postDataJSON()?.command?.type === "new_session", { timeout: 30_000 });
  await typeText(page, "/new");
  await byId(page, "composer").press("Enter");
  const { requestId } = (await sent).postDataJSON();
  // 页面最后停在托管中、可以写入的会话上，并且停住不动。
  const hostedHere = async () => { const id = await chatId(page); if (!id || id === provisional) return false; const view = await snapshot(s.server, id); return view.hosted && !view.readonly && id; };
  const final = await trustWhile(page, async () => { const first = await hostedHere(); if (!first) return false; await page.waitForTimeout(1_000); return (await hostedHere()) === first && first; });
  await page.waitForTimeout(1_000);
  assert.equal(await chatId(page), final, "停在最终的会话");
  assert.equal(await byId(page, "replaced-banner").count(), 0);
  assert.equal(await byId(page, "composer").getAttribute("contenteditable"), "true");
  assert.deepEqual((await request(s.server, "/api/requests/" + requestId)).value, { sessionId: final, settled: true }, "最终的会话是服务端记录的去向");
  await conflicts.verify();
});
