// 控制请求的去向（GET /api/requests/:requestId，architecture.md“会话切换”）：服务端记录每个控制请求最后落到的会话，
// 请求引起会话切换（冷启动、new_session、fork、clone）时是切换到的会话；settled 表示请求已结束、不会再引起切换。
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { piFixture, providerPath, until } from "./fixtures/helpers.mjs";
import { startServer, open, control, snapshot, request } from "./fixtures/client.mjs";
import { RequestLedger } from "../packages/server/dist/control.js";
const commandPath = fileURLToPath(new URL("./fixtures/session-commands.ts", import.meta.url));
const uiExtension = fileURLToPath(new URL("./fixtures/web-ui.ts", import.meta.url));
const quick = { fallback: { segments: [{ type: "text", text: "完成" }] } };

/** 等会话空闲后返回快照。 */
const idle = (server, id) => until(async () => { const s = await snapshot(server, id); return s.status === "idle" && !s.readonly && s.hosted && s; });
const landing = async (server, requestId) => { const r = await request(server, "/api/requests/" + encodeURIComponent(requestId)); assert.equal(r.code, 200, JSON.stringify(r)); return r.value; };
/** 等请求结算后返回去向。 */
const settled = (server, requestId) => until(async () => { const l = await landing(server, requestId); return l.settled && l; });

test("去向：冷启动、new_session、fork、clone 的去向是切换到的会话，普通发送是原会话；快照不带 replacedBy；服务端没有记录时 sessionId 为 null", { timeout: 90000 }, async () => {
  const f = await piFixture(quick); const server = await startServer(f, { extraExtensions: [providerPath] });
  try {
    assert.deepEqual(await landing(server, randomUUID()), { sessionId: null, settled: true }, "没收到的请求");
    const provisional = await open(server, f);
    const cold = randomUUID();
    const first = await control(server, provisional, { type: "prompt", message: "冷启动" }, { requestId: cold });
    assert.equal(first.code, 200, JSON.stringify(first));
    const started = first.value.snapshot.ref.id; assert.notEqual(started, provisional.ref.id);
    assert.deepEqual(await settled(server, cold), { sessionId: started, settled: true });
    assert.equal("replacedBy" in await snapshot(server, provisional.ref.id), false, "快照不带 replacedBy");
    let state = await idle(server, started);
    const plain = randomUUID();
    assert.equal((await control(server, state, { type: "prompt", message: "普通发送" }, { requestId: plain })).code, 200);
    assert.deepEqual(await settled(server, plain), { sessionId: started, settled: true });
    state = await until(async () => { const s = await snapshot(server, started); return s.status === "idle" && s.entries.some(entry => entry.message?.role === "user") && s; });
    for (const type of ["new_session", "clone", "fork"]) {
      const from = state.ref.id;
      const extra = type === "fork" ? { entryId: state.entries.find(entry => entry.message?.role === "user").id } : {};
      const requestId = randomUUID();
      const result = await control(server, state, { type, ...extra }, { requestId });
      assert.equal(result.code, 200, `${type}：${JSON.stringify(result)}`);
      const { sessionId } = await until(async () => { const l = await landing(server, requestId); return l.settled && l.sessionId !== from && l; });
      state = await idle(server, sessionId);
      // fork 需要一条用户消息：在新会话中发一条。
      if (type !== "fork") {
        const sent = await control(server, state, { type: "prompt", message: `${type} 之后的消息` }); assert.equal(sent.code, 200, JSON.stringify(sent));
        state = await until(async () => { const s = await snapshot(server, state.ref.id); return s.status === "idle" && s.entries.some(entry => entry.message?.role === "user") && s; });
      }
    }
  } finally { await server.close(); await f.cleanup(); }
});

test("去向（P1-3）：新建会话直接执行 new_session，同一请求先冷启动 A→B 再切换到 C，去向是 C", { timeout: 90000 }, async () => {
  const f = await piFixture(quick); const server = await startServer(f, { extraExtensions: [providerPath] });
  try {
    const provisional = await open(server, f);
    const requestId = randomUUID();
    const result = await control(server, provisional, { type: "new_session" }, { requestId });
    assert.equal(result.code, 200, JSON.stringify(result));
    // 临时会话的文件属于冷启动得到的 B。
    const b = (await open(server, f, { sessionFile: provisional.sessionFile })).ref.id;
    assert.notEqual(b, provisional.ref.id);
    const { sessionId: c } = await until(async () => { const l = await landing(server, requestId); return l.settled && l.sessionId !== b && l; });
    assert.notEqual(c, provisional.ref.id);
    const final = await idle(server, c);
    assert.equal(final.hosted, true);
    assert.equal((await snapshot(server, b)).hosted, false, "中间会话已不再托管");
  } finally { await server.close(); await f.cleanup(); }
});

