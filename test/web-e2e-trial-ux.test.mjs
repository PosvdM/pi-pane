// 试用中发现的界面问题（#47、#48）在 Chrome 中的验证。
import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { until } from "./fixtures/helpers.mjs";
import { byId, idle, newSession, setup } from "./fixtures/web-e2e.mjs";

const pluginDir = fileURLToPath(new URL("./fixtures/ui-plugin/", import.meta.url));
const chatId = page => page.evaluate(() => document.querySelector('[data-testid="chat"]')?.getAttribute("data-session-id") ?? null);
/** 等待期间出现项目信任询问时同意。 */
const trustWhile = async (page, done) => until(async () => {
  if (await byId(page, "trust-yes").isVisible()) await byId(page, "trust-yes").click({ timeout: 3000 }).catch(() => {});
  return done();
}, 30_000);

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
