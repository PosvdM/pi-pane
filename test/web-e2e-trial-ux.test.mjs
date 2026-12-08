// 试用中发现的界面问题（#42、#43、#47、#48）在 Chrome 中的验证。
import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { until } from "./fixtures/helpers.mjs";
import { byId, idle, newSession, setup } from "./fixtures/web-e2e.mjs";
import { batchPrefix, draftPrefix } from "../packages/web/src/lib/restored.ts";

const pluginDir = fileURLToPath(new URL("./fixtures/ui-plugin/", import.meta.url));
/** 被拒绝的发送在控制台留下 409 的资源加载错误。 */
const rejected = { allowedErrors: [/status of 409/] };
const chatId = page => page.evaluate(() => document.querySelector('[data-testid="chat"]')?.getAttribute("data-session-id") ?? null);
const composerText = page => page.evaluate(() => document.querySelector('[data-testid="composer"]')?.innerText ?? null);
const errorToasts = async page => (await page.locator('[data-testid="toast"].error').allTextContents()).join("\n");
/** 输入框提交结束（aria-busy 移除）并且内容等于 text。 */
const restored = (page, text) => until(async () => (await composerText(page)) === text && await page.evaluate(() => !document.querySelector('[data-testid="composer"]')?.hasAttribute("aria-busy")), 30_000);
/** 本页 localStorage 中某个会话的草稿与待放回记录键。 */
const recordsOf = (page, id) => page.evaluate(([drafts, batches]) => Object.keys(localStorage).filter(key => key.startsWith(drafts) || key.startsWith(batches)), [draftPrefix(id), batchPrefix(id)]);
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
  const s = await setup(t, { noApiKey: true, fallback: { segments: [{ type: "text", text: "不应回复" }] } }, rejected); if (!s) return;
  const { page, fixture } = s;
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
});

test("#42 拒绝响应先于会话替换事件到达：消息先放回原输入框，跟随到新会话后随草稿并入新会话的输入框", { timeout: 120_000 }, async t => {
  const s = await setup(t, { noApiKey: true, fallback: { segments: [{ type: "text", text: "不应回复" }] } }, rejected); if (!s) return;
  const { page, fixture } = s;
  // 扣住 pane_session_replaced 及其后的全部推送，直到拒绝响应已交给页面，再按原顺序放行。
  let holding = true; const held = []; let deliver = null;
  await page.routeWebSocket(/\/ws$/, ws => {
    const server = ws.connectToServer();
    server.onMessage(message => {
      if (holding && (held.length || String(message).includes("pane_session_replaced"))) { held.push(message); return; }
      ws.send(message);
    });
    deliver = () => { holding = false; for (const message of held.splice(0)) ws.send(message); };
  });
  await page.reload(); await byId(page, "sidebar").waitFor();
  await newSession(page, fixture);
  const provisional = await chatId(page);
  await typeMessage(page, "先到的拒绝");
  await byId(page, "composer").press("Enter");
  await trustWhile(page, async () => held.length > 0 && (await composerText(page)) === "先到的拒绝");
  await restored(page, "先到的拒绝");
  assert.equal(await chatId(page), provisional, "替换事件放行前仍在原会话");
  await until(async () => /API key/i.test(await errorToasts(page)));
  // 用户在等待期间又写了几个字；放行替换事件后跟随到新会话，输入框内容一并带过去。
  await byId(page, "composer").press("End"); await page.keyboard.type("，补充");
  deliver();
  await until(async () => { const id = await chatId(page); return id !== null && id !== provisional; });
  await restored(page, "先到的拒绝，补充");
  assert.deepEqual(await recordsOf(page, provisional), []);
});

test("#43 普通错误提示约 8 秒后自动消失，悬停时暂停计时，不遮住标题栏的按钮", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "好的" }] } }, rejected); if (!s) return;
  const { page, fixture } = s;
  await newSession(page, fixture);
  await page.route("**/api/sessions/*/control", route => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "rpcRejected", message: "测试用的拒绝" }) }));
  const reject = async () => { await typeMessage(page, "会被拒绝的消息"); await byId(page, "composer").press("Enter"); await restored(page, "会被拒绝的消息"); };

  await reject();
  const toast = page.locator('[data-testid="toast"].error').filter({ hasText: "测试用的拒绝" });
  await toast.waitFor(); const shown = Date.now();
  // 提示列从标题栏下方开始，与标题栏不重叠。
  const head = await page.locator(".chat-head").boundingBox(); const box = await toast.boundingBox();
  assert.ok(box.y >= head.y + head.height, `提示（y=${box.y}）应在标题栏（底边 ${head.y + head.height}）下方`);
  await toast.waitFor({ state: "detached", timeout: 15_000 });
  const elapsed = Date.now() - shown;
  assert.ok(elapsed >= 7_000 && elapsed <= 11_000, `约 8 秒后消失，实际 ${elapsed} 毫秒`);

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

  // 窗口变窄时标题栏可能换行，提示列随标题栏的底边下移。
  await page.setViewportSize({ width: 900, height: 800 });
  await reject(); await toast.waitFor();
  const head2 = await page.locator(".chat-head").boundingBox(); const box2 = await toast.boundingBox();
  assert.ok(box2.y >= head2.y + head2.height, "窗口变窄、标题栏换行后提示仍在标题栏下方");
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
});
