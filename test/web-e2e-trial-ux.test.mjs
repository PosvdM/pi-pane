// 试用中发现的界面问题（#42、#43、#47、#48）在 Chrome 中的验证。
import test from "node:test";
import assert from "node:assert/strict";
import { utimes, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { until } from "./fixtures/helpers.mjs";
import { byId, idle, newSession, secondTab, send, setup } from "./fixtures/web-e2e.mjs";
import { allowConflicts, notHostedQuery, rejectedPrompt } from "./fixtures/conflicts.mjs";
import { open as openFile, snapshot } from "./fixtures/client.mjs";
import { batchPrefix, draftPrefix, flightPrefix } from "../packages/web/src/lib/restored.ts";

const pluginDir = fileURLToPath(new URL("./fixtures/ui-plugin/", import.meta.url));
const chatId = page => page.evaluate(() => document.querySelector('[data-testid="chat"]')?.getAttribute("data-session-id") ?? null);
const composerText = page => page.evaluate(() => document.querySelector('[data-testid="composer"]')?.innerText ?? null);
const errorToasts = async page => (await page.locator('[data-testid="toast"].error').allTextContents()).join("\n");
/** 输入框提交结束（aria-busy 移除）并且内容等于 text。 */
const restored = (page, text) => until(async () => (await composerText(page)) === text && await page.evaluate(() => !document.querySelector('[data-testid="composer"]')?.hasAttribute("aria-busy")), 30_000);
/** 本页 localStorage 中某个会话的草稿与待放回记录键。 */
const recordsOf = (page, id) => page.evaluate(prefixes => Object.keys(localStorage).filter(key => prefixes.some(prefix => key.startsWith(prefix))), [draftPrefix(id), batchPrefix(id), flightPrefix(id)]);
/** 扣住第 n 次（从 1 起）控制请求的响应：服务端照常处理，响应等 release 后才交给页面；页面已刷新时丢弃。 */
async function holdControl(page, nth = 1) {
  let count = 0; let release; const gate = new Promise(resolve => { release = resolve; }); const state = { arrived: false, release: () => release() };
  await page.route("**/api/sessions/*/control", async route => {
    if (++count !== nth) { await route.continue(); return; }
    const response = await route.fetch(); state.arrived = true;
    await gate; await route.fulfill({ response }).catch(() => {});
  });
  return state;
}
/** 写一个已存档的会话文件（修改时间在一小时前，打开后可以发送）。助手消息带 usage，与 pi 写入的一致（pi 的会话统计要读它）。 */
async function archived(fixture, id, messages, name) {
  const timestamp = new Date(Date.now() - 3_600_000).toISOString();
  const entries = [{ type: "session", version: 3, id, cwd: fixture.cwd, timestamp }];
  let parentId = null;
  messages.forEach((content, i) => { const entryId = `${id}-${i}`; entries.push({ type: "message", id: entryId, parentId, timestamp, message: i % 2
    ? { role: "assistant", content: [{ type: "text", text: content }], stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: Date.now() }
    : { role: "user", content, timestamp: Date.now() } }); parentId = entryId; });
  if (name) entries.push({ type: "session_info", id: id + "-name", parentId, timestamp, name });
  const file = fixture.sessionPath(id);
  await writeFile(file, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  await utimes(file, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
  return file;
}
const row = (page, id) => page.locator(`[data-node-id="pane:session:${id}"]`);
/** 新建会话，发出第一条消息（冷启动），等本页跟随到 pi 分配的新会话 id。返回原 id 和新 id。 */
async function coldStart(page, fixture, text) {
  await newSession(page, fixture);
  const provisional = await chatId(page);
  await typeMessage(page, text);
  await byId(page, "composer").press("Enter");
  let followed = null;
  await trustWhile(page, async () => { const id = await chatId(page); if (id && id !== provisional) followed = id; return followed; });
  return { provisional, followed };
}
/** 等待期间出现项目信任询问时同意。 */
const trustWhile = async (page, done) => until(async () => {
  if (await byId(page, "trust-yes").isVisible()) await byId(page, "trust-yes").click({ timeout: 3000 }).catch(() => {});
  return done();
}, 30_000);
async function typeMessage(page, text) {
  await byId(page, "composer").fill(text);
  await byId(page, "composer").press("Escape");
}

test("#42 冷启动时第一条消息被 pi 拒绝：会话 id 改变、本页跟随后，提示错误并把消息放回新会话的输入框；原 id 下不留记录", { timeout: 120_000 }, async t => {
  const s = await setup(t, { noApiKey: true, fallback: { segments: [{ type: "text", text: "不应回复" }] } }); if (!s) return;
  const { page, fixture } = s;
  // 被拒绝的发送在控制台留下 409 的资源加载错误：只放行 pi 拒绝发送的 409。
  const conflicts = allowConflicts(page, [rejectedPrompt]);
  await newSession(page, fixture);
  const provisional = await chatId(page); assert.ok(provisional);
  // 扣住发送的响应，等本页跟随到新 id 后才交给页面：这是 #42 的现场（拒绝响应属于跟随前的导航）。
  let followedBeforeResponse = false;
  await page.route("**/api/sessions/*/control", async route => {
    const response = await route.fetch();
    await until(async () => { const id = await chatId(page); return id !== null && id !== provisional; }, 30_000).then(() => { followedBeforeResponse = true; }, () => {});
    await route.fulfill({ response });
  });
  await typeMessage(page, "冷启动的第一条消息");
  await byId(page, "composer").press("Enter");
  await trustWhile(page, async () => (await composerText(page)) === "冷启动的第一条消息");
  await restored(page, "冷启动的第一条消息");
  assert.ok(followedBeforeResponse, "pi 启动后会话 id 改变，本页在响应到达前已跟随");
  const followedId = await chatId(page); assert.notEqual(followedId, provisional);
  await until(async () => /API key/i.test(await errorToasts(page)));
  assert.deepEqual(await recordsOf(page, provisional), [], "原 id 下没有遗留的草稿和待放回记录");
  await page.unroute("**/api/sessions/*/control");

  // pi 已在运行时同样的拒绝：照旧提示并放回（对照）。
  await page.locator('[data-testid="toast"] [aria-label="关闭"]').first().click();
  await byId(page, "composer").press("Enter");
  await restored(page, "冷启动的第一条消息");
  assert.equal(await chatId(page), followedId);
  await until(async () => /API key/i.test(await errorToasts(page)));
  await conflicts.verify();
});

test("#42 拒绝响应先于会话替换事件到达：按服务端记录的这次请求的去向跟随新会话并放回消息", { timeout: 120_000 }, async t => {
  const s = await setup(t, { noApiKey: true, fallback: { segments: [{ type: "text", text: "不应回复" }] } }); if (!s) return;
  const { page, fixture } = s;
  // 被拒绝的发送在控制台留下 409 的资源加载错误：只放行 pi 拒绝发送的 409。
  const conflicts = allowConflicts(page, [rejectedPrompt]);
  // 扣住 pane_session_replaced 及其后的全部推送，直到测试结束。
  const held = [];
  await page.routeWebSocket(/\/ws$/, ws => {
    const server = ws.connectToServer();
    server.onMessage(message => {
      if (held.length || String(message).includes("pane_session_replaced")) { held.push(message); return; }
      ws.send(message);
    });
  });
  await page.reload(); await byId(page, "sidebar").waitFor();
  await newSession(page, fixture);
  const provisional = await chatId(page);
  await typeMessage(page, "先到的拒绝");
  await byId(page, "composer").press("Enter");
  await trustWhile(page, async () => held.length > 0 && (await chatId(page)) !== provisional);
  await restored(page, "先到的拒绝");
  assert.ok(held.length > 0, "替换事件仍被扣住");
  await until(async () => /API key/i.test(await errorToasts(page)));
  assert.deepEqual(await recordsOf(page, provisional), [], "原 id 下没有遗留的草稿、待放回记录和在途记录");
  await conflicts.verify();
});

test("#42 冷启动跟随新会话后、拒绝响应到达前刷新页面：刷新后在新会话中取回这条消息", { timeout: 120_000 }, async t => {
  const s = await setup(t, { noApiKey: true, fallback: { segments: [{ type: "text", text: "不应回复" }] } }); if (!s) return;
  const { page, fixture } = s;
  // 被拒绝的发送在控制台留下 409 的资源加载错误：只放行 pi 拒绝发送的 409。
  const conflicts = allowConflicts(page, [rejectedPrompt]);
  const held = await holdControl(page);
  const { provisional, followed } = await coldStart(page, fixture, "刷新前发出的第一条");
  await until(() => held.arrived);
  // 拦截保留到刷新之后：实测先撤销拦截再刷新时，旧页面在卸载前收到了拒绝响应、按确定失败放回，走不到刷新后取回的路径。
  await page.reload(); await byId(page, "sidebar").waitFor();
  held.release();
  await page.unroute("**/api/sessions/*/control");
  await until(async () => (await chatId(page)) === followed);
  await restored(page, "刷新前发出的第一条");
  await byId(page, "restored-notice").waitFor();
  assert.deepEqual(await recordsOf(page, provisional), []);
  await conflicts.verify();
});

test("#42 冷启动的替换事件和拒绝响应都没到时刷新页面：刷新后按服务端记录的去向跟随新会话并取回这条消息", { timeout: 120_000 }, async t => {
  const s = await setup(t, { noApiKey: true, fallback: { segments: [{ type: "text", text: "不应回复" }] } }); if (!s) return;
  const { page, fixture } = s;
  // 被拒绝的发送在控制台留下 409 的资源加载错误：只放行 pi 拒绝发送的 409。
  const conflicts = allowConflicts(page, [rejectedPrompt]);
  let holding = true;
  await page.routeWebSocket(/\/ws$/, ws => {
    const server = ws.connectToServer(); let blocked = false;
    server.onMessage(message => { if (holding && (blocked || String(message).includes("pane_session_replaced"))) { blocked = true; return; } ws.send(message); });
  });
  await page.reload(); await byId(page, "sidebar").waitFor();
  const held = await holdControl(page);
  await newSession(page, fixture);
  const provisional = await chatId(page);
  await typeMessage(page, "未跟随就刷新");
  await byId(page, "composer").press("Enter");
  await trustWhile(page, async () => held.arrived);
  assert.equal(await chatId(page), provisional, "刷新前还在原会话");
  holding = false;
  await page.reload(); await byId(page, "sidebar").waitFor();
  held.release();
  await page.unroute("**/api/sessions/*/control");
  await until(async () => { const id = await chatId(page); return id !== null && id !== provisional; });
  await restored(page, "未跟随就刷新");
  assert.deepEqual(await recordsOf(page, provisional), []);
  await conflicts.verify();
});

test("#42 冷启动跟随新会话后切到别的会话，拒绝响应才到：新会话出现在侧栏，回到它时消息在输入框中", { timeout: 120_000 }, async t => {
  const s = await setup(t, { noApiKey: true, fallback: { segments: [{ type: "text", text: "不应回复" }] } }); if (!s) return;
  const { page, fixture } = s;
  // 被拒绝的发送在控制台留下 409 的资源加载错误：只放行 pi 拒绝发送的 409。
  const conflicts = allowConflicts(page, [rejectedPrompt]);
  await archived(fixture, "elsewhere", ["别处的会话", "回复"]);
  await byId(page, "refresh-tree").click(); await row(page, "elsewhere").waitFor();
  const held = await holdControl(page);
  const { followed } = await coldStart(page, fixture, "切走前发出的第一条");
  await until(() => held.arrived);
  await row(page, "elsewhere").click();
  await until(async () => (await chatId(page)) === "elsewhere");
  held.release();
  await page.unroute("**/api/sessions/*/control");
  // 新会话还没有存档，因为本浏览器中有它的记录而列在侧栏。
  await row(page, followed).waitFor();
  await row(page, followed).click();
  await until(async () => (await chatId(page)) === followed);
  await restored(page, "切走前发出的第一条");
  await conflicts.verify();
});

test("#42 冷启动请求已到达服务端、本页还不知道去向时切到别的会话再刷新：新会话出现在侧栏，打开后取回这条消息（P0）", { timeout: 120_000 }, async t => {
  const s = await setup(t, { noApiKey: true, fallback: { segments: [{ type: "text", text: "不应回复" }] } }); if (!s) return;
  const { page, fixture } = s;
  const conflicts = allowConflicts(page, [rejectedPrompt]);
  await archived(fixture, "elsewhere", ["别处的会话", "回复"]);
  await byId(page, "refresh-tree").click(); await row(page, "elsewhere").waitFor();
  // 扣住 pane_session_replaced 及其后的推送和发送的响应：本页一直不知道这次发送落到了哪个会话。
  let holding = true;
  await page.routeWebSocket(/\/ws$/, ws => {
    const server = ws.connectToServer(); let blocked = false;
    server.onMessage(message => { if (holding && (blocked || String(message).includes("pane_session_replaced"))) { blocked = true; return; } ws.send(message); });
  });
  await page.reload(); await byId(page, "sidebar").waitFor();
  const held = await holdControl(page);
  await newSession(page, fixture);
  const provisional = await chatId(page);
  const { sessionFile } = await snapshot(s.server, provisional);
  await typeMessage(page, "关闭前发出的第一条");
  await byId(page, "composer").press("Enter");
  await trustWhile(page, async () => held.arrived);
  assert.equal(await chatId(page), provisional, "切走前还在原会话");
  await row(page, "elsewhere").click();
  await until(async () => (await chatId(page)) === "elsewhere");
  holding = false;
  await page.reload(); await byId(page, "sidebar").waitFor();
  held.release();
  await page.unroute("**/api/sessions/*/control");
  // 原会话的文件现在属于 pi 分配的新会话（从侧栏按文件打开得到它）。
  const formal = (await openFile(s.server, fixture, { sessionFile })).ref.id;
  assert.notEqual(formal, provisional);
  await row(page, formal).waitFor({ timeout: 30_000 });
  await row(page, formal).click();
  await until(async () => (await chatId(page)) === formal);
  await restored(page, "关闭前发出的第一条");
  await byId(page, "restored-notice").waitFor();
  assert.deepEqual(await recordsOf(page, provisional), [], "临时会话名下不留记录");
  await conflicts.verify();
});

test("#42 冷启动发送成功后，另一标签页在同一会话执行 /new：本页不跟随，草稿留在原会话", { timeout: 120_000 }, async t => {
  // 另一标签页的 /new 先使控制 revision 变化，本页 200 毫秒后查询状态（session.ts 的 scheduleStateRefresh），这时原会话的进程正在换绑，
  // 服务端回 409 notHosted，前端忽略这次查询。main 上同样如此，与本页是否跟随无关，所以只放行这个会话的状态、统计和命令列表查询的 notHosted。
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }); if (!s) return;
  const { page, fixture } = s;
  const conflicts = allowConflicts(page, [notHostedQuery("kept")]);
  await archived(fixture, "kept", ["已有的会话", "回复"]);
  await byId(page, "refresh-tree").click(); await row(page, "kept").click();
  await until(async () => (await chatId(page)) === "kept");
  await send(page, "唤起 pi 的消息");
  await idle(s);
  assert.equal(await chatId(page), "kept", "已有存档的会话冷启动后 id 不变");
  await typeMessage(page, "本页没发出的草稿");
  const other = await secondTab(s);
  const otherConflicts = allowConflicts(other, [notHostedQuery("kept")]);
  await send(other, "/new");
  await until(async () => { const id = await chatId(other); return id !== null && id !== "kept"; });
  await byId(page, "replaced-banner").waitFor();
  await page.waitForTimeout(1_500);
  assert.equal(await chatId(page), "kept", "另一标签页引起的切换不跟随");
  assert.equal(await composerText(page), "本页没发出的草稿");
  assert.deepEqual(await recordsOf(page, await chatId(other)), [], "草稿没有被搬到另一标签页新建的会话");
  await conflicts.verify(); await otherConflicts.verify();
});

test("#42 冷启动跟随到 B、第一条的响应未到时在 B 执行 /new 跟随到 C：迟到的拒绝归 B，本页留在 C", { timeout: 120_000 }, async t => {
  const s = await setup(t, { noApiKey: true, fallback: { segments: [{ type: "text", text: "不应回复" }] } }); if (!s) return;
  const { page, fixture } = s;
  // 被拒绝的发送在控制台留下 409 的资源加载错误：只放行 pi 拒绝发送的 409，以及 /new 换绑时页面自行发出的查询的 notHosted。
  const conflicts = allowConflicts(page, [rejectedPrompt, notHostedQuery()]);
  const held = await holdControl(page);
  const { followed: b } = await coldStart(page, fixture, "B 的第一条");
  await until(() => held.arrived);
  await byId(page, "composer").waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-testid="composer"]')?.hasAttribute("aria-busy"));
  await typeMessage(page, "/new");
  await byId(page, "composer").press("Enter");
  await until(async () => { const id = await chatId(page); return id !== null && id !== b; });
  const c = await chatId(page);
  held.release();
  await page.unroute("**/api/sessions/*/control");
  await page.waitForTimeout(2_000);
  assert.equal(await chatId(page), c, "迟到的结果不把页面带回 B");
  assert.equal(await composerText(page), "", "C 的输入框不收到 B 的消息");
  await row(page, b).waitFor();
  await row(page, b).click();
  await until(async () => (await chatId(page)) === b);
  await restored(page, "B 的第一条");
  await conflicts.verify();
});

