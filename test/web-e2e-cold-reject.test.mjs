// #42：新会话冷启动时第一条消息被拒绝。服务端在错误中报告冷启动换成的新会话（sessionId），发送页一直开着、没有切走时
// 内容放回新会话的输入框；刷新、切走、另一个标签页保持原有行为（architecture.md“提交即清空”）。原会话的待放回记录在拒绝到达时
// 就写入，新会话的输入框在发送页挂载、取走内容后才删除。
import test from "node:test";
import assert from "node:assert/strict";
import { writeFile, utimes } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { providerPath, until } from "./fixtures/helpers.mjs";
import { snapshot, control } from "./fixtures/client.mjs";
import { byId, observePage, records, secondTab, setup } from "./fixtures/web-e2e.mjs";

const chatId = page => page.evaluate(() => document.querySelector('[data-testid="chat"]')?.getAttribute("data-session-id") ?? null);
const toasts = async page => byId(page, "toast").allTextContents();
const requests = async s => (await records(s.fixture.env.FAKE_REQUEST_LOG)).filter(row => row.kind === "request");
/** 1×1 PNG。 */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
/**
 * 不加载测试 provider：pi 正常启动，但没有可用的模型。冷启动后只有文字的第一条消息被 pi 拒绝（pi 1.10 提示
 * “No API key found for the selected model”），带图片的被服务端按模型不支持图片拒绝。两者都在冷启动换了会话 id 之后才返回。
 */
const noModel = errors => ({ allowedErrors: errors, serverOptions: () => ({ extraExtensions: [] }) });
const script = { fallback: { segments: [{ type: "text", text: "不得调用" }] } };
const piRejected = /No API key found|No model selected/;
const imageRejected = /当前模型不支持图片/;
const restoredNote = /取回的消息已放回输入框/;
const isControl = response => /\/api\/sessions\/[^/]+\/control$/.test(new URL(response.url()).pathname);
const snapshotId = url => decodeURIComponent(new URL(url).pathname.split("/")[3]);

/** 等待期间出现项目信任询问时同意。 */
const trustWhile = (page, done, timeout = 30_000) => until(async () => {
  if (await byId(page, "trust-yes").isVisible()) await byId(page, "trust-yes").click({ timeout: 3000 }).catch(() => {});
  return done();
}, timeout);
/** 新建会话并输入文字（image 为真时再加一张图片），不发送；返回新建时的会话 id 和输入框内容（含图片的 assetId）。 */
async function prepare(page, fixture, text, image = false) {
  await byId(page, "new-session").click();
  await byId(page, "new-session-cwd").fill(fixture.cwd);
  await byId(page, "new-session-create").click();
  await byId(page, "composer").waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-testid="net-banner"]'));
  const original = await chatId(page);
  await byId(page, "composer").fill(text);
  if (image) {
    await byId(page, "image-input").setInputFiles({ name: "dot.png", mimeType: "image/png", buffer: PNG });
    await page.locator('[data-testid="composer"] .chip').waitFor();
  }
  const expected = await composerContent(page);
  assert.equal(expected.assets.length, image ? 1 : 0);
  return { original, expected };
}
async function submit(page) {
  await byId(page, "send").click();
  await page.waitForFunction(() => document.querySelector('[data-testid="composer"]')?.hasAttribute("aria-busy"));
}
/** 输入框的文字、图片节点的 assetId 和提交状态。 */
const composerContent = page => page.evaluate(() => {
  const el = document.querySelector('[data-testid="composer"]');
  return el ? { text: el.textContent, assets: [...el.querySelectorAll(".chip")].map(chip => chip.dataset.assetId), busy: el.hasAttribute("aria-busy") } : null;
});
const empty = { text: "", assets: [], busy: false };
/** 本页 localStorage 中的待放回记录和在途记录。 */
const leftovers = page => page.evaluate(() => Object.keys(localStorage).filter(key => /^pi-pane\.(restored|inflight)\./.test(key)));
/** 会话的待放回记录（键中的 id 只含字母、数字、“_”“-”时原样）。 */
const restoredOf = async (page, id) => (await leftovers(page)).filter(key => key.startsWith(`pi-pane.restored.${id}.`));
const inflightOf = async (page, id) => (await leftovers(page)).filter(key => key.startsWith(`pi-pane.inflight.${id}.`));
/** 写一个已有存档（修改时间设为很久以前，启动时不当作正在别处运行）。 */
async function archive(fixture, id, text) {
  const file = fixture.sessionPath(id); const timestamp = new Date().toISOString();
  await writeFile(file, [{ type: "session", version: 3, id, cwd: fixture.cwd, timestamp },
    { type: "message", id: `${id}-0`, parentId: null, timestamp, message: { role: "user", content: text, timestamp: Date.now() } }].map(entry => JSON.stringify(entry)).join("\n") + "\n");
  await utimes(file, new Date(0), new Date(0));
  return file;
}
async function openArchived(page, text) {
  await byId(page, "refresh-tree").click();
  await byId(page, "session-item").filter({ hasText: text }).click();
  await byId(page, "composer").waitFor();
}
/** 拒绝提示恰好一次、放回提示至多一次、没有其他提示。 */
async function assertToasts(page, reason) {
  const shown = await toasts(page);
  assert.equal(shown.filter(item => reason.test(item)).length, 1, "拒绝提示只出现一次：" + JSON.stringify(shown));
  assert.ok(shown.filter(item => restoredNote.test(item)).length <= 1, "放回提示至多一次：" + JSON.stringify(shown));
  assert.equal(shown.filter(item => !reason.test(item) && !restoredNote.test(item)).length, 0, "没有其他提示：" + JSON.stringify(shown));
}
const pageState = async page => JSON.stringify({ id: await chatId(page), content: await composerContent(page), toasts: await toasts(page), storage: await leftovers(page) });

