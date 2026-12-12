// #42：新会话冷启动时第一条消息被拒绝，发送页一直开着、没有切走时放回新会话的输入框；刷新、切走时保持原有行为
// （architecture.md“提交即清空”）。
import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { until } from "./fixtures/helpers.mjs";
import { byId, newSession, records, setup } from "./fixtures/web-e2e.mjs";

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
const piRejected = /No API key found|No model selected/;
const imageRejected = /当前模型不支持图片/;
const restoredNote = /取回的消息已放回输入框/;

/** 等待期间出现项目信任询问时同意。 */
const trustWhile = (page, done) => until(async () => {
  if (await byId(page, "trust-yes").isVisible()) await byId(page, "trust-yes").click({ timeout: 3000 }).catch(() => {});
  return done();
}, 30_000);
/** 新建会话，输入文字（image 为真时再加一张图片）后发送；返回新建时的会话 id。 */
async function sendFirst(page, fixture, text, image = false) {
  await newSession(page, fixture);
  const original = await chatId(page);
  await byId(page, "composer").fill(text);
  if (image) {
    await byId(page, "image-input").setInputFiles({ name: "dot.png", mimeType: "image/png", buffer: PNG });
    await page.locator('[data-testid="composer"] .chip').waitFor();
  }
  await byId(page, "send").click();
  await page.waitForFunction(() => document.querySelector('[data-testid="composer"]')?.hasAttribute("aria-busy"));
  return original;
}
/** 输入框的文字、图片节点数和提交状态。 */
const composerContent = page => page.evaluate(() => {
  const el = document.querySelector('[data-testid="composer"]');
  return el ? { text: el.textContent, chips: el.querySelectorAll(".chip").length, busy: el.hasAttribute("aria-busy") } : null;
});
/** 本页 localStorage 中残留的待放回记录和在途记录。 */
const leftovers = page => page.evaluate(() => Object.keys(localStorage).filter(key => /^pi-pane\.(restored|inflight)\./.test(key)));

for (const [label, image, reason, status] of [["文字被 pi 拒绝", false, piRejected, 409], ["文字和图片被服务端拒绝", true, imageRejected, 400]]) {
  test(`#42 冷启动的第一条消息（${label}）：跟随新会话，原内容放回输入框，提示一次拒绝原因`, { timeout: 120_000 }, async t => {
    const s = await setup(t, { fallback: { segments: [{ type: "text", text: "不得调用" }] } }, noModel([new RegExp(`status of ${status}`)])); if (!s) return;
    const { page, fixture } = s;
    const text = "冷启动的第一条消息";
    const original = await sendFirst(page, fixture, text, image);
    const expected = { text, chips: image ? 1 : 0, busy: false };
    try {
      await trustWhile(page, async () => { const id = await chatId(page); return id && id !== original && JSON.stringify(await composerContent(page)) === JSON.stringify(expected); });
      await until(async () => (await toasts(page)).some(item => reason.test(item)));
    } catch (error) {
      console.error("没有放回", JSON.stringify({ original, id: await chatId(page), content: await composerContent(page), toasts: await toasts(page), storage: await leftovers(page) }));
      throw error;
    }
    // 再等一会，确认提示不重复，也没有别的提示。新会话的输入框还在加载时，放回经待放回记录交付，另有一次放回提示。
    await page.waitForTimeout(1500);
    const shown = await toasts(page);
    assert.equal(shown.filter(item => reason.test(item)).length, 1, "拒绝提示只出现一次：" + JSON.stringify(shown));
    assert.ok(shown.filter(item => restoredNote.test(item)).length <= 1, "放回提示至多一次：" + JSON.stringify(shown));
    assert.equal(shown.filter(item => !reason.test(item) && !restoredNote.test(item)).length, 0, "没有其他提示：" + JSON.stringify(shown));
    assert.deepEqual(await composerContent(page), expected);
    assert.deepEqual(await leftovers(page), [], "原会话不残留待放回记录或在途记录");
    assert.equal((await requests(s)).length, 0, "模型没有被调用");
  });
}

test("#42 冷启动的拒绝响应到达前切到别的会话：保持原有行为，别的会话不放回、不提示", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "不得调用" }] } }, noModel([/status of 409/])); if (!s) return;
  const { page, fixture } = s;
  // 已保存的会话，作为切走的目标。
  const timestamp = new Date().toISOString();
  await writeFile(fixture.sessionPath("other"), [{ type: "session", version: 3, id: "other", cwd: fixture.cwd, timestamp },
    { type: "message", id: "other-0", parentId: null, timestamp, message: { role: "user", content: "别的会话", timestamp: Date.now() } }].map(entry => JSON.stringify(entry)).join("\n") + "\n");
  await byId(page, "refresh-tree").click();
  let release; const held = new Promise(resolve => { release = resolve; }); let answered = false;
  // 拒绝响应在服务端返回后扣住，切走之后再交给页面。
  await page.route("**/api/sessions/*/control", async route => {
    const response = await route.fetch(); answered = true;
    await held; await route.fulfill({ response });
  });
  try {
    const original = await sendFirst(page, fixture, "切走前发出的消息");
    await trustWhile(page, async () => answered && (await chatId(page)) !== original);
    await byId(page, "session-item").filter({ hasText: "别的会话" }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="chat"]')?.dataset.sessionId === "other");
    await byId(page, "composer").waitFor();
    release();
    await page.waitForTimeout(1500);
    assert.equal(await chatId(page), "other");
    assert.deepEqual(await composerContent(page), { text: "", chips: 0, busy: false }, "别的会话的输入框不放回");
    assert.deepEqual((await toasts(page)).filter(item => piRejected.test(item) || /放回/.test(item)), [], "别的会话中不提示");
    assert.equal((await requests(s)).length, 0, "模型没有被调用");
  } finally { release(); await page.unrouteAll({ behavior: "wait" }); }
});

test("#42 冷启动的拒绝响应到达前刷新页面：保持原有行为，页面正常、没有页面错误", { timeout: 120_000 }, async t => {
  const s = await setup(t, { fallback: { segments: [{ type: "text", text: "不得调用" }] } }, noModel([/status of 409/])); if (!s) return;
  const { page, fixture } = s;
  let answered = false;
  // 拒绝响应在服务端返回后不交给页面，刷新时请求随页面取消。
  await page.route("**/api/sessions/*/control", async route => { await route.fetch(); answered = true; });
  const original = await sendFirst(page, fixture, "刷新前发出的消息");
  await trustWhile(page, async () => answered && (await chatId(page)) !== original);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.reload();
  await byId(page, "composer").waitFor();
  await page.waitForTimeout(1500);
  assert.notEqual(await chatId(page), original, "刷新后打开跟随到的新会话");
  assert.equal((await composerContent(page)).busy, false);
  assert.equal((await requests(s)).length, 0, "模型没有被调用");
});