test("#43 普通错误提示约 8 秒后自动消失，悬停时暂停计时，在标题栏之上占位、不遮住标题栏", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }); if (!s) return;
  const { page, fixture } = s;
  const conflicts = allowConflicts(page, [rejectedPrompt]);
  await newSession(page, fixture);
  await page.route("**/api/sessions/*/control", route => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "rpcRejected", message: "测试用的拒绝" }) }));
  const reject = async () => { await typeMessage(page, "会被拒绝的消息"); await byId(page, "composer").press("Enter"); await restored(page, "会被拒绝的消息"); };

  await reject();
  const toast = page.locator('[data-testid="toast"].error').filter({ hasText: "测试用的拒绝" });
  await toast.waitFor(); const shown = Date.now();
  // 提示列在文档流中占位，位于会话视图之上，把标题栏往下推，与标题栏不重叠（其余位置断言见 web-e2e-toasts）。
  const head = await page.locator(".chat-head").boundingBox(); const box = await toast.boundingBox();
  assert.ok(box.y + box.height <= head.y, `提示（底边 ${box.y + box.height}）应在标题栏（y=${head.y}）上方`);
  await toast.waitFor({ state: "detached", timeout: 15_000 });
  const elapsed = Date.now() - shown;
  assert.ok(elapsed >= 6_000 && elapsed <= 12_000, `约 8 秒后消失，实际 ${elapsed} 毫秒`);

  // 悬停期间不消失，移开后按剩余时间消失；手动关闭照常可用。
  await reject();
  await toast.waitFor(); await toast.hover();
  await page.waitForTimeout(10_000);
  assert.equal(await toast.count(), 1, "悬停期间不消失");
  await page.mouse.move(5, 790);
  await toast.waitFor({ state: "detached", timeout: 12_000 });
  await reject();
  await toast.locator('[aria-label="关闭"]').click();
  assert.equal(await toast.count(), 0);

  // 窗口变窄、标题栏换行时，提示仍在标题栏上方，不与它重叠。
  await page.setViewportSize({ width: 900, height: 800 });
  await reject(); await toast.waitFor();
  const head2 = await page.locator(".chat-head").boundingBox(); const box2 = await toast.boundingBox();
  assert.ok(box2.y + box2.height <= head2.y, "窗口变窄、标题栏换行后提示仍在标题栏上方");
  await conflicts.verify();
});

