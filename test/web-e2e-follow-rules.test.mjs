// 第三轮审查后改成结构性的跟随规则（architecture.md“会话切换”）在 Chrome 中的验证：
// 一个用户动作只用一个 requestId；每个控制请求都登记、去向与发起会话不同就跟随；sessionStorage 中的登记只属于写入它的标签页。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { until } from "./fixtures/helpers.mjs";
import { request, snapshot } from "./fixtures/client.mjs";
import { allowConflicts, notHostedQuery } from "./fixtures/conflicts.mjs";
import { byId, newSession, observePage, setup } from "./fixtures/web-e2e.mjs";
import { batchPrefix, draftPrefix, flightPrefix } from "../packages/web/src/lib/restored.ts";

const reply = { fallback: { segments: [{ type: "text", text: "好的" }] } };
const chatId = page => page.evaluate(() => document.querySelector('[data-testid="chat"]')?.getAttribute("data-session-id") ?? null);
const composerText = page => page.evaluate(() => document.querySelector('[data-testid="composer"]')?.innerText ?? null);
const recordsOf = (page, id) => page.evaluate(prefixes => Object.keys(localStorage).filter(key => prefixes.some(prefix => key.startsWith(prefix))), [draftPrefix(id), batchPrefix(id), flightPrefix(id)]);
async function typeText(page, text) { await byId(page, "composer").fill(text); await byId(page, "composer").press("Escape"); }
const trustWhile = (page, done) => until(async () => { if (await byId(page, "trust-yes").isVisible()) await byId(page, "trust-yes").click({ timeout: 3000 }).catch(() => {}); return done(); }, 30_000);
/** 页面停在托管中、可以写入、不是 from 的会话上，并且停住不动；返回这个会话 id。 */
async function settlesOnHosted(s, page, from) {
  const hostedHere = async () => { const id = await chatId(page); if (!id || id === from) return false; const view = await snapshot(s.server, id); return view.hosted && !view.readonly && id; };
  return trustWhile(page, async () => { const first = await hostedHere(); if (!first) return false; await page.waitForTimeout(1_000); return (await hostedHere()) === first && first; });
}

test("第三轮 P0：新建会话执行 /compact 自定义指令，冷启动后被拒：在途记录与控制请求同一个 requestId，原文放回服务端记录的去向会话", { timeout: 120_000 }, async t => {
  const s = await setup(t, reply); if (!s) return;
  const { page, fixture } = s;
  // 空会话不能压缩，pi 拒绝；此外只有换绑时页面自己的查询可能碰上 notHosted。
  const conflicts = allowConflicts(page, [notHostedQuery(), { path: /^\/api\/sessions\/[^/]+\/control$/, kind: "compact", error: "rpcRejected" }]);
  await newSession(page, fixture);
  const provisional = await chatId(page);
  const flights = [];
  const sent = page.waitForRequest(r => r.url().endsWith("/control") && r.postDataJSON()?.command?.type === "compact", { timeout: 30_000 });
  await typeText(page, "/compact 自定义指令");
  await byId(page, "composer").press("Enter");
  // 提交时写入的在途记录（记在临时会话名下）。
  flights.push(...await page.evaluate(prefix => Object.keys(localStorage).filter(key => key.startsWith(prefix)).map(key => JSON.parse(localStorage.getItem(key))), flightPrefix(provisional)));
  const { requestId } = (await sent).postDataJSON();
  assert.equal(flights.length, 1, "提交时写入一条在途记录");
  assert.equal(flights[0].requestId, requestId, "在途记录的 requestId 就是服务端收到的控制请求的 requestId");
  const landed = await trustWhile(page, async () => { const l = (await request(s.server, "/api/requests/" + requestId)).value; return l.settled && l.sessionId; });
  assert.notEqual(landed, provisional, "服务端为压缩冷启动，去向是新会话");
  await until(async () => (await chatId(page)) === landed && (await composerText(page)) === "/compact 自定义指令" && await page.evaluate(() => !document.querySelector('[data-testid="composer"]')?.hasAttribute("aria-busy")), 30_000);
  assert.deepEqual(await recordsOf(page, provisional), [], "临时会话名下不留记录");
  await conflicts.verify();
});