for (const [label, image, reason, status] of [["文字被 pi 拒绝", false, piRejected, 409], ["文字和图片被服务端拒绝", true, imageRejected, 400]]) {
  test(`#42 冷启动的第一条消息（${label}）：跟随新会话，原内容放回输入框，提示一次拒绝原因`, { timeout: 120_000 }, async t => {
    const s = await setup(t, script, noModel([new RegExp(`status of ${status}`)])); if (!s) return;
    const { page, fixture } = s;
    const { original, expected } = await prepare(page, fixture, "冷启动的第一条消息", image);
    await submit(page);
    try {
      await trustWhile(page, async () => { const id = await chatId(page); return id && id !== original && JSON.stringify(await composerContent(page)) === JSON.stringify(expected); });
      await until(async () => (await toasts(page)).some(item => reason.test(item)));
    } catch (error) { console.error("没有放回", await pageState(page)); throw error; }
    // 再等一会，确认内容不变、提示不重复。
    await page.waitForTimeout(1500);
    await assertToasts(page, reason);
    assert.deepEqual(await composerContent(page), expected, "原文字和同一张图片（assetId 相同）放回");
    assert.deepEqual(await leftovers(page), [], "原会话不残留待放回记录或在途记录");
    assert.equal((await requests(s)).length, 0, "模型没有被调用");
  });
}

test("#42 拒绝响应先于替换事件到达（WebSocket 推送积压）：由响应跟随到新会话并放回", { timeout: 120_000 }, async t => {
  const s = await setup(t, script, noModel([/status of 409/])); if (!s) return;
  const { page, fixture } = s;
  // 服务端推给页面的帧从替换事件起扣住，拒绝响应处理完之后再按原顺序放行。
  let holding = false; let released = false; const queued = []; let socket;
  await page.routeWebSocket(/\/ws$/, ws => {
    const server = ws.connectToServer(); socket = ws;
    ws.onMessage(message => server.send(message));
    server.onMessage(message => {
      if (!released && !holding && String(message).includes('"pane_session_replaced"')) holding = true;
      if (holding && !released) queued.push(message); else ws.send(message);
    });
  });
  await page.reload();
  await byId(page, "sidebar").waitFor();
  const { original, expected } = await prepare(page, fixture, "替换事件之前到达的拒绝");
  let rejected = false;
  page.on("response", response => { if (isControl(response) && response.status() === 409) rejected = true; });
  await submit(page);
  try {
    await trustWhile(page, () => rejected);
    await until(async () => { const id = await chatId(page); return id && id !== original && JSON.stringify(await composerContent(page)) === JSON.stringify(expected); });
  } catch (error) { console.error("没有放回", await pageState(page), JSON.stringify({ holding, queued: queued.length })); throw error; }
  assert.equal(holding, true, "替换事件确实被扣住");
  const landed = await chatId(page);
  released = true; for (const message of queued.splice(0)) socket.send(message);
  await page.waitForTimeout(1500);
  assert.equal(await chatId(page), landed, "迟到的替换事件不再导航");
  assert.deepEqual(await composerContent(page), expected);
  await assertToasts(page, piRejected);
  assert.deepEqual(await leftovers(page), [], "不残留待放回记录或在途记录");
  assert.equal((await requests(s)).length, 0, "模型没有被调用");
});

