import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { requireChrome, launch, open, startWebServer, assertNoPageErrors, consoleText, screenshot } from "./browser.mjs";
import { piFixture, until } from "./helpers.mjs";
import { snapshot } from "./client.mjs";
import { draftKey as restoredDraftKey } from "../../packages/web/src/lib/restored.ts";

export const replyScript = text => ({ fallback: { segments: [{ type: "text", text }] } });
export const slowReply = (text, delayMs = 60) => ({ segments: [{ type: "text", chunks: [...text].map(text => ({ text, delayMs })) }] });
export const byId = (page, id) => page.locator(`[data-testid="${id}"]`);
/** 页面所在标签页的输入框草稿键（按标签页分键，见 packages/web/src/lib/restored.ts 的 draftKey）。 */
export async function draftKey(page, sessionId) {
  const tabId = await page.evaluate(() => sessionStorage.getItem("pi-pane.tab"));
  if (!tabId) throw new Error("页面还没有确定标签页标识");
  return restoredDraftKey(sessionId, tabId);
}

export async function records(file) {
  // 日志按行追加，每行以换行结尾；末尾没有换行的是对方尚未写完的行，留到下次读取。
  try { const text = await readFile(file, "utf8"); return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map(line => JSON.parse(line)); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}

export function observePage(page) {
  page.paneErrors = [];
  page.on("console", message => {
    if (message.type() === "error" || /Content Security Policy/i.test(message.text())) page.paneErrors.push(consoleText(message));
  });
  page.on("pageerror", error => page.paneErrors.push(`pageerror: ${error.message}`));
  return page;
}

export async function setup(t, script, options = {}) {
  const executablePath = requireChrome(t);
  if (!executablePath) return null;
  const fixture = await piFixture(script);
  const state = { fixture, server: null, browser: null, context: null, pages: [], allowedErrors: options.allowedErrors ?? [] };
  t.after(async () => {
    try {
      for (const page of state.pages) {
        if (!t.passed && !page.isClosed()) await screenshot(page, `failure-${t.name.replace(/[^a-z0-9]/gi, "_")}-${state.pages.indexOf(page)}`);
        assertNoPageErrors(page, state.allowedErrors);
      }
    } finally {
      try { await state.browser?.close(); }
      finally { try { await state.server?.close(); } finally { await fixture.cleanup(); } }
    }
  });
  state.server = await startWebServer(fixture, options.serverOptions?.(fixture) ?? {});
  state.browser = await launch(executablePath);
  const { context, page } = await open(state.browser, state.server);
  state.context = context; state.page = page; state.pages.push(page);
  page.setDefaultTimeout(15_000);
  t.diagnostic("Chrome 实际执行：" + state.browser.version());
  return state;
}

export async function newSession(page, fixture) {
  await byId(page, "new-session").click();
  await byId(page, "new-session-cwd").fill(fixture.cwd);
  await byId(page, "new-session-create").click();
  await byId(page, "composer").waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-testid="net-banner"]'));
}

export async function send(page, text, button) {
  await byId(page, "composer").fill(text);
  // 完整命令直接发送，避免将 Enter 解释为补全选择。
  await byId(page, "composer").press("Escape");
  // 上一次控制请求未结束时输入框处于 busy，Enter 不会发送；先等发送按钮可用。
  await page.waitForFunction(() => { const b = document.querySelector('[data-testid="send"],[data-testid="steer"]'); return b && !b.disabled; });
  if (button) await byId(page, button).click(); else await byId(page, "composer").press("Enter");
  await until(async () => {
    if (await byId(page, "trust-yes").isVisible()) await byId(page, "trust-yes").click({ timeout: 3000 }).catch(() => {}); // 询问框重渲染时由外层循环重试
    return await byId(page, "model-button").isVisible() || await byId(page, "ui-dialog").isVisible();
  }, 30_000);
}

export async function sessionView(state, page = state.page) {
  const id = await byId(page, "chat").getAttribute("data-session-id");
  return snapshot(state.server, id);
}

export async function idle(state, page = state.page) {
  return until(async () => {
    const view = await sessionView(state, page);
    return view.status === "idle" && view.inFlight?.phase === "idle" && view;
  }, 30_000);
}

