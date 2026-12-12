// 试用中发现的界面问题（#43、#47、#48）在 Chrome 中的验证。
import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { until } from "./fixtures/helpers.mjs";
import { byId, idle, newSession, setup } from "./fixtures/web-e2e.mjs";
import { allowConflicts, rejectedPrompt } from "./fixtures/conflicts.mjs";

const pluginDir = fileURLToPath(new URL("./fixtures/ui-plugin/", import.meta.url));
const chatId = page => page.evaluate(() => document.querySelector('[data-testid="chat"]')?.getAttribute("data-session-id") ?? null);
const composerText = page => page.evaluate(() => document.querySelector('[data-testid="composer"]')?.innerText ?? null);
/** 输入框提交结束（aria-busy 移除）并且内容等于 text。 */
const restored = (page, text) => until(async () => (await composerText(page)) === text && await page.evaluate(() => !document.querySelector('[data-testid="composer"]')?.hasAttribute("aria-busy")), 30_000);
/** 等待期间出现项目信任询问时同意。 */
const trustWhile = async (page, done) => until(async () => {
  if (await byId(page, "trust-yes").isVisible()) await byId(page, "trust-yes").click({ timeout: 3000 }).catch(() => {});
  return done();
}, 30_000);
async function typeMessage(page, text) {
  await byId(page, "composer").fill(text);
  await byId(page, "composer").press("Escape");
}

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