test("#42 跟随打开新会话时快照请求失败一次：自动重试，打开后放回", { timeout: 120_000 }, async t => {
  const s = await setup(t, script, noModel([/status of 409/, /status of 503/])); if (!s) return;
  const { page, fixture } = s;
  const { original, expected } = await prepare(page, fixture, "快照失败时的第一条消息");
  let failed = false;
  await page.route("**/api/sessions/*/snapshot", async route => {
    if (!failed && snapshotId(route.request().url()) !== original) { failed = true; await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "injected", message: "注入的快照失败" }) }); }
    else await route.continue();
  });
  await submit(page);
  try {
    await trustWhile(page, async () => { const id = await chatId(page); return id && id !== original && JSON.stringify(await composerContent(page)) === JSON.stringify(expected); });
  } catch (error) { console.error("没有放回", await pageState(page), JSON.stringify({ failed })); throw error; }
  assert.equal(failed, true, "新会话的第一次快照请求失败过");
  await page.waitForTimeout(1500);
  await assertToasts(page, piRejected);
  assert.deepEqual(await composerContent(page), expected);
  assert.deepEqual(await leftovers(page), []);
  assert.equal((await requests(s)).length, 0, "模型没有被调用");
});

for (const away of ["切到别的会话", "刷新页面"]) test(`#42 新会话还在加载时${away}：放回内容退回原会话的待放回记录，回到原会话时放回`, { timeout: 120_000 }, async t => {
  const s = await setup(t, script, noModel([/status of 409/])); if (!s) return;
  const { page, fixture } = s;
  await archive(fixture, "other", "别的会话");
  const { original, expected } = await prepare(page, fixture, `${away}前被拒绝的消息`);
  // 新会话的快照扣住不放：页面停在加载中。
  let landed = null; const gate = new Promise(() => {});
  await page.route("**/api/sessions/*/snapshot", async route => {
    const id = snapshotId(route.request().url());
    if (id === original || id === "other") return route.continue();
    landed = id; await gate;
  });
  let rejected = false;
  page.on("response", response => { if (isControl(response) && response.status() === 409) rejected = true; });
  await submit(page);
  await trustWhile(page, () => rejected && landed);
  await page.waitForTimeout(500);
  assert.equal(await chatId(page), null, "新会话还在加载");
  await until(async () => (await toasts(page)).some(item => piRejected.test(item)));
  // 拒绝到达时就写入原会话的待放回记录（与原有行为相同），不等切走或 pagehide。
  assert.equal((await restoredOf(page, original)).length, 1, "原会话的待放回记录：" + await pageState(page));
  if (away === "切到别的会话") {
    await byId(page, "session-item").filter({ hasText: "别的会话" }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="chat"]')?.dataset.sessionId === "other");
    await byId(page, "composer").waitFor();
    // 原会话的待放回记录还在，别的会话的输入框不变。
    assert.equal((await restoredOf(page, original)).length, 1, "原会话的待放回记录：" + await pageState(page));
    assert.deepEqual(await composerContent(page), empty);
    // 回到原会话（它不在列表中，按上次打开的会话重新载入）。
    await page.evaluate(id => sessionStorage.setItem("pi-pane.lastSession", id), original);
  }
  // 刷新：新会话没有打开过，刷新后回到原会话，取回它的待放回记录。
  await page.reload();
  await page.waitForFunction(id => document.querySelector('[data-testid="chat"]')?.dataset.sessionId === id, original);
  try { await until(async () => JSON.stringify(await composerContent(page)) === JSON.stringify(expected)); }
  catch (error) { console.error("原会话没有放回", await pageState(page)); throw error; }
  await until(async () => (await toasts(page)).some(item => restoredNote.test(item)));
  assert.deepEqual(await leftovers(page), [], "待放回记录已取走");
  assert.equal((await requests(s)).length, 0, "模型没有被调用");
});

