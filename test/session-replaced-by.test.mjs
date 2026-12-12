// 会话快照的 replacedBy（#42）：托管进程切换到另一个会话后，原会话快照带切换到的会话；切换由控制请求引起时带该请求的 requestId，
// 浏览器只跟随 requestId 是自己发出的切换（architecture.md“会话切换”）。
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { piFixture, providerPath, until } from "./fixtures/helpers.mjs";
import { startServer, open, control, snapshot } from "./fixtures/client.mjs";
const commandPath = fileURLToPath(new URL("./fixtures/session-commands.ts", import.meta.url));
const uiExtension = fileURLToPath(new URL("./fixtures/web-ui.ts", import.meta.url));
const quick = { fallback: { segments: [{ type: "text", text: "完成" }] } };

/** 等会话空闲后返回快照。 */
const idle = (server, id) => until(async () => { const s = await snapshot(server, id); return s.status === "idle" && !s.readonly && s.hosted && s; });
/** 等原会话的快照带上 replacedBy 后返回它。 */
const replaced = (server, id) => until(async () => (await snapshot(server, id)).replacedBy);

test("冷启动、new_session、fork、clone 引起的切换：原会话快照的 replacedBy 带切换到的会话和这次请求的 requestId，新会话不带", { timeout: 90000 }, async () => {
  const f = await piFixture(quick); const server = await startServer(f, { extraExtensions: [providerPath] });
  try {
    // 冷启动：新建会话的第一条消息启动 pi，pi 用自己的会话 id 取代临时 id。
    const provisional = await open(server, f);
    assert.equal(provisional.replacedBy, undefined);
    const cold = randomUUID();
    const first = await control(server, provisional, { type: "prompt", message: "冷启动" }, { requestId: cold });
    assert.equal(first.code, 200, JSON.stringify(first));
    const started = first.value.snapshot.ref.id; assert.notEqual(started, provisional.ref.id);
    assert.deepEqual(await replaced(server, provisional.ref.id), { newRef: { source: "pane", id: started }, reason: "new", requestId: cold });
    let state = await idle(server, started);
    assert.equal(state.replacedBy, undefined, "新会话不带 replacedBy");

    for (const type of ["new_session", "clone", "fork"]) {
      const from = state.ref.id;
      const extra = type === "fork" ? { entryId: state.entries.find(entry => entry.message?.role === "user").id } : {};
      const requestId = randomUUID();
      const result = await control(server, state, { type, ...extra }, { requestId });
      assert.equal(result.code, 200, `${type}：${JSON.stringify(result)}`);
      const by = await replaced(server, from);
      assert.equal(by.requestId, requestId, `${type} 的 requestId`);
      assert.notEqual(by.newRef.id, from);
      assert.equal(typeof by.reason, "string");
      state = await idle(server, by.newRef.id);
      assert.equal(state.replacedBy, undefined, `${type} 切换到的新会话不带 replacedBy`);
      // fork 需要一条用户消息：在新会话中发一条。
      if (type !== "fork") {
        const sent = await control(server, state, { type: "prompt", message: `${type} 之后的消息` }); assert.equal(sent.code, 200, JSON.stringify(sent));
        state = await until(async () => { const s = await snapshot(server, state.ref.id); return s.status === "idle" && s.entries.some(entry => entry.message?.role === "user") && s; });
      }
    }
  } finally { await server.close(); await f.cleanup(); }
});

test("扩展自行切换会话时 replacedBy 不带 requestId；被扩展取消的 new_session 不把 requestId 留给之后的切换", { timeout: 90000 }, async () => {
  const f = await piFixture(quick); const server = await startServer(f, { extraExtensions: [providerPath, commandPath, uiExtension] });
  try {
    const first = await control(server, await open(server, f), { type: "prompt", message: "/pane-web-ready" }); assert.equal(first.code, 200, JSON.stringify(first));
    let state = await idle(server, first.value.snapshot.ref.id);
    // 扩展取消切换：new_session 返回 cancelled，会话不变。
    const cancel = await control(server, state, { type: "prompt", message: "/pane-web-cancel-transitions" }); assert.equal(cancel.code, 200, JSON.stringify(cancel));
    state = cancel.value.snapshot;
    const cancelled = randomUUID();
    const result = await control(server, state, { type: "new_session" }, { requestId: cancelled });
    assert.equal(result.code, 200, JSON.stringify(result)); assert.deepEqual(result.value.result, { cancelled: true });
    assert.equal(result.value.snapshot.ref.id, state.ref.id);
    assert.equal((await snapshot(server, state.ref.id)).replacedBy, undefined);
    const allow = await control(server, await snapshot(server, state.ref.id), { type: "prompt", message: "/pane-web-allow-transitions" }); assert.equal(allow.code, 200, JSON.stringify(allow));
    // 扩展命令自行新建会话：不是 pane 的切换请求引起的。
    state = await idle(server, state.ref.id);
    const own = await control(server, state, { type: "prompt", message: "/pane-test-new" }); assert.equal(own.code, 200, JSON.stringify(own));
    const by = await replaced(server, state.ref.id);
    assert.notEqual(by.newRef.id, state.ref.id);
    assert.equal("requestId" in by, false, "扩展自行切换不带 requestId：" + JSON.stringify(by));
  } finally { await server.close(); await f.cleanup(); }
});