test("#47 插件的根分组排在项目会话之前，会话很多时不用滚动；插件分组节点仍可折叠", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, { serverOptions: () => ({ plugins: [pluginDir] }) }); if (!s) return;
  const { page, fixture } = s;
  const timestamp = new Date().toISOString();
  for (let i = 0; i < 40; i++) {
    const id = `many-${String(i).padStart(2, "0")}`;
    const entries = [{ type: "session", version: 3, id, cwd: fixture.cwd, timestamp },
      { type: "message", id: id + "-0", parentId: null, timestamp, message: { role: "user", content: `第 ${i} 个会话`, timestamp: Date.now() } }];
    await writeFile(fixture.sessionPath(id), entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  }
  await byId(page, "refresh-tree").click();
  await until(async () => (await byId(page, "session-item").count()) >= 20);
  assert.ok(await byId(page, "session-list").evaluate(el => el.scrollHeight > el.clientHeight), "会话多到侧栏需要滚动");
  const roots = byId(page, "plugin-roots").filter({ hasText: "测试插件" }); await roots.waitFor();
  const order = await page.evaluate(() => {
    const list = document.querySelector('[data-testid="session-list"]');
    return [...list.children].map(child => child.getAttribute("data-testid"));
  });
  assert.ok(order.indexOf("plugin-roots") >= 0 && order.indexOf("plugin-roots") < order.indexOf("project"), "插件分组在项目分组之前：" + order.join(","));
  const list = await byId(page, "session-list").boundingBox(); const rootBox = await roots.boundingBox();
  assert.ok(rootBox.y + rootBox.height <= list.y + list.height, "插件分组在侧栏可见范围内，不需要滚动");
  // 分组节点照常折叠和展开。
  const group = page.locator('[data-node-id="uitest:group:tasks"]');
  await page.locator('[data-node-id="uitest:session:a"]').waitFor();
  await group.locator('[data-testid="twisty"]').click();
  await until(async () => (await page.locator('[data-node-id="uitest:session:a"]').count()) === 0);
  await group.locator('[data-testid="twisty"]').click();
  await page.locator('[data-node-id="uitest:session:a"]').waitFor();
});