test("#42 新会话还在加载时另一个标签页先打开它：内容只放回发送页", { timeout: 120_000 }, async t => {
  const s = await setup(t, script, noModel([/status of 409/])); if (!s) return;
  const { page, fixture } = s;
  const { original, expected } = await prepare(page, fixture, "两个标签页时的第一条消息");
  // 第二页打开同一个新会话（按上次打开的会话载入）。
  const other = observePage(await s.context.newPage()); s.pages.push(other); other.setDefaultTimeout(15_000);
  await other.addInitScript(id => { if (!sessionStorage.getItem("pi-pane.lastSession")) sessionStorage.setItem("pi-pane.lastSession", id); }, original);
  await other.goto(s.server.origin);
  await other.waitForFunction(id => document.querySelector('[data-testid="chat"]')?.dataset.sessionId === id, original);
  await byId(other, "composer").waitFor();
  // 发送页的新会话快照扣住，拒绝响应在服务端返回后扣住，都等另一页离开原会话、打开新会话之后才放行。
  // （另一页仍挂着原会话时，它按原有行为取走原会话的待放回记录，属于范围外。）
  let release; const gate = new Promise(resolve => { release = resolve; }); let answered = false;
  await page.route("**/api/sessions/*/snapshot", async route => {
    if (snapshotId(route.request().url()) !== original) await gate;
    await route.continue();
  });
  await page.route("**/api/sessions/*/control", async route => {
    const response = await route.fetch(); answered = true;
    await gate; await route.fulfill({ response });
  });
  try {
    await submit(page);
    await trustWhile(page, async () => answered && await byId(other, "replaced-banner").isVisible());
    await byId(other, "replaced-banner").locator("button").click();
    await other.waitForFunction(id => { const v = document.querySelector('[data-testid="chat"]')?.dataset.sessionId; return v && v !== id; }, original);
    await byId(other, "composer").waitFor();
  } finally { release(); }
  try { await until(async () => (await chatId(page)) === await chatId(other) && JSON.stringify(await composerContent(page)) === JSON.stringify(expected)); }
  catch (error) { console.error("发送页没有放回", await pageState(page)); throw error; }
  await page.waitForTimeout(1500);
  await assertToasts(page, piRejected);
  assert.deepEqual(await composerContent(other), empty, "另一页的输入框不放回：" + await pageState(other));
  assert.deepEqual((await toasts(other)).filter(item => /放回/.test(item) || piRejected.test(item)), [], "另一页没有放回或拒绝提示");
  assert.deepEqual(await leftovers(page), []);
});

test("#42 已有存档被拒绝前另一标签页 /clone：不把内容交给副本，保持原有行为", { timeout: 120_000 }, async t => {
  const s = await setup(t, script, noModel([/status of 409/])); if (!s) return;
  const { page, fixture } = s;
  await archive(fixture, "archived", "已有存档");
  await openArchived(page, "已有存档");
  assert.equal(await chatId(page), "archived");
  const other = await secondTab(s);
  // 发送页的拒绝响应在服务端返回后扣住，另一页复制会话、发送页跟到副本后再交给页面。
  let release; const held = new Promise(resolve => { release = resolve; }); let answered = false;
  await page.route("**/api/sessions/*/control", async route => {
    const response = await route.fetch(); answered = true;
    await held; await route.fulfill({ response });
  });
  try {
    await byId(page, "composer").fill("存档中被拒绝的消息");
    await submit(page);
    await trustWhile(page, () => answered);
    await until(async () => (await snapshot(s.server, "archived")).hosted === true);
    await until(async () => {
      if (await chatId(other) !== "archived") return true;
      if (await byId(other, "send").isDisabled()) { await byId(other, "composer").fill("/clone"); await byId(other, "composer").press("Escape"); }
      if (!(await byId(other, "send").isDisabled())) await byId(other, "send").click();
      await other.waitForTimeout(1000);
      return await chatId(other) !== "archived";
    }, 30_000);
    const copy = await chatId(other);
    await until(async () => (await chatId(page)) === copy);
    await byId(page, "composer").waitFor();
  } finally { release(); await page.unrouteAll({ behavior: "wait" }); }
  await page.waitForTimeout(1500);
  assert.deepEqual(await composerContent(page), empty, "副本的输入框不放回：" + await pageState(page));
  assert.deepEqual((await toasts(page)).filter(item => piRejected.test(item) || /放回/.test(item)), [], "副本中不提示");
  assert.equal((await restoredOf(page, "archived")).length, 1, "内容照原有行为交给原会话");
});

test("#42 未启动的存档中扩展命令切到别的会话后停止：不把命令交给切到的会话，保持原有行为", { timeout: 120_000 }, async t => {
  const commands = fileURLToPath(new URL("./fixtures/session-commands.ts", import.meta.url));
  const s = await setup(t, script, { allowedErrors: [/status of 409/, /status of 50\d/], serverOptions: () => ({ extraExtensions: [providerPath, commands] }) }); if (!s) return;
  const { page, fixture } = s;
  await archive(fixture, "archived", "已有存档");
  const target = await archive(fixture, "target", "扩展切到的会话");
  await openArchived(page, "已有存档");
  const text = "/pane-test-resume-hang " + target;
  await byId(page, "composer").fill(text);
  await byId(page, "composer").press("Escape");
  await submit(page);
  await trustWhile(page, async () => (await chatId(page)) === "target");
  await byId(page, "composer").waitFor();
  // 扩展挂起时由另一个客户端停止切到的会话，原请求的结果无法确认。
  const view = await snapshot(s.server, "target");
  const stopped = await control(s.server, view, { type: "stop" });
  assert.equal(stopped.code, 200, JSON.stringify(stopped));
  await until(async () => (await inflightOf(page, "archived")).length === 0);
  await page.waitForTimeout(1500);
  assert.equal(await chatId(page), "target");
  assert.deepEqual(await composerContent(page), empty, "切到的会话的输入框不放回命令：" + await pageState(page));
  assert.deepEqual((await toasts(page)).filter(item => /放回/.test(item)), [], "不提示放回");
  assert.equal((await restoredOf(page, "archived")).length, 1, "命令照原有行为交给原会话");
});