test("去向：扩展取消的 new_session 和扩展自行切换都不改变请求的去向", { timeout: 90000 }, async () => {
  const f = await piFixture(quick); const server = await startServer(f, { extraExtensions: [providerPath, commandPath, uiExtension] });
  try {
    const first = await control(server, await open(server, f), { type: "prompt", message: "/pane-web-ready" }); assert.equal(first.code, 200, JSON.stringify(first));
    let state = await idle(server, first.value.snapshot.ref.id);
    const cancel = await control(server, state, { type: "prompt", message: "/pane-web-cancel-transitions" }); assert.equal(cancel.code, 200, JSON.stringify(cancel));
    state = cancel.value.snapshot;
    const cancelled = randomUUID();
    const result = await control(server, state, { type: "new_session" }, { requestId: cancelled });
    assert.equal(result.code, 200, JSON.stringify(result)); assert.deepEqual(result.value.result, { cancelled: true });
    assert.deepEqual(await landing(server, cancelled), { sessionId: state.ref.id, settled: true }, "取消后立即结算");
    const allow = await control(server, await snapshot(server, state.ref.id), { type: "prompt", message: "/pane-web-allow-transitions" }); assert.equal(allow.code, 200, JSON.stringify(allow));
    state = await idle(server, state.ref.id);
    const own = randomUUID();
    assert.equal((await control(server, state, { type: "prompt", message: "/pane-test-new" }, { requestId: own })).code, 200);
    assert.deepEqual(await settled(server, own), { sessionId: state.ref.id, settled: true }, "扩展命令自行切换不算这个请求的切换");
  } finally { await server.close(); await f.cleanup(); }
});

test("去向：切换命令响应后、重绑定之前写者退出，或 pi 拒绝切换命令，请求都会结算", { timeout: 90000 }, async () => {
  const f = await piFixture(quick); const server = await startServer(f, { extraExtensions: [providerPath] });
  try {
    const first = await control(server, await open(server, f), { type: "prompt", message: "第一条" }); assert.equal(first.code, 200, JSON.stringify(first));
    const id = first.value.snapshot.ref.id; let state = await idle(server, id);
    const session = server.sessions.records.get(id); const handle = session.handle; const send = handle.send.bind(handle);
    // pi 接受了 new_session，但切换还没报告：请求已结束，仍可能切换会话。
    handle.send = async (command, options) => command.type === "new_session" ? { success: true, data: { cancelled: false } } : send(command, options);
    const pending = randomUUID();
    assert.equal((await control(server, state, { type: "new_session" }, { requestId: pending })).code, 200);
    assert.deepEqual(await landing(server, pending), { sessionId: id, settled: false });
    await handle.stop(); await handle.exited;
    assert.deepEqual(await landing(server, pending), { sessionId: id, settled: true }, "写者退出后结算");
    // pi 拒绝切换命令：立即结算。
    state = await snapshot(server, id);
    const revived = await control(server, state, { type: "prompt", message: "重新托管" }); assert.equal(revived.code, 200, JSON.stringify(revived));
    state = await idle(server, id);
    const next = server.sessions.records.get(id).handle; const nextSend = next.send.bind(next);
    next.send = async (command, options) => command.type === "new_session" ? { success: false, error: "测试用的拒绝" } : nextSend(command, options);
    const rejected = randomUUID();
    assert.equal((await control(server, state, { type: "new_session" }, { requestId: rejected })).code, 409);
    assert.deepEqual(await landing(server, rejected), { sessionId: id, settled: true });
  } finally { await server.close(); await f.cleanup(); }
});

test("第三轮 P1（超过 24 小时）：读去向与执行请求用同一个过期判断，结束超过保留期的请求不再报告去向", async () => {
  // 保留期：结束后 24 小时（control.ts 的 LEDGER_RETENTION_MS）。
  const LEDGER_RETENTION_MS = 86_400_000;
  let now = 1_000;
  const ledger = new RequestLedger(() => now);
  await ledger.execute("R1", { a: 1 }, async () => ({ status: "accepted" }), false, "A");
  ledger.retarget("R1", "B");
  assert.deepEqual(ledger.landing("R1"), { session: "B", finished: true });
  now += LEDGER_RETENTION_MS;
  assert.deepEqual(ledger.landing("R1"), { session: "B", finished: true }, "保留期的最后一刻仍在");
  now += 1;
  assert.equal(ledger.landing("R1"), undefined, "过期后直接读去向也查不到，不必等下一次 execute");
});
