// #42：控制请求冷启动 pi 时会话换了 id，之后的错误体带 sessionId（新会话 id）；没换 id 时不带（architecture.md“提交即清空”）。
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, utimes } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { piFixture, providerPath } from "./fixtures/helpers.mjs";
import { startServer, open, request, snapshot } from "./fixtures/client.mjs";

/** 不加载测试 provider：pi 正常启动但没有可用模型，冷启动后第一条消息被 pi 拒绝（409 rpcRejected）。 */
async function noModelServer(t) {
  const f = await piFixture({ fallback: { segments: [{ type: "text", text: "不得调用" }] } });
  const server = await startServer(f, { extraExtensions: [] });
  t.after(async () => { await server.close(); await f.cleanup(); });
  return { f, server };
}
const prompt = (view, message, requestId = randomUUID()) => ({ requestId, expectedEpoch: view.cursor.epoch, expectedRevision: view.controlRevision, command: { type: "prompt", message } });

test("新会话冷启动换了 id 后被拒绝：错误体带新会话的 sessionId，同一 requestId 重取得到同一结果", { timeout: 60_000 }, async t => {
  const { f, server } = await noModelServer(t);
  const created = await open(server, f); const original = created.ref.id;
  const body = prompt(created, "第一条消息");
  const route = "/api/sessions/" + encodeURIComponent(original) + "/control";
  const rejected = await request(server, route, body);
  assert.equal(rejected.code, 409, JSON.stringify(rejected));
  assert.equal(rejected.value.error, "rpcRejected");
  assert.equal(typeof rejected.value.sessionId, "string");
  assert.notEqual(rejected.value.sessionId, original, "冷启动换了会话 id");
  // 新会话已登记、由 pi 托管，原会话转为只读。
  const landed = await snapshot(server, rejected.value.sessionId);
  assert.equal(landed.ref.id, rejected.value.sessionId); assert.equal(landed.hosted, true);
  assert.equal((await snapshot(server, original)).readonly, true);
  // 幂等记录存的是带 sessionId 的错误。
  assert.deepEqual(await request(server, route, body), rejected);
});

test("已有存档冷启动保留 id 后被拒绝、已托管的会话被拒绝：错误体不带 sessionId", { timeout: 60_000 }, async t => {
  const { f, server } = await noModelServer(t);
  const file = f.sessionPath("archived");
  await writeFile(file, JSON.stringify({ type: "session", version: 3, id: "archived", cwd: f.cwd, timestamp: new Date().toISOString() }) + "\n");
  await utimes(file, new Date(0), new Date(0));
  const view = await open(server, f, { sessionFile: file });
  assert.equal(view.ref.id, "archived");
  const route = "/api/sessions/archived/control";
  const cold = await request(server, route, prompt(view, "存档的第一条消息"));
  assert.equal(cold.code, 409, JSON.stringify(cold)); assert.equal(cold.value.error, "rpcRejected");
  assert.equal("sessionId" in cold.value, false, JSON.stringify(cold.value));
  const hosted = await snapshot(server, "archived"); assert.equal(hosted.hosted, true);
  const again = await request(server, route, prompt(hosted, "已托管时的消息"));
  assert.equal(again.code, 409, JSON.stringify(again)); assert.equal(again.value.error, "rpcRejected");
  assert.equal("sessionId" in again.value, false, JSON.stringify(again.value));
});