test("#42 冷启动的拒绝响应到达前切到别的会话：保持原有行为，别的会话不放回、不提示", { timeout: 120_000 }, async t => {
  const s = await setup(t, script, noModel([/status of 409/])); if (!s) return;
  const { page, fixture } = s;
  await archive(fixture, "other", "别的会话");
  await byId(page, "refresh-tree").click();
  let release; const held = new Promise(resolve => { release = resolve; }); let answered = false;
  // 拒绝响应在服务端返回后扣住，切走之后再交给页面。
  await page.route("**/api/sessions/*/control", async route => {
    const response = await route.fetch(); answered = true;
    await held; await route.fulfill({ response });
  });
  try {
    const { original } = await prepare(page, fixture, "切走前发出的消息");
    await submit(page);
    await trustWhile(page, async () => answered && (await chatId(page)) !== original);
    await byId(page, "session-item").filter({ hasText: "别的会话" }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="chat"]')?.dataset.sessionId === "other");
    await byId(page, "composer").waitFor();
    release();
    await until(async () => (await inflightOf(page, original)).length === 0);
    await page.waitForTimeout(1500);
    assert.equal(await chatId(page), "other");
    assert.deepEqual(await composerContent(page), empty, "别的会话的输入框不放回");
    assert.deepEqual((await toasts(page)).filter(item => piRejected.test(item) || /放回/.test(item)), [], "别的会话中不提示");
    assert.equal((await restoredOf(page, original)).length, 1, "内容照原有行为交给原会话");
    assert.equal((await requests(s)).length, 0, "模型没有被调用");
  } finally { release(); await page.unrouteAll({ behavior: "wait" }); }
});

test("#42 冷启动的拒绝响应到达前刷新页面：保持原有行为，回到跟随到的同一个新会话，输入框为空", { timeout: 120_000 }, async t => {
  const s = await setup(t, script, noModel([/status of 409/])); if (!s) return;
  const { page, fixture } = s;
  let answered = false;
  // 拒绝响应在服务端返回后一直不交给页面（不撤销拦截，撤销会把请求放行到服务端），刷新时请求随页面取消。
  await page.route("**/api/sessions/*/control", async route => { await route.fetch(); answered = true; await new Promise(() => {}); });
  const { original } = await prepare(page, fixture, "刷新前发出的消息");
  await submit(page);
  await trustWhile(page, async () => { const id = await chatId(page); return answered && id && id !== original; });
  const landed = await chatId(page);
  await byId(page, "composer").waitFor();
  await page.waitForTimeout(500);
  assert.deepEqual(await composerContent(page), empty, "刷新前响应还没有交给页面");
  await page.reload();
  await page.waitForFunction(id => document.querySelector('[data-testid="chat"]')?.dataset.sessionId === id, landed);
  await byId(page, "composer").waitFor();
  await page.waitForTimeout(1500);
  assert.equal(await chatId(page), landed, "刷新后回到跟随到的同一个新会话");
  assert.deepEqual(await composerContent(page), empty, "新会话的输入框不放回（原有行为）");
  assert.deepEqual((await toasts(page)).filter(item => piRejected.test(item) || /放回/.test(item)), [], "不提示");
  assert.equal((await inflightOf(page, original)).length, 1, "原会话的在途记录照原有行为保留");
  assert.equal((await requests(s)).length, 0, "模型没有被调用");
});

