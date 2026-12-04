// 会话目录与 pi CLI 对照：同一 cwd 和配置下，pi-pane 新建会话的目录与 pi 自己新建会话的目录相同。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { PiStore, defaultSessionDir, fileKey } from "../packages/server/dist/store.js";
import { piFixture, providerPath, until } from "./fixtures/helpers.mjs";
import { startServer, pair, open, control, snapshot, request } from "./fixtures/client.mjs";

/** 运行 pi CLI；stdin 关闭，打印模式不等待管道输入。 */
function run(file, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { ...options, stdio: ["ignore", "pipe", "pipe"] }); let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; }); child.stderr.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill(), options.timeout);
    child.on("error", reject);
    child.on("close", (code) => { clearTimeout(timer); code === 0 ? resolve(output) : reject(new Error(`pi CLI 退出码 ${code}：${output}`)); });
  });
}
const reply = { fallback: { segments: [{ type: "text", text: "测试回复" }] } };
/** 列出目录树下的全部 .jsonl 文件。 */
async function sessionFiles(root) {
  const found = [];
  for (const entry of await readdir(root, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.endsWith(".jsonl")) found.push(path.join(entry.parentPath ?? entry.path, entry.name));
  }
  return found;
}
/** 在 cwd 中用 pi CLI 的打印模式新建一个会话，返回 pi 写入的会话文件所在目录。 */
async function piCliSessionDir(fixture, env) {
  const before = new Set((await sessionFiles(fixture.root)).map(fileKey));
  await run(process.execPath, [fixture.install.cliEntry, "-p", "-e", providerPath, "对照"], { cwd: fixture.cwd, env, timeout: 60000 });
  // 假 provider 的请求日志也是 .jsonl，不算会话文件。
  const created = (await sessionFiles(fixture.root)).filter((file) => !before.has(fileKey(file)) && fileKey(file) !== fileKey(fixture.env.FAKE_REQUEST_LOG));
  assert.equal(created.length, 1, `pi CLI 应新建一个会话文件：${JSON.stringify(created)}`);
  return path.dirname(created[0]);
}
function withoutSessionDir(fixture) {
  const env = { ...fixture.env }; delete env.PI_CODING_AGENT_SESSION_DIR; return env;
}

