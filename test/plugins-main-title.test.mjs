import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, writeFile, utimes } from "node:fs/promises";
import path from "node:path";
import { piFixture, until, providerPath } from "./fixtures/helpers.mjs";
import { startServer, request, open, control, snapshot } from "./fixtures/client.mjs";
import { Sessions } from "../packages/server/dist/sessions.js";
import { fallbackSessionTitle, normalizeSessionName, sessionTitle } from "../packages/server/dist/session-title.js";
import { catalogEntry, toMainSessionInfo } from "../packages/server/dist/session-catalog.js";
import { toPaneSessionListItem } from "../packages/server/dist/web-adapter.js";

const script = { fallback: { segments: [{ type: "text", text: "名称测试完成" }] } };

test("共享标题格式器允许主树使用id回退，也允许Web预览保留空值", () => {
  assert.equal(normalizeSessionName("  名称  "), "名称");
  assert.equal(sessionTitle(" 名称 ", "预览", "id"), "名称");
  assert.equal(fallbackSessionTitle("", "id"), "id"); assert.equal(fallbackSessionTitle("", ""), "");
  assert.equal(fallbackSessionTitle("😀".repeat(201), ""), "😀".repeat(40) + "…");
  assert.equal(fallbackSessionTitle("😀".repeat(40), ""), "😀".repeat(40), "恰好 40 个字符不截断");
});

test("清空名称后的回退标题按完整字符截取，不拆开 Unicode 代理对，插件与前端列表一致", () => {
  const live = { file: "fallback.jsonl", cwd: "目录", name: { value: undefined }, entries: [{ type: "message", message: { role: "user", content: "😀".repeat(201) } }], lastActive: 0, hosted: true, status: "idle", holds: [] };
  const stored = { id: "fallback", file: "fallback.jsonl", cwd: "目录", name: "旧名称", firstText: "旧文本", created: new Date(0), modified: new Date(0), messageCount: 0 };
  const entry = catalogEntry("fallback", stored, live);
  assert.equal(toMainSessionInfo(entry).title, "😀".repeat(40) + "…");
  const item = toPaneSessionListItem({ ...entry, stored });
  assert.equal(item.name, undefined); assert.equal(item.title, "😀".repeat(40) + "…"); assert.equal(item.messageCount, 1);
});

test("名称刷新不替换普通 RPC 状态对象", () => {
  const state = { sessionName: "旧的状态快照", model: { id: "model" } }; const session = { state };
  Sessions.prototype.setName(session, "较新的名称"); assert.strictEqual(session.state, state); assert.equal(session.name.value, "较新的名称");
  Sessions.prototype.readName(session, [{ type: "session_info", name: "只读元数据名称" }]);
  assert.strictEqual(session.state, state); assert.equal(session.name.value, "只读元数据名称");
});

test("在线事件、重绑定与磁盘名称入口统一归一化空白和清空值", () => {
  for (const [raw, expected] of [[undefined, undefined], ["", undefined], [" \t\n ", undefined], ["  名称  ", "名称"]]) {
    const session = {};
    Sessions.prototype.setName(session, raw); assert.equal(session.name.value, expected);
    Sessions.prototype.readName(session, [{ type: "session_info", name: raw }]); assert.equal(session.name.value, expected);
  }
});