/** 新会话的快照请求按 handler 处理（原会话和 keep 中的照常放行）；返回 { landed() } 取新会话 id。 */
async function routeSnapshots(page, original, handler, keep = []) {
  let landed = null;
  await page.route("**/api/sessions/*/snapshot", async route => {
    const id = snapshotId(route.request().url());
    if (id === original || keep.includes(id)) return route.continue();
    landed = id;
    try { await handler(route); } catch { /* 请求已被页面中止（超时或页面关闭）。 */ }
  });
  return { landed: () => landed };
}
const unavailable = route => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "injected", message: "注入的快照失败" }) });
/** 渲染进程被终止（不派发 pagehide），之后在同一浏览器上下文中新开一页，打开 lastSession 指定的会话。 */
async function crashAndReopen(s, page, lastSession) {
  const cdp = await s.context.newCDPSession(page);
  const crashed = new Promise(resolve => page.once("crash", resolve));
  void cdp.send("Page.crash").catch(() => {});
  await crashed;
  s.pages.splice(s.pages.indexOf(page), 1);
  const next = observePage(await s.context.newPage()); s.pages.push(next); next.setDefaultTimeout(15_000);
  await next.addInitScript(id => { if (!sessionStorage.getItem("pi-pane.lastSession")) sessionStorage.setItem("pi-pane.lastSession", id); }, lastSession);
  await next.goto(s.server.origin);
  await next.waitForFunction(id => document.querySelector('[data-testid="chat"]')?.dataset.sessionId === id, lastSession);
  await byId(next, "composer").waitFor();
  return next;
}

test("#42 放回新会话的输入框后渲染进程被终止：重开新会话时取回（输入框已立即保存）", { timeout: 120_000 }, async t => {
  const s = await setup(t, script, noModel([/status of 409/])); if (!s) return;
  const { page, fixture } = s;
  const { original, expected } = await prepare(page, fixture, "放回后渲染进程被终止");
  await submit(page);
  await trustWhile(page, async () => { const id = await chatId(page); return id && id !== original && JSON.stringify(await composerContent(page)) === JSON.stringify(expected); });
  const landed = await chatId(page);
  await page.waitForTimeout(300);
  const next = await crashAndReopen(s, page, landed);
  try { await until(async () => JSON.stringify(await composerContent(next)) === JSON.stringify(expected), 20_000); }
  catch (error) { console.error("没有取回", await pageState(next)); throw error; }
  assert.deepEqual(await restoredOf(next, original), [], "原会话不再留一份");
});

test("#42 新会话还在加载时渲染进程被终止：拒绝到达时原会话的待放回记录已写入，回到原会话取回", { timeout: 120_000 }, async t => {
  const s = await setup(t, script, noModel([/status of 409/])); if (!s) return;
  const { page, fixture } = s;
  const { original, expected } = await prepare(page, fixture, "加载中渲染进程被终止");
  const snapshots = await routeSnapshots(page, original, () => new Promise(() => {}));
  await submit(page);
  await trustWhile(page, async () => snapshots.landed() && (await toasts(page)).some(item => piRejected.test(item)));
  assert.equal(await chatId(page), null, "新会话还在加载");
  // 不等 pagehide：拒绝到达时就写入（与原有行为相同）。
  try { await until(async () => (await restoredOf(page, original)).length === 1, 3000); }
  catch (error) { console.error("原会话没有待放回记录", await pageState(page)); throw error; }
  await page.waitForTimeout(300);
  const next = await crashAndReopen(s, page, original);
  try { await until(async () => JSON.stringify(await composerContent(next)) === JSON.stringify(expected)); }
  catch (error) { console.error("原会话没有放回", await pageState(next)); throw error; }
  assert.deepEqual(await leftovers(next), []);
});

test("#42 新会话还在加载时浏览器存储写满：原会话的记录留在内存，关闭页面前提醒", { timeout: 120_000 }, async t => {
  const s = await setup(t, script, noModel([/status of 409/])); if (!s) return;
  const { page, fixture } = s;
  // 待放回记录写入抛配额错误（其他键照常）。
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (globalThis.__paneFull && String(key).startsWith("pi-pane.restored.")) throw new DOMException("配额已满", "QuotaExceededError");
      return setItem.call(this, key, value);
    };
  });
  await page.reload(); await byId(page, "sidebar").waitFor();
  const { original } = await prepare(page, fixture, "存储写满时被拒绝");
  const snapshots = await routeSnapshots(page, original, () => new Promise(() => {}));
  await page.evaluate(() => { globalThis.__paneFull = true; });
  await submit(page);
  await trustWhile(page, async () => snapshots.landed() && (await toasts(page)).some(item => piRejected.test(item)));
  await page.waitForTimeout(500);
  assert.deepEqual(await restoredOf(page, original), [], "写入失败");
  let asked = null;
  page.once("dialog", dialog => { asked = dialog.type(); void dialog.dismiss(); });
  await page.close({ runBeforeUnload: true });
  try { await until(() => asked !== null, 5000); }
  catch (error) { console.error("关闭页面前没有提醒"); throw error; }
  assert.equal(asked, "beforeunload");
  assert.equal(page.isClosed(), false, "取消后页面仍在");
});

