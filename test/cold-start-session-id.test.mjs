// #42：控制请求冷启动 pi 时会话换了 id，之后的错误体带 sessionId（新会话 id）；没换 id 时不带（architecture.md“提交即清空”）。
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile, utimes } from "node:fs/promises";
import { piFixture } from "./fixtures/helpers.mjs";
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