test("#48 没有名称时标题取首条消息的第一个非空行，压缩空白，超过 40 个字符截断加“…”；侧栏与标题栏一致", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }); if (!s) return;
  const { page, fixture } = s;
  await newSession(page, fixture);
  const first = "这是一条很长的第一行，" + "用来检查标题的长度限制".repeat(4);
  await byId(page, "composer").fill(first);
  await byId(page, "composer").press("Escape");
  await byId(page, "composer").press("End");
  await page.keyboard.press("Shift+Enter"); await page.keyboard.type("第二行不进入标题");
  await byId(page, "composer").press("Enter");
  await trustWhile(page, async () => await byId(page, "model-button").isVisible());
  await idle(s);
  const expected = [...first].slice(0, 40).join("") + "…";
  await until(async () => (await byId(page, "session-title").textContent()) === expected);
  const id = await chatId(page);
  await until(async () => (await page.locator(`[data-node-id="pane:session:${id}"] .session-label`).textContent().catch(() => null)) === expected);

  // 标题栏与侧栏同一来源：超过一页（50 条）的无名会话取真正的首条消息，只读打开的带名称存档取名称。
  const timestamp = new Date(Date.now() - 120_000).toISOString();
  const write = async (sessionId, messages, name) => {
    const entries = [{ type: "session", version: 3, id: sessionId, cwd: fixture.cwd, timestamp }];
    let parentId = null;
    messages.forEach((content, i) => { const entryId = `${sessionId}-${i}`; entries.push({ type: "message", id: entryId, parentId, timestamp, message: { role: i % 2 ? "assistant" : "user", content, timestamp: Date.now() } }); parentId = entryId; });
    if (name) entries.push({ type: "session_info", id: sessionId + "-name", parentId, timestamp, name });
    await writeFile(fixture.sessionPath(sessionId), entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  };
  await write("long-unnamed", Array.from({ length: 80 }, (_, i) => i ? `第 ${i} 条` : "真正的第一条"));
  await write("named-archive", ["存档里的首条消息", "回复"], "显式名称");
  await byId(page, "refresh-tree").click();
  for (const [sessionId, title] of [["long-unnamed", "真正的第一条"], ["named-archive", "显式名称"]]) {
    const row = page.locator(`[data-node-id="pane:session:${sessionId}"]`);
    await row.waitFor(); assert.equal(await row.locator(".session-label").textContent(), title);
    await row.click();
    await until(async () => (await chatId(page)) === sessionId);
    await until(async () => (await byId(page, "session-title").textContent()) === title);
  }
  // 快照只带最后一页：首条消息不在已显示的消息中，标题栏仍是它。
  await page.locator(`[data-node-id="pane:session:long-unnamed"]`).click();
  await until(async () => (await chatId(page)) === "long-unnamed");
  await page.locator(".messages").getByText("第 78 条", { exact: true }).waitFor();
  assert.equal(await page.locator(".messages").getByText("真正的第一条", { exact: true }).count(), 0, "首条消息不在最后一页");
  assert.equal(await byId(page, "session-title").textContent(), "真正的第一条");
  // 读取更早的消息后标题不变。
  await page.locator(".load-older").click();
  await page.locator(".messages").getByText("第 28 条", { exact: true }).waitFor();
  assert.equal(await byId(page, "session-title").textContent(), "真正的第一条");
});