test("未配置会话目录时，pi-pane 新会话与 pi CLI 新会话都在按 cwd 编码的子目录", { timeout: 120000 }, async () => {
  const fixture = await piFixture(reply); const env = withoutSessionDir(fixture); let server;
  try {
    server = await startServer(fixture, { env }); const token = await pair(server);
    const initial = await open(server, token, fixture);
    const expected = path.join(fixture.agentDir, "sessions", `--${fixture.cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
    assert.equal(fileKey(path.dirname(initial.sessionFile)), fileKey(expected));
    const sent = await control(server, token, initial, { type: "prompt", message: "第一条" }); assert.equal(sent.code, 200, JSON.stringify(sent));
    const id = sent.value.snapshot.ref.id;
    const done = await until(async () => { const s = await snapshot(server, token, id); return s.status === "idle" && s.entries.filter((e) => e.type === "message").length >= 2 && s; }, 20000);
    assert.equal(done.sessionFile, initial.sessionFile); assert.match(await readFile(done.sessionFile, "utf8"), /第一条/);
    await control(server, token, done, { type: "close" });
    assert.ok((await request(server, token, "/api/sessions")).value.sessions.some((row) => fileKey(row.sessionFile) === fileKey(done.sessionFile)));
    assert.equal(fileKey(await piCliSessionDir(fixture, env)), fileKey(expected));
  } finally { await server?.close(); await fixture.cleanup(); }
});

test("配置 sessionDir 或 PI_CODING_AGENT_SESSION_DIR 时，会话目录与 pi CLI 相同", { timeout: 300000 }, async () => {
  const fixture = await piFixture(reply);
  try {
    const settings = path.join(fixture.agentDir, "settings.json"); const original = JSON.parse(await readFile(settings, "utf8"));
    const project = path.join(fixture.cwd, ".pi", "settings.json"); await mkdir(path.dirname(project), { recursive: true });
    const cases = [
      { name: "全局设置：绝对路径", global: path.join(fixture.root, "absolute-sessions") },
      { name: "全局设置：相对路径", global: "relative-sessions" },
      { name: "全局设置：~/ 开头", global: "~/tilde-sessions" },
      { name: "全局设置：~", global: "~" },
      { name: "项目设置覆盖全局设置", global: "relative-sessions", project: "project-sessions" },
      { name: "环境变量：绝对路径", global: "relative-sessions", environment: path.join(fixture.root, "environment-sessions") },
      { name: "环境变量：相对路径", environment: "environment-relative" },
      { name: "环境变量：~/ 开头", environment: "~/environment-tilde" },
    ];
    for (const item of cases) {
      await writeFile(settings, JSON.stringify(item.global ? { ...original, sessionDir: item.global } : original));
      await writeFile(project, JSON.stringify(item.project ? { sessionDir: item.project } : {}));
      const env = withoutSessionDir(fixture); if (item.environment) env.PI_CODING_AGENT_SESSION_DIR = item.environment;
      const store = new PiStore(fixture.install, fixture.agentDir, path.join(fixture.root, "tmp"), env);
      const pane = await store.sessionDir(fixture.cwd);
      assert.ok(path.isAbsolute(pane), item.name);
      assert.equal(fileKey(pane), fileKey(await piCliSessionDir(fixture, env)), item.name);
    }
  } finally { await fixture.cleanup(); }
});

test("会话根目录里的旧会话仍能列出、打开、继续写入，fork 出的新会话在按 cwd 编码的子目录", { timeout: 120000 }, async () => {
  const fixture = await piFixture(reply); const env = withoutSessionDir(fixture); let server;
  try {
    const legacy = path.join(fixture.agentDir, "sessions", "2026-01-01T00-00-00-000Z_legacy.jsonl");
    await writeFile(legacy, JSON.stringify({ type: "session", version: 3, id: "legacy", cwd: fixture.cwd, timestamp: new Date().toISOString() }) + "\n"
      + JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "旧消息", timestamp: Date.now() } }) + "\n");
    // 修改时间设为很早以前，托管时不按“近期被外部修改”拒绝。
    await utimes(legacy, new Date(0), new Date(0));
    server = await startServer(fixture, { env }); const token = await pair(server);
    assert.ok((await request(server, token, "/api/sessions")).value.sessions.some((row) => row.id === "legacy"));
    const view = await open(server, token, fixture, { sessionFile: legacy });
    assert.equal(view.sessionFile, legacy); assert.match(JSON.stringify(view.entries), /旧消息/);
    const sent = await control(server, token, view, { type: "prompt", message: "继续" }); assert.equal(sent.code, 200, JSON.stringify(sent));
    const id = sent.value.snapshot.ref.id;
    const done = await until(async () => { const s = await snapshot(server, token, id); return s.status === "idle" && s.entries.filter((e) => e.type === "message").length >= 3 && s; }, 20000);
    assert.equal(done.sessionFile, legacy); assert.match(await readFile(legacy, "utf8"), /继续/);
    await control(server, token, done, { type: "close" });
    const forked = await open(server, token, fixture, { sessionFile: legacy, fork: true });
    assert.equal(fileKey(path.dirname(forked.sessionFile)), fileKey(defaultSessionDir(fixture.agentDir, fixture.cwd)));
    assert.match(JSON.stringify(forked.entries), /继续/);
  } finally { await server?.close(); await fixture.cleanup(); }
});

test("PI_CODING_AGENT_DIR 以 ~/ 开头时按 pi 的规则展开，默认会话目录位于展开后的 agent 目录", { timeout: 60000 }, async () => {
  const fixture = await piFixture(); let server;
  try {
    const env = { ...withoutSessionDir(fixture), PI_CODING_AGENT_DIR: "~/tilde-agent" };
    server = await startServer(fixture, { env, agentDir: undefined });
    const agentDir = path.join(fixture.home, "tilde-agent");
    assert.equal(server.sessions.store.agentDir, agentDir);
    assert.equal(await server.sessions.store.sessionDir(fixture.cwd), defaultSessionDir(agentDir, fixture.cwd));
  } finally { await server?.close(); await fixture.cleanup(); }
});