/** 用同一 requestId 重复提交，直到不再是 pending；返回每次的响应。 */
async function settle(server, route, body) {
  const seen = [];
  for (;;) {
    const response = await request(server, route, body); seen.push(response);
    if (!(response.code === 200 && response.value.status === "pending")) return seen;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

test("冷启动换了 id 后被拒绝前先返回 pending：之后用同一 requestId 取到的错误带 sessionId", { timeout: 60_000 }, async t => {
  const { f, server } = await noModelServer(t);
  const created = await open(server, f); const original = created.ref.id;
  // HTTP 等待缩到 1 毫秒：冷启动 pi 一定超过它，第一次提交真的收到 pending。
  server.sessions.ledger.waitMs = 1;
  const route = "/api/sessions/" + encodeURIComponent(original) + "/control";
  const seen = await settle(server, route, prompt(created, "pending 之后被拒绝"));
  assert.deepEqual(seen[0], { code: 200, value: { status: "pending" } }, "第一次提交收到 pending");
  const last = seen.at(-1);
  assert.equal(last.code, 409, JSON.stringify(last)); assert.equal(last.value.error, "rpcRejected");
  assert.equal(typeof last.value.sessionId, "string"); assert.notEqual(last.value.sessionId, original);
  assert.equal((await snapshot(server, last.value.sessionId)).ref.id, last.value.sessionId);
});

test("两个请求同时冷启动同一个新会话：只有启动 pi 的那个带 sessionId", { timeout: 60_000 }, async t => {
  const { f, server } = await noModelServer(t);
  const created = await open(server, f); const original = created.ref.id;
  const route = "/api/sessions/" + encodeURIComponent(original) + "/control";
  const results = await Promise.all([prompt(created, "第一条"), prompt(created, "第二条")].map(body => settle(server, route, body).then(seen => seen.at(-1))));
  const carrying = results.filter(result => "sessionId" in (result.value ?? {}));
  assert.equal(carrying.length, 1, JSON.stringify(results));
  assert.equal(carrying[0].code, 409); assert.equal(carrying[0].value.error, "rpcRejected");
  const landed = carrying[0].value.sessionId; assert.notEqual(landed, original);
  assert.equal((await snapshot(server, landed)).hosted, true);
  const other = results.find(result => result !== carrying[0]);
  assert.ok(other.code >= 400, "另一个请求没有启动 pi，照原样失败：" + JSON.stringify(other));
});

test("冷启动换了 id 后服务端内部错误：错误体照原错误返回（状态码、错误码、消息），只多带 sessionId", { timeout: 60_000 }, async t => {
  const { f, server } = await noModelServer(t);
  const created = await open(server, f); const original = created.ref.id;
  // 导出目录的上级是文件：创建导出目录时文件系统报错（非 PaneError）。
  const home = path.join(f.root, "pane");
  await mkdir(home, { recursive: true }); await writeFile(path.join(home, "tmp"), "不是目录");
  const response = await request(server, "/api/sessions/" + encodeURIComponent(original) + "/control",
    { requestId: randomUUID(), expectedEpoch: created.cursor.epoch, expectedRevision: created.controlRevision, command: { type: "export" } });
  assert.equal(response.code, 500, JSON.stringify(response));
  assert.match(response.value.error, /^E[A-Z]+$/, "保留系统错误码：" + JSON.stringify(response.value));
  assert.equal(response.value.message, "服务端处理失败");
  assert.equal(typeof response.value.sessionId, "string"); assert.notEqual(response.value.sessionId, original);
});

test("冷启动时 pane-bridge 启动失败：503 不带 sessionId", { timeout: 60_000 }, async t => {
  const f = await piFixture({ fallback: { segments: [{ type: "text", text: "不得调用" }] } });
  f.env.PANE_TEST_FAULT_ARMED = path.join(f.root, "fault-armed");
  f.env.PANE_TEST_FAULT = "no-ready"; f.env.PANE_TEST_FAULT_LOG = path.join(f.root, "fault.jsonl"); f.env.PANE_TEST_TARGET = f.sessionPath("target");
  const settings = JSON.parse(await readFile(path.join(f.agentDir, "settings.json"), "utf8"));
  settings.extensions = [fileURLToPath(new URL("./fixtures/bridge-fault.ts", import.meta.url))];
  await writeFile(path.join(f.agentDir, "settings.json"), JSON.stringify(settings));
  const server = await startServer(f, { readyTimeoutMs: 3000, extraExtensions: [providerPath] });
  t.after(async () => { await server.close(); await f.cleanup(); });
  const created = await open(server, f);
  const response = await request(server, "/api/sessions/" + encodeURIComponent(created.ref.id) + "/control", prompt(created, "启动失败"));
  assert.equal(response.code, 503, JSON.stringify(response));
  assert.equal("sessionId" in response.value, false, JSON.stringify(response.value));
});