test("#42 跟随打开新会话时快照请求一直不返回：到期后显示错误和“重试”，重试打开后放回", { timeout: 150_000 }, async t => {
  const s = await setup(t, script, noModel([/status of 409/, /ERR_|aborted|超时/])); if (!s) return;
  const { page, fixture } = s;
  const { original, expected } = await prepare(page, fixture, "快照挂起时的第一条消息");
  let hang = true; const hung = [];
  const snapshots = await routeSnapshots(page, original, route => hang ? new Promise(() => { hung.push(route); }) : route.continue());
  await submit(page);
  await trustWhile(page, async () => snapshots.landed() && (await toasts(page)).some(item => piRejected.test(item)));
  try { await byId(page, "open-retry").waitFor({ timeout: 45_000 }); }
  catch (error) { console.error("没有出现重试", await pageState(page)); throw error; }
  assert.ok(hung.length >= 1, "新会话的快照请求确实挂起");
  assert.equal((await restoredOf(page, original)).length, 1, "原会话的待放回记录兜底");
  hang = false;
  await byId(page, "open-retry").click();
  try { await until(async () => (await chatId(page)) === snapshots.landed() && JSON.stringify(await composerContent(page)) === JSON.stringify(expected)); }
  catch (error) { console.error("重试后没有放回", await pageState(page)); throw error; }
  await page.waitForTimeout(1000);
  await assertToasts(page, piRejected);
  assert.deepEqual(await leftovers(page), [], "原会话的记录移进新会话后删除");
});

test("#42 新会话还在加载时点击侧栏中的它：打开后放回，不退回原会话", { timeout: 120_000 }, async t => {
  const s = await setup(t, script, noModel([/status of 409/])); if (!s) return;
  const { page, fixture } = s;
  const { original, expected } = await prepare(page, fixture, "点击正在加载的新会话");
  const snapshots = await routeSnapshots(page, original, () => new Promise(() => {}));
  await submit(page);
  await trustWhile(page, async () => snapshots.landed() && (await toasts(page)).some(item => piRejected.test(item)));
  assert.equal(await chatId(page), null, "新会话还在加载");
  const row = page.locator(`[data-node-id="pane:session:${snapshots.landed()}"]`);
  try { await row.waitFor({ timeout: 10_000 }); }
  catch (error) { console.error("侧栏中没有新会话", await pageState(page)); throw error; }
  await row.click();
  try { await until(async () => (await chatId(page)) === snapshots.landed() && JSON.stringify(await composerContent(page)) === JSON.stringify(expected)); }
  catch (error) { console.error("没有放回", await pageState(page)); throw error; }
  await page.waitForTimeout(1000);
  await assertToasts(page, piRejected);
  assert.deepEqual(await leftovers(page), []);
});

test("#42 自动重试已放弃后拒绝才到达：原会话的记录兜底，之后重试打开新会话时放回", { timeout: 150_000 }, async t => {
  const s = await setup(t, script, noModel([/status of 409/, /status of 503/])); if (!s) return;
  const { page, fixture } = s;
  const { original, expected } = await prepare(page, fixture, "重试放弃后才被拒绝");
  let failing = true;
  const snapshots = await routeSnapshots(page, original, route => failing ? unavailable(route) : route.continue());
  let release; const held = new Promise(resolve => { release = resolve; }); let answered = false;
  await page.route("**/api/sessions/*/control", async route => {
    const response = await route.fetch(); answered = true;
    await held; await route.fulfill({ response });
  });
  try {
    await submit(page);
    await trustWhile(page, () => answered && snapshots.landed());
    await byId(page, "open-retry").waitFor({ timeout: 45_000 });
  } finally { release(); }
  await until(async () => (await inflightOf(page, original)).length === 0);
  await until(async () => (await toasts(page)).some(item => piRejected.test(item)));
  try { assert.equal((await restoredOf(page, original)).length, 1, "拒绝到达时写入原会话的记录"); }
  catch (error) { console.error(await pageState(page)); throw error; }
  failing = false;
  await byId(page, "open-retry").click();
  try { await until(async () => (await chatId(page)) === snapshots.landed() && JSON.stringify(await composerContent(page)) === JSON.stringify(expected)); }
  catch (error) { console.error("重试后没有放回", await pageState(page)); throw error; }
  await page.waitForTimeout(1000);
  await assertToasts(page, piRejected);
  assert.deepEqual(await leftovers(page), []);
});

