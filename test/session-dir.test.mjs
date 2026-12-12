// 会话目录与 pi CLI 对照：同一 cwd 和配置下，pi-pane 新建会话的目录与 pi 自己新建会话的目录相同。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, symlinkSync } from "node:fs";
import { mkdir, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { SessionModel } from "../packages/server/dist/model.js";
import { PiStore, defaultSessionDir, expandPiPath, fileKey, piHomeDir } from "../packages/server/dist/store.js";
import { isWin, piFixture, providerPath, until } from "./fixtures/helpers.mjs";
import { startServer, open, control, snapshot, request } from "./fixtures/client.mjs";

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
/**
 * 在 cwd 中用 pi CLI 的打印模式新建一个会话，返回 pi 写入的会话文件所在目录。
 * 用参数指定假 provider 和模型，设置文件为空、损坏或不在预期位置时也能运行。
 */
async function piCliSessionDir(fixture, env) {
  const before = new Set((await sessionFiles(fixture.root)).map(fileKey));
  await run(process.execPath, [fixture.install.cliEntry, "-p", "-e", providerPath, "--provider", "p0-fake", "--model", "scripted", "对照"], { cwd: fixture.cwd, env, timeout: 60000 });
  // 假 provider 的请求日志也是 .jsonl，不算会话文件。
  const created = (await sessionFiles(fixture.root)).filter((file) => !before.has(fileKey(file)) && fileKey(file) !== fileKey(fixture.env.FAKE_REQUEST_LOG));
  assert.equal(created.length, 1, `pi CLI 应新建一个会话文件：${JSON.stringify(created)}`);
  return path.dirname(created[0]);
}
function withoutSessionDir(fixture) {
  const env = { ...fixture.env }; delete env.PI_CODING_AGENT_SESSION_DIR; return env;
}
const commandPath = fileURLToPath(new URL("./fixtures/session-commands.ts", import.meta.url));

test("未配置会话目录时，pi-pane 新会话与 pi CLI 新会话都在按 cwd 编码的子目录", { timeout: 120000 }, async () => {
  const fixture = await piFixture(reply); const env = withoutSessionDir(fixture); let server;
  try {
    server = await startServer(fixture, { env });
    const initial = await open(server, fixture);
    const expected = path.join(fixture.agentDir, "sessions", `--${fixture.cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
    assert.equal(fileKey(path.dirname(initial.sessionFile)), fileKey(expected));
    const sent = await control(server, initial, { type: "prompt", message: "第一条" }); assert.equal(sent.code, 200, JSON.stringify(sent));
    const id = sent.value.snapshot.ref.id;
    const done = await until(async () => { const s = await snapshot(server, id); return s.status === "idle" && s.entries.filter((e) => e.type === "message").length >= 2 && s; }, 20000);
    assert.equal(done.sessionFile, initial.sessionFile); assert.match(await readFile(done.sessionFile, "utf8"), /第一条/);
    await control(server, done, { type: "close" });
    assert.ok((await request(server, "/api/sessions")).value.sessions.some((row) => fileKey(row.sessionFile) === fileKey(done.sessionFile)));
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
      // pi 合并设置时只跳过 undefined，项目设置的 null 和空字符串也覆盖全局设置，结果是默认目录。
      { name: "项目设置为 null，覆盖全局设置", global: "relative-sessions", project: null },
      { name: "项目设置为空字符串，覆盖全局设置", global: "relative-sessions", project: "" },
      { name: "环境变量：绝对路径", global: "relative-sessions", environment: path.join(fixture.root, "environment-sessions") },
      { name: "环境变量：相对路径", environment: "environment-relative" },
      { name: "环境变量：~/ 开头", environment: "~/environment-tilde" },
    ];
    for (const item of cases) {
      await writeFile(settings, JSON.stringify(item.global ? { ...original, sessionDir: item.global } : original));
      await writeFile(project, JSON.stringify("project" in item ? { sessionDir: item.project } : {}));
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
    server = await startServer(fixture, { env });
    assert.ok((await request(server, "/api/sessions")).value.sessions.some((row) => row.id === "legacy"));
    const view = await open(server, fixture, { sessionFile: legacy });
    assert.equal(view.sessionFile, legacy); assert.match(JSON.stringify(view.entries), /旧消息/);
    const sent = await control(server, view, { type: "prompt", message: "继续" }); assert.equal(sent.code, 200, JSON.stringify(sent));
    const id = sent.value.snapshot.ref.id;
    const done = await until(async () => { const s = await snapshot(server, id); return s.status === "idle" && s.entries.filter((e) => e.type === "message").length >= 3 && s; }, 20000);
    assert.equal(done.sessionFile, legacy); assert.match(await readFile(legacy, "utf8"), /继续/);
    await control(server, done, { type: "close" });
    const forked = await open(server, fixture, { sessionFile: legacy, fork: true });
    assert.equal(fileKey(path.dirname(forked.sessionFile)), fileKey(defaultSessionDir(fixture.agentDir, fixture.cwd)));
    assert.match(JSON.stringify(forked.entries), /继续/);
  } finally { await server?.close(); await fixture.cleanup(); }
});

// pi 1.5–1.7 在进程内切换后把新会话建在目标文件所在的目录，1.8 起沿用拉起时的 --session-dir；
// pane 在每次就绪时把新建目录改为按当前 cwd 算出的目录，各版本一致。
// 每种情况的目标项目都是 pane 没有打开过的新目录，列表只能靠进程内切换时登记的已知项目找到专用目录里的会话。
test("扩展在进程内切换到另一项目的会话后，/new 建的会话写入该项目的会话目录并能列出", { timeout: 300000 }, async () => {
  const fixture = await piFixture(reply); const env = withoutSessionDir(fixture); let server;
  try {
    const others = [0, 1, 2].map((index) => path.join(fixture.root, `cwd-b${index}`));
    for (const other of others) await mkdir(other, { recursive: true });
    await writeFile(path.join(fixture.agentDir, "trust.json"), JSON.stringify(Object.fromEntries([fixture.cwd, ...others].map((cwd) => [cwd, true]))));
    const cases = [
      // 源项目的专用目录不在全局扫描范围内；修复前 /new 的会话写进这里，按两个项目都列不出来。
      { name: "源项目有专用目录，目标项目用默认目录", source: path.join(fixture.root, "a-sessions"), target: undefined },
      { name: "源项目用默认目录，目标项目有专用目录", source: undefined, target: path.join(fixture.root, "b-sessions") },
      // 目标文件不在目标项目的会话目录（如修复前被写错位置的会话）：1.5–1.7 原本也会把新会话建在文件所在的目录。
      { name: "目标文件位于源项目的专用目录", source: path.join(fixture.root, "a-sessions"), target: undefined, fileInSource: true },
    ];
    for (const [index, item] of cases.entries()) {
      const other = others[index];
      for (const [cwd, sessionDir] of [[fixture.cwd, item.source], [other, item.target]]) {
        await mkdir(path.join(cwd, ".pi"), { recursive: true });
        await writeFile(path.join(cwd, ".pi", "settings.json"), JSON.stringify(sessionDir ? { sessionDir } : {}));
      }
      const store = new PiStore(fixture.install, fixture.agentDir, path.join(fixture.root, "tmp"), env);
      const targetDir = await store.sessionDir(other); await mkdir(targetDir, { recursive: true });
      const fileDir = item.fileInSource ? await store.sessionDir(fixture.cwd) : targetDir; await mkdir(fileDir, { recursive: true });
      const targetId = `switch-target-${index}`; const targetFile = path.join(fileDir, `2026-01-01T00-00-00-000Z_${targetId}.jsonl`);
      await writeFile(targetFile, JSON.stringify({ type: "session", version: 3, id: targetId, cwd: other, timestamp: new Date().toISOString() }) + "\n");
      await utimes(targetFile, new Date(0), new Date(0));
      server = await startServer(fixture, { env, extraExtensions: [providerPath, commandPath] });
      const initial = await open(server, fixture);
      assert.equal(fileKey(path.dirname(initial.sessionFile)), fileKey(await store.sessionDir(fixture.cwd)), item.name);
      const switched = await control(server, initial, { type: "prompt", message: "/pane-test-resume " + targetFile }); assert.equal(switched.code, 200, JSON.stringify(switched));
      const target = await until(async () => { const s = await snapshot(server, targetId); return s.readonly === false && s; }, 20000);
      assert.equal(fileKey(target.cwd), fileKey(other), item.name);
      const record = server.sessions.records.get(targetId);
      const created = await control(server, target, { type: "new_session" }); assert.equal(created.code, 200, JSON.stringify(created));
      await until(() => record.id !== targetId && record.handle?.acceptingInput, 20000);
      assert.equal(fileKey(path.dirname(record.file)), fileKey(targetDir), `${item.name}：${record.file}`);
      // 发一条消息让 pi 写出会话文件，再确认文件位置和列表。
      const fresh = await snapshot(server, record.id);
      const sent = await control(server, fresh, { type: "prompt", message: item.name }); assert.equal(sent.code, 200, JSON.stringify(sent));
      const done = await until(async () => { const s = await snapshot(server, record.id); return s.status === "idle" && s.entries.filter((e) => e.type === "message").length >= 2 && s; }, 20000);
      assert.equal(fileKey(path.dirname(done.sessionFile)), fileKey(targetDir), item.name); assert.match(await readFile(done.sessionFile, "utf8"), new RegExp(item.name));
      // 列表不先打开目标项目：重启前后都要列出新会话。
      const listed = async (when) => {
        const rows = (await request(server, "/api/sessions")).value.sessions;
        const row = rows.find((candidate) => fileKey(candidate.sessionFile) === fileKey(done.sessionFile));
        assert.ok(row, `${item.name}（${when}）：列表中没有 ${done.sessionFile}`); assert.equal(fileKey(row.cwd), fileKey(other), item.name);
      };
      await listed("重启前");
      await control(server, done, { type: "close" });
      await server.close(); server = undefined;
      server = await startServer(fixture, { env });
      await listed("重启后");
      await server.close(); server = undefined;
    }
  } finally { await server?.close(); await fixture.cleanup(); }
});

/**
 * 直接调用 rebind()，模拟托管的 pi 在进程内切换后报告新的 cwd。会话文件和标识不变，只看已知项目的登记。
 * 返回重绑定时发给会话的事件，用来查看登记失败的诊断。
 */
function rebindCwd(sessions, cwd) {
  const id = "rebind-" + randomUUID(); const file = path.join(cwd, id + ".jsonl"); const handle = {};
  const model = new SessionModel({ source: "pane", id }, sessions.assets); const events = [];
  const emit = model.emit.bind(model); model.emit = (event) => { events.push(event); return emit(event); };
  const session = { id, file, cwd: path.dirname(cwd), handle, model, ui: new Map(), drafts: new Map(), holds: new Map(), recentExternal: false };
  sessions.rebind(session, handle, { sessionId: id, sessionFile: file, cwd }, { entries: [], leafId: null }, "resume");
  return events;
}
const statePath = (fixture) => path.join(fixture.root, "pane", "state.json");
const knownProjects = async (fixture) => { try { return JSON.parse(await readFile(statePath(fixture), "utf8")).knownProjects ?? []; } catch { return []; } };
/** 写入服务端启动前的 state.json，模拟以前登记过的已知项目。 */
async function seedKnownProjects(fixture, projects) {
  await mkdir(path.dirname(statePath(fixture)), { recursive: true }); await writeFile(statePath(fixture), JSON.stringify({ knownProjects: projects }));
}
/** 一个解析时会出错的旧项目目录：Windows 上用没有挂载的盘符，其他平台用自我循环的符号链接下的目录。 */
function unreachableProject(fixture) {
  if (isWin) {
    const letter = [..."ZYXWVUTSRQPONMLKJIHGFED"].find((candidate) => !existsSync(candidate + ":\\"));
    assert.ok(letter, "没有空闲盘符"); return letter + ":\\old-project";
  }
  const loop = path.join(fixture.root, "loop"); symlinkSync(loop, loop); return path.join(loop, "old-project");
}

test("旧的已知项目所在的盘符已卸载时，进程内切到新项目仍能登记并列出", { timeout: 60000 }, async () => {
  const fixture = await piFixture(); let server;
  try {
    const old = unreachableProject(fixture); const other = path.join(fixture.root, "cwd-b"); await mkdir(other, { recursive: true });
    await seedKnownProjects(fixture, [old]);
    server = await startServer(fixture, { env: withoutSessionDir(fixture) });
    const events = rebindCwd(server.sessions, other);
    await until(async () => (await knownProjects(fixture)).includes(other), 5000);
    assert.deepEqual(await knownProjects(fixture), [old, other]);
    assert.deepEqual(events.filter((event) => event.type === "pane_diagnostic"), []);
    assert.equal((await request(server, "/api/sessions")).code, 200);
  } finally { await server?.close(); await fixture.cleanup(); }
});

// pi 把会话头的 cwd 原样写成进程的工作目录，扫描专用目录时按未解引用的 cwd 筛选；
// 项目已按真实路径登记时，别名也要单独登记，列表按会话文件去重，同一会话只列一次。
test("项目已按真实路径登记，进程内切到会话头写着目录别名的会话后，别名也登记，两种会话各列一次", { timeout: 60000 }, async () => {
  const fixture = await piFixture(); const env = withoutSessionDir(fixture); let server;
  try {
    const real = path.join(fixture.root, "cwd-b"); const alias = path.join(fixture.root, "cwd-b-alias"); const sessionDir = path.join(fixture.root, "b-sessions");
    await mkdir(path.join(real, ".pi"), { recursive: true }); await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(real, ".pi", "settings.json"), JSON.stringify({ sessionDir }));
    symlinkSync(real, alias, "junction");
    const write = async (id, cwd) => {
      const file = path.join(sessionDir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
      await writeFile(file, JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: new Date().toISOString() }) + "\n"
        + JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: id, timestamp: Date.now() } }) + "\n");
    };
    await write("by-real", real); await write("by-alias", alias);
    await seedKnownProjects(fixture, [real]);
    const counts = async () => {
      const rows = (await request(server, "/api/sessions")).value.sessions;
      return ["by-real", "by-alias"].map((id) => rows.filter((row) => row.id === id).length);
    };
    server = await startServer(fixture, { env });
    assert.deepEqual(await counts(), [1, 0], "只登记真实路径时，pi 列不出会话头写着别名的会话");
    rebindCwd(server.sessions, alias);
    await until(async () => (await knownProjects(fixture)).includes(alias), 5000);
    assert.deepEqual(await knownProjects(fixture), [real, alias]);
    assert.deepEqual(await counts(), [1, 1], "切到别名后");
    await server.close(); server = undefined;
    server = await startServer(fixture, { env });
    assert.deepEqual(await counts(), [1, 1], "重启后");
  } finally { await server?.close(); await fixture.cleanup(); }
});

test("首次登记写 state.json 失败后，同一项目再次重绑定时重写", { timeout: 60000 }, async () => {
  const fixture = await piFixture(); let server;
  try {
    const other = path.join(fixture.root, "cwd-b"); await mkdir(other, { recursive: true });
    server = await startServer(fixture, { env: withoutSessionDir(fixture) });
    // state.json 的位置被一个非空目录占着，改名写入失败。
    await mkdir(statePath(fixture), { recursive: true }); await writeFile(path.join(statePath(fixture), "occupied"), "");
    const events = rebindCwd(server.sessions, other);
    await until(() => events.some((event) => event.type === "pane_diagnostic" && event.message.includes(other)), 5000);
    await rm(statePath(fixture), { recursive: true });
    // 存储恢复后，同一项目里的 /new 或再次切到这个项目都会重绑定。
    rebindCwd(server.sessions, other);
    await until(async () => (await knownProjects(fixture)).includes(other), 5000);
    await server.close(); server = undefined;
    server = await startServer(fixture, { env: withoutSessionDir(fixture) });
    assert.ok(server.sessions.projects.has(other), "重启后仍是已知项目");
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

test("PI_CODING_AGENT_DIR 未设置或为空时，主目录按 pi 子进程的 os.homedir() 取，HOME 与 USERPROFILE 不同时也与 pi CLI 一致", { timeout: 300000 }, async () => {
  const fixture = await piFixture(reply); let server;
  try {
    const settings = JSON.parse(await readFile(path.join(fixture.agentDir, "settings.json"), "utf8"));
    // os.homedir() 在 Windows 上取 USERPROFILE，其他平台取 HOME；两处都放设置，由 pi 自己选。
    const posixHome = path.join(fixture.root, "home-posix"); const windowsHome = path.join(fixture.root, "home-windows");
    const expectedHome = isWin ? windowsHome : posixHome;
    const writeSettings = async (relative, value) => {
      for (const home of [posixHome, windowsHome]) {
        await mkdir(path.join(home, relative), { recursive: true }); await writeFile(path.join(home, relative, "settings.json"), JSON.stringify(value));
      }
    };
    await writeSettings(path.join(".pi", "agent"), settings);
    await writeSettings("tilde-agent", { ...settings, sessionDir: "~/tilde-sessions" });
    const base = { ...withoutSessionDir(fixture), HOME: posixHome, USERPROFILE: windowsHome };
    const cases = [
      { name: "未设置", agentDir: undefined, expectedAgentDir: path.join(expectedHome, ".pi", "agent") },
      { name: "空值", agentDir: "", expectedAgentDir: path.join(expectedHome, ".pi", "agent") },
      // agent 目录和设置里 sessionDir 的 `~` 都按 pi 子进程的主目录展开。
      { name: "~/ 开头", agentDir: "~/tilde-agent", expectedAgentDir: path.join(expectedHome, "tilde-agent") },
    ];
    for (const item of cases) {
      const env = { ...base }; if (item.agentDir === undefined) delete env.PI_CODING_AGENT_DIR; else env.PI_CODING_AGENT_DIR = item.agentDir;
      server = await startServer(fixture, { env, agentDir: undefined });
      assert.equal(server.sessions.store.agentDir, item.expectedAgentDir, item.name);
      const pane = await server.sessions.store.sessionDir(fixture.cwd);
      await server.close(); server = undefined;
      assert.ok(fileKey(pane).startsWith(fileKey(expectedHome)), `${item.name}：${pane}`);
      assert.equal(fileKey(pane), fileKey(await piCliSessionDir(fixture, env)), item.name);
    }
  } finally { await server?.close(); await fixture.cleanup(); }
});

test("传给 pi 的环境里没有主目录变量时，主目录按 pi 子进程实际取得的值计算", { timeout: 60000 }, async () => {
  const fixture = await piFixture(); let server;
  try {
    // 夹具已把本进程（pane 所在进程）的 HOME、USERPROFILE 指向现场；传给 pi 的隔离环境里两者都没有。
    assert.equal(fileKey(homedir()), fileKey(fixture.home));
    const env = withoutSessionDir(fixture); delete env.HOME; delete env.USERPROFILE; delete env.PI_CODING_AGENT_DIR;
    // pi 的主目录就是子进程里 os.homedir() 的结果，子进程和 hostkit 一样由本进程用 Node 拉起；
    // 这里只计算路径，不让 pi 在真实主目录里写文件。
    const childHome = await run(process.execPath, ["-e", "process.stdout.write(require('node:os').homedir())"], { cwd: fixture.cwd, env, timeout: 30000 });
    // Windows 上 Node 从父进程补入缺少的 USERPROFILE，子进程得到本进程的主目录；其他平台取系统账号的主目录。
    if (isWin) assert.equal(fileKey(childHome), fileKey(fixture.home));
    else assert.notEqual(fileKey(childHome), fileKey(fixture.home));
    assert.equal(piHomeDir(env), childHome);
    assert.equal(expandPiPath("~/pane-sessions", env), path.join(childHome, "pane-sessions"));
    server = await startServer(fixture, { env, agentDir: undefined });
    assert.equal(server.sessions.store.agentDir, path.join(childHome, ".pi", "agent"));
    const store = new PiStore(fixture.install, fixture.agentDir, path.join(fixture.root, "tmp"), { ...env, PI_CODING_AGENT_SESSION_DIR: "~/pane-sessions" });
    assert.equal(await store.sessionDir(fixture.cwd), path.join(childHome, "pane-sessions"));
  } finally { await server?.close(); await fixture.cleanup(); }
});

// Windows 上 USERPROFILE 为空时 os.homedir() 报错，pi 无法启动，主目录不会展开为空字符串。
test("主目录为空、会话目录展开为空字符串时，与 pi 一样按未配置处理", { timeout: 300000, skip: isWin && "Windows 上主目录不会为空" }, async () => {
  const fixture = await piFixture(reply); let server;
  try {
    const settings = path.join(fixture.agentDir, "settings.json"); const original = JSON.parse(await readFile(settings, "utf8"));
    const expected = defaultSessionDir(fixture.agentDir, fixture.cwd);
    const cases = [
      { name: "环境变量为 ~", environment: "~" },
      // 环境变量非空时 pi 不再读设置，展开后为空也用默认目录。
      { name: "环境变量为 ~，全局设置另有目录", environment: "~", global: "relative-sessions" },
      { name: "全局设置为 ~", global: "~" },
    ];
    for (const item of cases) {
      await writeFile(settings, JSON.stringify(item.global ? { ...original, sessionDir: item.global } : original));
      const env = { ...withoutSessionDir(fixture), HOME: "" }; if (item.environment) env.PI_CODING_AGENT_SESSION_DIR = item.environment;
      const store = new PiStore(fixture.install, fixture.agentDir, path.join(fixture.root, "tmp"), env);
      assert.equal(fileKey(await store.sessionDir(fixture.cwd)), fileKey(expected), item.name);
      const created = await piCliSessionDir(fixture, env);
      assert.equal(fileKey(created), fileKey(expected), item.name);
      // 不带已知项目的列表也按默认存储扫描子目录，能看到 pi 新建的会话。
      assert.ok((await store.list()).some((row) => fileKey(path.dirname(row.path)) === fileKey(expected)), item.name);
    }
    // HOME 为空时 pi 的 agent 目录是相对路径 .pi/agent，按会话 cwd 解析。
    await writeFile(settings, JSON.stringify(original));
    const env = { ...withoutSessionDir(fixture), HOME: "" }; delete env.PI_CODING_AGENT_DIR;
    server = await startServer(fixture, { env, agentDir: undefined });
    assert.equal(server.sessions.store.agentDir, path.join(".pi", "agent"));
    const pane = await server.sessions.store.sessionDir(fixture.cwd);
    await server.close(); server = undefined;
    await mkdir(path.join(fixture.cwd, ".pi", "agent"), { recursive: true });
    assert.equal(fileKey(pane), fileKey(defaultSessionDir(path.join(fixture.cwd, ".pi", "agent"), fixture.cwd)));
    assert.equal(fileKey(pane), fileKey(await piCliSessionDir(fixture, env)));
  } finally { await server?.close(); await fixture.cleanup(); }
});

test("相对的 PI_CODING_AGENT_DIR 按会话 cwd 解析，pi-pane 拉起的 pi 与在该 cwd 运行的 pi CLI 使用同一会话目录", { timeout: 300000 }, async () => {
  const fixture = await piFixture(reply); let server;
  try {
    // pane 进程目录与会话 cwd 不同，相对路径按前者解析就会出错。
    assert.notEqual(fileKey(process.cwd()), fileKey(fixture.cwd));
    const settings = JSON.parse(await readFile(path.join(fixture.agentDir, "settings.json"), "utf8"));
    const profile = path.join(fixture.cwd, ".pi-profile"); await mkdir(profile, { recursive: true });
    const env = { ...withoutSessionDir(fixture), PI_CODING_AGENT_DIR: ".pi-profile" };
    const cases = [
      { name: "默认目录", sessionDir: undefined, expected: defaultSessionDir(profile, fixture.cwd) },
      { name: "全局设置的相对 sessionDir", sessionDir: "profile-sessions", expected: path.join(fixture.cwd, "profile-sessions") },
    ];
    for (const item of cases) {
      await writeFile(path.join(profile, "settings.json"), JSON.stringify(item.sessionDir ? { ...settings, sessionDir: item.sessionDir } : settings));
      server = await startServer(fixture, { env, agentDir: undefined });
      const initial = await open(server, fixture);
      assert.equal(fileKey(path.dirname(initial.sessionFile)), fileKey(item.expected), item.name);
      // 发送一条消息，确认 pi 按传入的 --session-dir 把会话写到同一位置。
      const sent = await control(server, initial, { type: "prompt", message: item.name }); assert.equal(sent.code, 200, JSON.stringify(sent));
      const id = sent.value.snapshot.ref.id;
      const done = await until(async () => { const s = await snapshot(server, id); return s.status === "idle" && s.entries.filter((e) => e.type === "message").length >= 2 && s; }, 20000);
      assert.equal(fileKey(path.dirname(done.sessionFile)), fileKey(item.expected), item.name);
      await control(server, done, { type: "close" });
      assert.equal((await request(server, "/api/sessions")).code, 200, item.name);
      await server.close(); server = undefined;
      assert.equal(fileKey(await piCliSessionDir(fixture, env)), fileKey(item.expected), item.name);
    }
  } finally { await server?.close(); await fixture.cleanup(); }
});

test("设置文件为零字节或损坏时，只舍弃出错的那一层，会话目录与 pi CLI 相同，列表和打开不失败", { timeout: 300000 }, async () => {
  const fixture = await piFixture(reply); const env = withoutSessionDir(fixture); let server;
  try {
    const settings = path.join(fixture.agentDir, "settings.json");
    const project = path.join(fixture.cwd, ".pi", "settings.json"); await mkdir(path.dirname(project), { recursive: true });
    const withGlobal = JSON.stringify({ sessionDir: "global-sessions" });
    const cases = [
      { name: "全局设置为零字节", global: "", expected: defaultSessionDir(fixture.agentDir, fixture.cwd) },
      { name: "全局设置不是有效的 JSON", global: "{", expected: defaultSessionDir(fixture.agentDir, fixture.cwd) },
      { name: "全局设置是 null", global: "null", expected: defaultSessionDir(fixture.agentDir, fixture.cwd) },
      { name: "项目设置为零字节，沿用全局设置", global: withGlobal, project: "", expected: path.join(fixture.cwd, "global-sessions") },
      { name: "项目设置不是有效的 JSON，沿用全局设置", global: withGlobal, project: "{\"sessionDir\":", expected: path.join(fixture.cwd, "global-sessions") },
    ];
    const store = new PiStore(fixture.install, fixture.agentDir, path.join(fixture.root, "tmp"), env);
    for (const item of cases) {
      await writeFile(settings, item.global); await writeFile(project, item.project ?? "{}");
      assert.equal(fileKey(await store.sessionDir(fixture.cwd)), fileKey(item.expected), item.name);
      assert.ok(Array.isArray(await store.list([fixture.cwd])), item.name);
      assert.equal(fileKey(await piCliSessionDir(fixture, env)), fileKey(item.expected), item.name);
    }
    // 服务端：全局设置为零字节时，列表和打开都正常。
    await rm(path.dirname(project), { recursive: true }); await writeFile(settings, "");
    server = await startServer(fixture, { env });
    assert.equal((await request(server, "/api/sessions")).code, 200);
    const opened = await open(server, fixture);
    assert.equal(fileKey(path.dirname(opened.sessionFile)), fileKey(defaultSessionDir(fixture.agentDir, fixture.cwd)));
    assert.equal((await request(server, "/api/sessions")).code, 200);
  } finally { await server?.close(); await fixture.cleanup(); }
});