test("目录、只读记录与树共用标题规则，保留真实占位字面量并覆盖无文本与文本块", { timeout: 60000 }, async () => {
  const f = await piFixture(); const server = await startServer(f);
  try {
    const cases = [
      { id: "empty", messages: [], expected: "empty", list: { title: "" } },
      { id: "assistant-only", messages: [{ role: "assistant", content: "助手正文" }], expected: "assistant-only", list: { title: "" } },
      { id: "assistant-placeholder", messages: [{ role: "assistant", content: "(no messages)" }], expected: "assistant-placeholder", list: { title: "" } },
      { id: "user-placeholder", messages: [{ role: "user", content: "(no messages)" }], expected: "(no messages)", list: { title: "(no messages)" } },
      { id: "text-blocks", messages: [{ role: "user", content: [{ type: "text", text: "一" }, { type: "text", text: "二" }] }], expected: "一 二", list: { title: "一 二" } },
      { id: "empty-then-text", messages: [{ role: "user", content: [] }, { role: "user", content: "后续文本" }], expected: "后续文本", list: { title: "后续文本" } },
      { id: "blank-then-text", messages: [{ role: "user", content: " \n " }, { role: "user", content: "后续文本" }], expected: "blank-then-text", list: { title: "" } },
      { id: "long-unicode", messages: [{ role: "user", content: "😀".repeat(201) }], expected: "😀".repeat(40) + "…", list: { title: "😀".repeat(40) + "…" } },
      { id: "first-line", messages: [{ role: "user", content: "\n  第一行   有\t空白  \n第二行" }], expected: "第一行 有 空白", list: { title: "第一行 有 空白" } },
      { id: "image-only", messages: [{ role: "user", content: [{ type: "text", text: "[Image #1]" }, { type: "image", data: "AAAA", mimeType: "image/png" }] }], expected: "image-only", list: { title: "" } },
      { id: "image-label", messages: [{ role: "user", content: [{ type: "text", text: "[Image #1]\n看看这张图[Image #2]" }] }], expected: "看看这张图", list: { title: "看看这张图" } },
      { id: "explicit", name: "  目录名称  ", messages: [{ role: "user", content: "预览文本" }], expected: "目录名称", list: { name: "目录名称", title: "预览文本" } },
    ];
    for (const item of cases) {
      const file = f.sessionPath(item.id); const timestamp = new Date().toISOString();
      const entries = [{ type: "session", version: 3, id: item.id, cwd: f.cwd, timestamp }];
      let parentId = null;
      for (let i = 0; i < item.messages.length; i++) { const id = item.id + "-" + i; entries.push({ type: "message", id, parentId, timestamp, message: { ...item.messages[i], timestamp: Date.now() } }); parentId = id; }
      entries.push({ type: "session_info", id: item.id + "-name", parentId, timestamp, name: item.name ?? "" });
      await writeFile(file, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
    }
    const api = server.sessions.mainSessions("test-plugin"); const openNodeIds = cases.map(item => "pane:session:" + item.id);
    // 前端列表与树取同一会话的名称、标题、消息数、托管和状态；标题只在没有文本时不同（列表为空字符串，树回退为 id）。
    const compare = async (label, registered) => {
      const tree = await server.mainTree.snapshot({ openNodeIds, recentSince: new Date(0).toISOString() });
      const list = (await request(server, "/api/sessions")).value.sessions;
      for (const item of cases) {
        const node = tree.nodes.find(node => node.id === "pane:session:" + item.id); const row = list.find(row => row.id === item.id);
        assert.equal(node.title, item.expected, item.id + "：" + label + "的树");
        assert.equal(api.get(item.id).title, item.expected, item.id + "：" + label + "的插件目录");
        assert.equal(row.name, item.list.name, item.id + "：" + label + "的列表名称"); assert.equal(row.title, item.list.title, item.id + "：" + label + "的列表标题");
        assert.equal(row.name ?? (row.title || row.id), node.title, item.id + "：" + label + "的列表与树标题");
        assert.equal(row.messageCount, node.messageCount, item.id + "：" + label + "的消息数");
        assert.equal(row.messageCount, item.messages.length, item.id + "：" + label + "的消息数与 pi 目录计数一致");
        assert.equal(row.hosted, api.get(item.id).hosted); assert.equal(row.hosted, node.availability === "online");
        assert.equal(row.status, registered ? node.status : undefined, item.id + "：" + label + "的状态");
        assert.equal(row.sessionFile, api.get(item.id).sessionFile); assert.equal(row.cwd, api.get(item.id).cwd);
      }
    };
    await compare("未打开", false);
    assert.equal(server.sessions.records.size, 0);
    for (const item of cases) {
      const opened = await open(server, f, { sessionFile: f.sessionPath(item.id) });
      assert.equal(opened.readonly, true);
      assert.equal(api.get(item.id).title, item.expected, item.id + "：只读打开后");
      // 会话视图的标题栏与侧栏同一来源：有名称时是名称（只读打开、没有运行态 state 时也是），否则是首条文本标题，都没有时为空字符串。
      assert.equal(opened.title, item.list.name ?? item.list.title, item.id + "：打开结果的标题");
      assert.equal((await snapshot(server, item.id)).title, item.list.name ?? item.list.title, item.id + "：快照的标题");
    }
    await compare("只读打开后", true);
  } finally { await server.close(); await f.cleanup(); }
});

test("长会话的快照只带最后一页，标题仍取真正的首条用户消息，与侧栏一致；读取更早的历史不影响标题", { timeout: 60000 }, async () => {
  const f = await piFixture(); const server = await startServer(f);
  try {
    const timestamp = new Date().toISOString();
    const entries = [{ type: "session", version: 3, id: "long", cwd: f.cwd, timestamp }];
    let parentId = null;
    for (let i = 0; i < 80; i++) {
      const id = "long-" + i;
      entries.push({ type: "message", id, parentId, timestamp, message: { role: i % 2 ? "assistant" : "user", content: i ? `第 ${i} 条` : "真正的第一条\n第二行", timestamp: Date.now() } });
      parentId = id;
    }
    await writeFile(f.sessionPath("long"), entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
    const opened = await open(server, f, { sessionFile: f.sessionPath("long") });
    assert.ok(opened.historyBefore, "快照只带最后一页");
    assert.ok(!opened.entries.some(entry => entry.id === "long-0"), "首条用户消息不在快照的条目中");
    assert.equal(opened.title, "真正的第一条");
    const node = (await server.mainTree.snapshot({ openNodeIds: ["pane:session:long"], recentSince: new Date(0).toISOString() })).nodes.find(n => n.id === "pane:session:long");
    assert.equal(node.title, opened.title, "与主会话树（侧栏）的标题相同");
    const older = await request(server, `/api/sessions/long/history?before=${encodeURIComponent(opened.historyBefore)}&limit=50`);
    assert.equal(older.code, 200);
    assert.equal((await snapshot(server, "long")).title, "真正的第一条");
  } finally { await server.close(); await f.cleanup(); }
});

test("真实主会话改名、清空及重启只读打开同步更新插件上下文和树", { timeout: 60000 }, async () => {
  const f = await piFixture(script); const extension = path.join(f.root, "clear-name.mjs");
  const message = "😀".repeat(201); const expectedTitle = "😀".repeat(40) + "…";
  await writeFile(extension, "export default function(pi){pi.registerCommand('pane-test-clear-name',{description:'清空测试名称',handler:async()=>{pi.setSessionName('')}})}");
  let server = await startServer(f, { extraExtensions: [providerPath, extension] }); let off;
  try {
    const file = f.sessionPath("named"); await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, [
      { type: "session", version: 3, id: "named", cwd: f.cwd, timestamp: new Date(0).toISOString() },
      { type: "session_info", id: "name-a", parentId: null, name: "名称 A", timestamp: new Date(0).toISOString() },
    ].map(value => JSON.stringify(value)).join("\n") + "\n");
    await utimes(file, new Date(0), new Date(0));
    let current = await open(server, f, { sessionFile: file });
    let api = server.sessions.mainSessions("test-plugin"); assert.equal(api.get("named").title, "名称 A");
    const tree = await server.mainTree.snapshot({ openNodeIds: ["pane:session:named"], recentSince: new Date(0).toISOString() });
    const events = []; off = server.mainTree.subscribe({ epoch: tree.epoch, revision: tree.revision }, change => events.push(change));
    assert.equal(tree.nodes.find(node => node.id === "pane:session:named").messageCount, 0);
    const started = await control(server, current, { type: "prompt", message }); assert.equal(started.code, 200);
    current = await until(async () => { const value = await snapshot(server, "named"); return value.status === "idle" && value.inFlight.phase === "idle" && value; });
    assert.equal(server.sessions.records.get("named").state.sessionName, "名称 A");
    await server.sessions.sync(server.sessions.records.get("named"));
    const messageCount = server.sessions.catalog().find(entry => entry.id === "named").messageCount; assert.ok(messageCount >= 2);
    await until(() => events.some(change => change.type === "upsert" && change.node.id === "pane:session:named" && change.node.messageCount === messageCount));
    const renamed = await control(server, current, { type: "set_session_name", name: "名称 B" });
    assert.equal(renamed.code, 200); assert.equal(renamed.value.status, "accepted");
    assert.equal(api.get("named").title, "名称 B"); assert.equal(api.list().find(info => info.ref.id === "named").title, "名称 B");
    await until(() => events.some(change => change.type === "upsert" && change.node.id === "pane:session:named" && change.node.title === "名称 B"));
    const refreshed = await request(server, "/api/tree/snapshot", { openNodeIds: ["pane:session:named"], recentSince: new Date(0).toISOString() });
    assert.equal(refreshed.value.nodes.find(node => node.id === "pane:session:named").title, "名称 B");
    // 托管中的会话：前端列表与插件目录取同一名称、消息数和托管状态。
    const hostedRow = (await request(server, "/api/sessions")).value.sessions.find(row => row.id === "named");
    assert.equal(hostedRow.name, "名称 B"); assert.equal(hostedRow.hosted, true); assert.equal(api.get("named").hosted, true);
    assert.equal(hostedRow.status, api.get("named").status); assert.equal(hostedRow.messageCount, server.sessions.catalog().find(entry => entry.id === "named").messageCount);
    current = await snapshot(server, "named");
    const cleared = await control(server, current, { type: "prompt", message: "/pane-test-clear-name" }); assert.equal(cleared.code, 200);
    assert.equal(api.get("named").title, expectedTitle);
    await until(() => events.some(change => change.type === "upsert" && change.node.id === "pane:session:named" && change.node.title === expectedTitle));
    const clearedRow = (await request(server, "/api/sessions")).value.sessions.find(row => row.id === "named");
    assert.equal(clearedRow.name, undefined); assert.equal(clearedRow.title, expectedTitle);
    current = await snapshot(server, "named");
    assert.equal((await control(server, current, { type: "close" })).value.status, "done");
    const metadata = (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.type === "session_info");
    assert.equal(metadata.at(-1).name, "", "真实 pi 将显式清空持久化为空字符串");
    off(); off = undefined; await server.close();
    server = await startServer(f, { extraExtensions: [providerPath, extension] });
    api = server.sessions.mainSessions("test-plugin");
    const directory = await server.mainTree.snapshot({ openNodeIds: ["pane:session:named"], recentSince: new Date(0).toISOString() });
    assert.equal(server.sessions.records.has("named"), false);
    assert.equal(api.get("named").title, expectedTitle);
    assert.equal(directory.nodes.find(node => node.id === "pane:session:named").title, expectedTitle);
    current = await open(server, f, { sessionFile: file });
    assert.equal(current.readonly, true); assert.equal(server.sessions.records.get("named").handle, undefined);
    assert.equal(api.get("named").title, expectedTitle);
    const reopened = await server.mainTree.snapshot({ openNodeIds: ["pane:session:named"], recentSince: new Date(0).toISOString() });
    assert.equal(reopened.nodes.find(node => node.id === "pane:session:named").title, expectedTitle);
    off = server.mainTree.subscribe({ epoch: reopened.epoch, revision: reopened.revision }, change => events.push(change));
    const cachedState = server.sessions.records.get("named").state;
    const parentId = server.sessions.records.get("named").model.entries.at(-1)?.id ?? null;
    await appendFile(file, JSON.stringify({ type: "session_info", id: "external-name", parentId, name: "只读名称 C", timestamp: new Date().toISOString() }) + "\n");
    await until(() => api.get("named").title === "只读名称 C");
    assert.strictEqual(server.sessions.records.get("named").state, cachedState);
    await until(() => events.some(change => change.type === "upsert" && change.node.id === "pane:session:named" && change.node.title === "只读名称 C"));
  } finally { off?.(); await server.close(); await f.cleanup(); }
});
