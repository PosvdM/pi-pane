// #42：新会话冷启动时第一条消息被拒绝。服务端在错误中报告冷启动换成的新会话（sessionId），发送页一直开着、没有切走时
// 内容放回新会话的输入框；刷新、切走、另一个标签页保持原有行为（architecture.md“提交即清空”）。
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
  if (away === "切到别的会话") {
    await byId(page, "session-item").filter({ hasText: "别的会话" }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="chat"]')?.dataset.sessionId === "other");
    await byId(page, "composer").waitFor();
    // 切走时立即写入原会话的待放回记录（与原有行为相同），别的会话的输入框不变。
    assert.equal((await restoredOf(page, original)).length, 1, "原会话的待放回记录：" + await pageState(page));
    assert.deepEqual(await composerContent(page), empty);
    // 回到原会话（它不在列表中，按上次打开的会话重新载入）。
    await page.evaluate(id => sessionStorage.setItem("pi-pane.lastSession", id), original);
  }
  // 刷新：pagehide 时写入原会话的待放回记录；新会话没有打开过，刷新后回到原会话。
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
  // 发送页的新会话快照扣住，直到另一页打开新会话、拒绝响应到达之后。
  let release; const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/api/sessions/*/snapshot", async route => {
    if (snapshotId(route.request().url()) !== original) await gate;
    await route.continue();
  });
  let rejected = false;
  page.on("response", response => { if (isControl(response) && response.status() === 409) rejected = true; });
  try {
    await submit(page);
    await trustWhile(page, async () => rejected && await byId(other, "replaced-banner").isVisible());
    await byId(other, "replaced-banner").locator("button").click();
    await other.waitForFunction(id => { const v = document.querySelector('[data-testid="chat"]')?.dataset.sessionId; return v && v !== id; }, original);
    await byId(other, "composer").waitFor();
    await other.waitForTimeout(1500);
    assert.deepEqual(await composerContent(other), empty, "另一页的输入框不放回：" + await pageState(other));
  } finally { release(); }
  try { await until(async () => (await chatId(page)) === await chatId(other) && JSON.stringify(await composerContent(page)) === JSON.stringify(expected)); }
  catch (error) { console.error("发送页没有放回", await pageState(page)); throw error; }
  await page.waitForTimeout(1500);
  await assertToasts(page, piRejected);
  assert.deepEqual(await composerContent(other), empty);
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