test("#42 冷启动发送成功的响应先于替换事件、新会话快照失败：立即结束在途提交，刷新后不取回已送达的消息", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "收到" }] } }, { allowedErrors: [/status of 503/] }); if (!s) return;
  const { page, fixture } = s;
  // 服务端推给页面的帧从替换事件起扣住，使成功响应先到、由响应跟随。
  let holding = false; let released = false; const queued = [];
  await page.routeWebSocket(/\/ws$/, ws => {
    const server = ws.connectToServer();
    ws.onMessage(message => server.send(message));
    server.onMessage(message => {
      if (!released && !holding && String(message).includes('"pane_session_replaced"')) holding = true;
      if (holding && !released) queued.push(message); else ws.send(message);
    });
  });
  await page.reload(); await byId(page, "sidebar").waitFor();
  const { original } = await prepare(page, fixture, "成功送达的第一条消息");
  const snapshots = await routeSnapshots(page, original, unavailable);
  let accepted = false;
  page.on("response", response => { if (isControl(response) && response.status() === 200) response.json().then(body => { if (body.status === "accepted") accepted = true; }).catch(() => {}); });
  await submit(page);
  await trustWhile(page, () => accepted && snapshots.landed());
  assert.equal(holding, true, "替换事件确实被扣住");
  try { await until(async () => (await inflightOf(page, original)).length === 0, 3000); }
  catch (error) { console.error("在途记录没有立即删除", await pageState(page)); throw error; }
  released = true;
  await page.reload();
  await page.waitForFunction(() => document.querySelector('[data-testid="chat"]')?.dataset.sessionId);
  await page.waitForTimeout(2500);
  assert.deepEqual(await composerContent(page), empty, "刷新后不放回已送达的消息：" + await pageState(page));
  assert.deepEqual((await toasts(page)).filter(item => /放回/.test(item)), []);
  assert.deepEqual(await leftovers(page), []);
  assert.equal((await requests(s)).length, 1, "模型只调用一次");
});

test("#42 跟随到新会话后切走再回到它，拒绝才到达：保持原有行为，不放进新会话、不提示", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "收到" }] } }, { allowedErrors: [/status of 409/] }); if (!s) return;
  const { page, fixture } = s;
  await archive(fixture, "other", "别的会话");
  await byId(page, "refresh-tree").click();
  // 新会话要能从侧栏回去，须已写入存档（有回复）。由另一个客户端在原会话冷启动并得到回复；发送页的请求不交给服务端，
  // 最后按服务端对“本请求冷启动后被拒绝”的响应格式回复它（409 rpcRejected，带新会话的 sessionId），只验证页面的归属判断。
  let intercepted = false; let release; const held = new Promise(resolve => { release = resolve; });
  await page.route("**/api/sessions/*/control", async route => {
    if (!/"prompt"/.test(route.request().postData() ?? "")) return route.continue();
    intercepted = true;
    const landed = await held;
    await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "rpcRejected", message: "No API key found（注入的拒绝）", sessionId: landed }) });
  });
  let landed;
  try {
    const { original } = await prepare(page, fixture, "切走再回来之前发出的消息");
    await submit(page);
    await until(() => intercepted);
    const other = control(s.server, await snapshot(s.server, original), { type: "prompt", message: "另一个客户端的消息" });
    await trustWhile(page, async () => { const id = await chatId(page); return id && id !== original; });
    landed = await chatId(page);
    const sent = await other; assert.equal(sent.code, 200, JSON.stringify(sent));
    await until(async () => (await requests(s)).length === 1 && (await snapshot(s.server, landed)).status === "idle");
    await byId(page, "composer").waitFor();
    await byId(page, "session-item").filter({ hasText: "别的会话" }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="chat"]')?.dataset.sessionId === "other");
    await byId(page, "refresh-tree").click();
    await byId(page, "session-item").filter({ hasText: "另一个客户端的消息" }).click();
    await page.waitForFunction(id => document.querySelector('[data-testid="chat"]')?.dataset.sessionId === id, landed);
    await byId(page, "composer").waitFor();
    release(landed);
    await until(async () => (await inflightOf(page, original)).length === 0);
    await page.waitForTimeout(1500);
    assert.equal(await chatId(page), landed);
    assert.deepEqual(await composerContent(page), empty, "新会话的输入框不放回：" + await pageState(page));
    assert.deepEqual((await toasts(page)).filter(item => /No API key|放回/.test(item)), [], "不提示");
    assert.equal((await restoredOf(page, original)).length, 1, "内容照原有行为交给原会话");
  } finally { release(landed); await page.unrouteAll({ behavior: "wait" }); }
});