test("第三轮 P1：新建会话先执行 /name 标题，服务端冷启动后页面跟随到托管的新会话，可以继续输入", { timeout: 120_000 }, async t => {
  const s = await setup(t, reply); if (!s) return;
  const { page, fixture } = s;
  const conflicts = allowConflicts(page, [notHostedQuery()]);
  await newSession(page, fixture);
  const provisional = await chatId(page);
  const sent = page.waitForRequest(r => r.url().endsWith("/control") && r.postDataJSON()?.command?.type === "set_session_name", { timeout: 30_000 });
  await typeText(page, "/name 标题");
  await byId(page, "composer").press("Enter");
  const { requestId } = (await sent).postDataJSON();
  const final = await settlesOnHosted(s, page, provisional);
  assert.deepEqual((await request(s.server, "/api/requests/" + requestId)).value, { sessionId: final, settled: true }, "停在服务端记录的去向");
  assert.equal(await byId(page, "replaced-banner").count(), 0);
  assert.equal(await byId(page, "composer").getAttribute("contenteditable"), "true", "可以继续输入");
  assert.equal((await snapshot(s.server, final)).state?.sessionName, "标题");
  await conflicts.verify();
});

test("第三轮 P1：首次发送等待项目信任决定时复制标签页，复制出来的页面不按复制来的登记跟随，只有发出请求的页面跟随", { timeout: 120_000 }, async t => {
  const s = await setup(t, reply); if (!s) return;
  const { page, fixture } = s;
  // 项目带自己的 pi 设置时，pi 启动前询问是否信任这个项目（trust.test.mjs 同样如此）：冷启动请求停在服务端等待用户决定。
  await mkdir(path.join(fixture.cwd, ".pi"), { recursive: true }); await writeFile(path.join(fixture.cwd, ".pi", "settings.json"), "{}");
  const conflicts = allowConflicts(page, [notHostedQuery()]);
  await newSession(page, fixture);
  const provisional = await chatId(page);
  await typeText(page, "等待信任时复制");
  await byId(page, "composer").press("Enter");
  await byId(page, "trust-yes").waitFor({ timeout: 30_000 });
  // 浏览器“复制标签页”会复制 sessionStorage（tabId、lastSession 和跟随登记）：新页在加载前写入同样的内容。
  const copied = await page.evaluate(() => JSON.stringify(Object.entries(sessionStorage)));
  assert.ok(copied.includes("pi-pane.switches"), "发出请求的页面已登记");
  const duplicate = observePage(await s.context.newPage()); s.pages.push(duplicate); duplicate.setDefaultTimeout(15_000);
  const duplicateConflicts = allowConflicts(duplicate, [notHostedQuery()]);
  await duplicate.addInitScript(entries => { if (!sessionStorage.getItem("pi-pane.copied")) { for (const [key, value] of JSON.parse(entries)) sessionStorage.setItem(key, value); sessionStorage.setItem("pi-pane.copied", "1"); } }, copied);
  await duplicate.goto(s.server.origin);
  await until(async () => (await chatId(duplicate)) === provisional, 30_000);
  assert.notEqual(await duplicate.evaluate(() => sessionStorage.getItem("pi-pane.tab")), await page.evaluate(() => sessionStorage.getItem("pi-pane.tab")), "复制页取得新的 tabId");
  // 发出请求的页面同意信任，冷启动后跟随到新会话。
  await byId(page, "trust-yes").click();
  const followed = await until(async () => { const id = await chatId(page); return id && id !== provisional && id; }, 30_000);
  await until(async () => (await snapshot(s.server, followed)).hosted, 30_000);
  await duplicate.waitForTimeout(3_000);
  assert.equal(await chatId(duplicate), provisional, "复制页没有发出请求，不跟随");
  await conflicts.verify(); await duplicateConflicts.verify();
});