export async function secondTab(state) {
  const page = observePage(await state.context.newPage());
  state.pages.push(page); page.setDefaultTimeout(15_000);
  await page.goto(state.server.origin);
  await byId(page, "sidebar").waitFor();
  const file = (await sessionView(state)).sessionFile;
  await sessionItem(page, file).click();
  await byId(page, "composer").waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-testid="net-banner"]'));
  assert.equal(await byId(page, "chat").getAttribute("data-session-id"), (await sessionView(state)).ref.id);
  return page;
}

/**
 * 在服务端同端口重启之前调用，观察打开主会话 sessionId 的旧页 page。新实例没有登记这个会话时，旧页重连后重发的订阅
 * 收到 resync，重取快照得到一次 404 后回到会话列表。此外还可能有一次 state 查询的 404：重启前的会话事件排定了
 * 200 ms 后的状态刷新（packages/web/src/lib/session.ts 的 scheduleStateRefresh），重启很快时它在重连之后、快照 404
 * 退出会话之前触发，查询落到新实例；refreshState() 收到 404 不写入状态，也不重试。
 *
 * reconnected() 等旧页重连并回到会话列表；verify() 至少在重连 3 秒后断言连接保持、本页在此期间的 404 恰为上述两类，
 * 并只把这几条从本页的错误记录中移除。其他标签页、其他会话、其他查询类型、重启之前或 verify() 之后的 404 仍按错误处理。
 */
export function watchRestart(page, sessionId) {
  assert.deepEqual(page.paneErrors.filter(message => /status of 404/.test(message)), [], "重启前不应有 404");
  const mark = page.paneErrors.length;
  const base = `/api/sessions/${encodeURIComponent(sessionId)}`;
  const sockets = []; page.on("websocket", ws => sockets.push(ws));
  const missing = [];
  page.on("response", response => {
    if (response.status() !== 404) return;
    let type; try { type = response.request().postDataJSON()?.type; } catch { /* GET 没有请求体。 */ }
    missing.push({ path: new URL(response.url()).pathname, ...(type ? { type } : {}) });
  });
  let count = -1; let since = 0;
  return {
    async reconnected() {
      await page.waitForFunction(() => !document.querySelector('[data-testid="net-banner"]'), undefined, { timeout: 30_000 });
      await page.waitForFunction(() => !document.querySelector('[data-testid="chat"]'), undefined, { timeout: 15_000 });
      await byId(page, "sidebar").waitFor();
      count = sockets.length; since = Date.now();
    },
    async verify() {
      assert.ok(count >= 0, "先调用 reconnected()");
      const rest = since + 3000 - Date.now();
      if (rest > 0) await page.waitForTimeout(rest);
      assert.equal(sockets.length, count, "重连后不应反复断线重连");
      assert.ok(count >= 1 && !sockets.at(-1).isClosed(), "重连后的连接保持打开");
      assert.equal(await byId(page, "net-banner").count(), 0);
      const snapshots = missing.filter(item => item.path === base + "/snapshot").length;
      const states = missing.filter(item => item.path === base + "/query" && item.type === "state").length;
      assert.equal(snapshots, 1, "只重取一次快照");
      assert.ok(states <= 1, "至多一次 state 查询落到新实例");
      assert.equal(missing.length, snapshots + states, `不应有其他 404：${JSON.stringify(missing)}`);
      const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const expected = new RegExp(`^console: Failed to load resource: the server responded with a status of 404 \\(Not Found\\) @ http://127\\.0\\.0\\.1:\\d+${escaped}/(snapshot|query)$`);
      const logged = page.paneErrors.slice(mark).filter(message => expected.test(message));
      assert.equal(logged.length, missing.length, "控制台的 404 与响应一一对应");
      page.paneErrors = [...page.paneErrors.slice(0, mark), ...page.paneErrors.slice(mark).filter(message => !expected.test(message))];
      return { snapshots, states };
    },
  };
}

/** 侧栏中对应会话文件的条目；CSS 属性值中的反斜杠和引号需转义（Windows 路径）。 */
export function sessionItem(page, file) {
  const value = file.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return page.locator('[data-testid="session-item"][data-session-file="' + value + '"]');
}
