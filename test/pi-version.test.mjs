// pi 版本策略：不支持的版本拒绝启动，未测过的版本照常运行并在终端和浏览器横幅里提示（docs/architecture.md 的“pi 版本与定位”）。
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PaneServer } from "../packages/server/dist/index.js";
import {
  assessPi, isTestedPiVersion, loadTestedPiVersions, parseTestedPiVersions, piRulesWarning, piVersionBanner, piVersionWarning, unsupportedPiMessage,
  verifyPiRules, versionLine, withRules,
} from "../packages/server/dist/pi-version.js";
import { pair } from "./fixtures/client.mjs";
import { connect } from "./fixtures/ws-client.mjs";
import { piFixture, providerPath, containment, testedAs, until } from "./fixtures/helpers.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const listFile = path.join(root, "packages/server/pi-versions.json");
const script = path.join(root, ".github/scripts/pi-versions.mjs");
const SENTENCE = "会话写锁依赖的参数解析可能和这个版本的 pi 不一致";
const install = (version, extra = {}) => ({ packageDir: "/pi", cliEntry: "/pi/cli.js", version, supported: true, ...extra });

function scratch(t, prefix) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** 只有 package.json 和入口文件的 pi 包：hostkit 能定位并读出版本，但没有 pi 的私有模块。 */
function fakePi(dir, version) {
  const packageDir = path.join(dir, "fake-pi");
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(path.join(packageDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version, bin: { pi: "cli.js" } }));
  writeFileSync(path.join(packageDir, "cli.js"), "");
  return packageDir;
}

function runScript(args, env = {}) {
  return execFileSync(process.execPath, [script, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
}

test("仓库的已测名单合法，CI 矩阵取最旧和最新的确切版本", () => {
  const tested = loadTestedPiVersions();
  const raw = JSON.parse(readFileSync(listFile, "utf8")).tested;
  assert.deepEqual(tested, raw);
  const lines = Object.keys(raw).sort((a, b) => a.split(".")[0] - b.split(".")[0] || a.split(".")[1] - b.split(".")[1]);
  const expected = [...new Set([raw[lines[0]], raw[lines.at(-1)]])];
  assert.equal(runScript(["matrix"]).trim(), `pi=${JSON.stringify(expected)}`);
});

test("名单格式校验：键是次版本线，值是该线上的正式版", () => {
  assert.deepEqual(parseTestedPiVersions({ tested: { "1.5": "1.5.0", "1.10": "1.10.2" } }), { "1.5": "1.5.0", "1.10": "1.10.2" });
  for (const bad of [null, {}, { tested: {} }, { tested: [] }, { tested: { "1.5": "1.6.0" } }, { tested: { "1.5.0": "1.5.0" } }, { tested: { "1.7": "1.7.0-beta.1" } }, { tested: { "1.7": 170 } }]) {
    assert.throws(() => parseTestedPiVersions(bad), undefined, JSON.stringify(bad));
  }
  const tested = { "1.5": "1.5.0", "1.7": "1.7.0" };
  assert.equal(isTestedPiVersion("1.7.3", tested), true);
  assert.equal(isTestedPiVersion("1.6.1", tested), false);
  assert.equal(isTestedPiVersion("1.70.0", tested), false);
  assert.equal(isTestedPiVersion("1.7.0-rc.1", tested), false);
});

test("版本线按 SemVer 2.0.0 解析：带构建元数据的正式版仍算正式版，名单值只认纯 x.y.z", () => {
  assert.equal(versionLine("1.7.0+build.5"), "1.7");
  assert.equal(versionLine("1.10.2"), "1.10");
  for (const bad of ["1.7.0-rc.1", "1.7.0-rc.1+build", "01.7.0", "1.7", "1.7.0+", "1.7.0+a..b", "latest"]) assert.equal(versionLine(bad), undefined, bad);
  const tested = { "1.7": "1.7.0" };
  assert.equal(isTestedPiVersion("1.7.0+build.5", tested), true);
  assert.equal(isTestedPiVersion("1.7.0-rc.1+build.5", tested), false);
  const status = assessPi(install("1.7.0+build.5"), tested);
  assert.equal(status.tested, true);
  assert.equal(piVersionBanner(status), undefined);
  assert.throws(() => parseTestedPiVersions({ tested: { "1.7": "1.7.0+build.5" } }));
});

test("名单脚本：check 判断次版本线，add 只加新的次版本线并保持有序，latest 跳过预发布版", t => {
  const dir = scratch(t, "pane-pi-list-");
  const file = path.join(dir, "pi-versions.json");
  copyFileSync(listFile, file);
  writeFileSync(file, JSON.stringify({ tested: { "1.5": "1.5.0", "1.10": "1.10.0" } }));
  const env = { PI_VERSIONS_FILE: file };
  assert.equal(runScript(["matrix"], env).trim(), 'pi=["1.5.0","1.10.0"]');
  assert.equal(runScript(["check", "1.10.4"], env), 'version=1.10.4\nline=1.10\nlisted=true\nversions=["1.10.4"]\n');
  assert.equal(runScript(["check", "1.9.0"], env), 'version=1.9.0\nline=1.9\nlisted=false\nversions=["1.9.0"]\n');
  assert.throws(() => runScript(["check", "1.9.0-beta.1"], env));
  runScript(["add", "1.9.0"], env);
  assert.equal(readFileSync(file, "utf8"), `${JSON.stringify({ tested: { "1.5": "1.5.0", "1.9": "1.9.0", "1.10": "1.10.0" } }, null, 2)}\n`);
  assert.equal(runScript(["matrix"], env).trim(), 'pi=["1.5.0","1.10.0"]');
  // add 不替换已在名单中的次版本线；定时跟踪在 PR 分支上换成更高的版本时用 bump。
  assert.throws(() => runScript(["add", "1.9.1"], env));
  assert.equal(JSON.parse(readFileSync(file, "utf8")).tested["1.9"], "1.9.0");
  // npm 的 latest 标签可能指向预发布版，定时跟踪从全部版本中取最新的正式版。
  const versions = path.join(dir, "npm-versions.json");
  writeFileSync(versions, JSON.stringify(["1.5.0", "1.10.0", "1.9.3", "1.11.0-rc.1", "2.0.0-beta.1"]));
  assert.equal(runScript(["latest", versions]).trim(), "1.10.0");
  writeFileSync(versions, JSON.stringify(["1.8.0-rc.1"]));
  assert.throws(() => runScript(["latest", versions]));
});

test("名单脚本：compare 比较同一次版本线的版本，bump 只把这条线换成更高的版本", t => {
  const file = path.join(scratch(t, "pane-pi-list-"), "pi-versions.json");
  const env = { PI_VERSIONS_FILE: file };
  const before = `${JSON.stringify({ tested: { "1.5": "1.5.0", "1.8": "1.8.2" } }, null, 2)}\n`;
  writeFileSync(file, before);
  const compare = version => runScript(["compare", version], env).trim();
  assert.equal(compare("1.9.0"), "absent");
  assert.equal(compare("1.8.10"), "newer");
  assert.equal(compare("1.8.2"), "same");
  assert.equal(compare("1.8.1"), "older");
  for (const version of ["1.8.2", "1.8.1", "1.9.0"]) assert.throws(() => runScript(["bump", version], env), undefined, version);
  assert.equal(readFileSync(file, "utf8"), before);
  runScript(["bump", "1.8.10"], env);
  assert.equal(readFileSync(file, "utf8"), `${JSON.stringify({ tested: { "1.5": "1.5.0", "1.8": "1.8.10" } }, null, 2)}\n`);
});

test("名单脚本只认严格的 x.y.z，和服务端解析名单的规则一致；不符合时报错，不写名单", t => {
  const file = path.join(scratch(t, "pane-pi-list-"), "pi-versions.json");
  const env = { PI_VERSIONS_FILE: file };
  const valid = `${JSON.stringify({ tested: { "1.5": "1.5.0", "1.8": "1.8.0" } }, null, 2)}\n`;
  const bad = ["1.8.01", "1.08.0", "01.8.0", "1.8.00", "1.8", "1.8.0.1", "v1.8.0", "1.8.0 ", "1.8.0+build", "1.8.0-rc.1", "1.8.x", ""];
  for (const version of bad) {
    writeFileSync(file, valid);
    for (const command of ["check", "add", "compare", "bump"]) assert.throws(() => runScript([command, version], env), undefined, `${command} ${version}`);
    assert.equal(readFileSync(file, "utf8"), valid, version);
  }
  // 名单里已有不符合的版本号时，读名单的命令（matrix、add）也报错。脚本和服务端对同一份名单的取舍相同。
  const lists = [
    ...bad.map(version => ({ "1.8": version })),
    { "01.8": "1.8.0" }, { "1.08": "1.8.0" }, { "1.8": "1.9.0" },
    { "1.8": "1.8.0" }, { "0.0": "0.0.0" }, { "1.10": "1.10.20" },
  ];
  for (const tested of lists) {
    writeFileSync(file, JSON.stringify({ tested }));
    let server = true;
    try { parseTestedPiVersions({ tested }); } catch { server = false; }
    let script = true;
    try { runScript(["matrix"], env); } catch { script = false; }
    assert.equal(script, server, JSON.stringify(tested));
    if (!server) assert.throws(() => runScript(["add", "2.0.0"], env), undefined, JSON.stringify(tested));
  }
});

test("已测过的版本不核对规则、不提示；未测过的版本先提示正在核对，核对通过后只写版本和未测过", async () => {
  const tested = { "1.5": "1.5.0", "1.6": "1.6.0" };
  const known = assessPi(install("1.6.1"), tested);
  assert.deepEqual(known, { version: "1.6.1", tested: true, testedLines: ["1.5", "1.6"] });
  assert.equal(piVersionBanner(known), undefined);
  assert.equal(piVersionWarning(known), undefined);

  // assessPi 是同步的，只按名单判断；核对由调用方在后台进行。
  const fresh = assessPi(install("1.9.0"), tested);
  assert.deepEqual(fresh, { version: "1.9.0", tested: false, testedLines: ["1.5", "1.6"] });
  const checking = piVersionBanner(fresh);
  assert.equal(checking.id, "pi-version");
  assert.equal(checking.level, "warning");
  assert.equal(checking.persistent, undefined);
  assert.equal(checking.title, "pi 1.9.0 未测过");
  assert.match(checking.body, /已测过的 pi 版本：1.5.x、1.6.x/);
  assert.match(checking.body, /pi-hostkit 正在核对会话写锁依赖的路径规则和参数解析，核对完成后更新这条提示/);
  assert.equal(piVersionWarning(fresh), "警告：pi 1.9.0 未测过（已测过：1.5.x、1.6.x），照常运行。正在后台核对会话写锁依赖的路径规则和参数解析。");

  let calls = 0;
  const rules = await verifyPiRules(install("1.9.0"), async () => { calls++; return { ok: true }; });
  assert.equal(calls, 1);
  const done = withRules(fresh, rules);
  assert.deepEqual(done.rules, { ok: true });
  assert.equal(fresh.rules, undefined, "withRules 不改原状态");
  const banner = piVersionBanner(done);
  assert.equal(banner.title, "pi 1.9.0 未测过");
  assert.ok(!banner.body.includes(SENTENCE));
  assert.ok(!banner.body.includes("正在核对"));
  assert.equal(piVersionWarning(done), "警告：pi 1.9.0 未测过（已测过：1.5.x、1.6.x），照常运行。");
  assert.equal(piRulesWarning(done), undefined);
});

test("规则核对不通过或抛错时只加提示，不拒绝运行", async () => {
  const fresh = assessPi(install("1.9.0"), { "1.5": "1.5.0" });
  const details = ["a", "b", "c", "d", "e", "f", "g"].map(x => `向量 ${x} 不一致`);
  const mismatch = withRules(fresh, await verifyPiRules(install("1.9.0"), async () => ({ ok: false, reason: "mismatch", details })));
  const banner = piVersionBanner(mismatch);
  assert.equal(banner.title, `pi 1.9.0 未测过，${SENTENCE}`);
  assert.match(banner.body, /核对结果：不一致/);
  assert.match(banner.body, /- 向量 e 不一致/);
  assert.ok(!banner.body.includes("向量 f"));
  assert.match(banner.body, /另有 2 项/);
  assert.ok(!banner.body.includes("正在核对"));
  assert.match(piVersionWarning(mismatch), new RegExp(`${SENTENCE}（不一致：向量 a 不一致；.*向量 g 不一致）`));
  assert.match(piRulesWarning(mismatch), new RegExp(`^警告：pi 1\.9\.0 ${SENTENCE}（不一致：向量 a 不一致；.*向量 g 不一致）。$`));

  // 核对抛错时 verifyPiRules 不 reject，按“无法核对”处理。
  const rules = await verifyPiRules(install("1.9.0"), async () => { throw new Error("加载失败"); });
  assert.deepEqual(rules, { ok: false, reason: "unverifiable", details: ["加载失败"] });
  assert.match(piVersionBanner(withRules(fresh, rules)).body, /核对结果：无法核对/);
});

test("不支持的版本按原因给出拒绝信息", () => {
  for (const [version, reason, pattern] of [["1.4.0", "too-old", /pi 1\.4\.0 版本过低，需要 1\.5\.0 及以上的正式版/], ["1.8.0-beta.1", "prerelease", /不支持 pi 预发布版 1\.8\.0-beta\.1/], ["latest", "unparseable", /无法识别 pi 版本“latest”/]]) {
    const pi = install(version, { supported: false, unsupportedReason: reason });
    assert.match(unsupportedPiMessage(pi), pattern);
    assert.throws(() => assessPi(pi, { "1.5": "1.5.0" }), error => error.code === "piVersion" && pattern.test(error.message));
  }
});

test("服务端遇到不支持的 pi 拒绝启动", async t => {
  const dir = scratch(t, "pane-pi-old-");
  for (const [version, pattern] of [["1.4.0", /版本过低/], ["1.8.0-beta.1", /预发布版/]]) {
    await assert.rejects(PaneServer.start({ home: path.join(dir, `home-${version}`), agentDir: path.join(dir, "agent"), piPath: fakePi(path.join(dir, version), version), port: 0 }),
      error => error.code === "piVersion" && pattern.test(error.message));
  }
});

test("服务端遇到未测过且无法核对规则的 pi：照常启动，横幅写明版本、未测过和写锁提示", async t => {
  const dir = scratch(t, "pane-pi-new-");
  const server = await PaneServer.start({ home: path.join(dir, "home"), agentDir: path.join(dir, "agent"), piPath: fakePi(dir, "9.0.0"), port: 0 });
  t.after(() => server.close());
  assert.equal(server.piStatus.tested, false);
  await server.piRulesChecked;
  assert.equal(server.piStatus.rules.ok, false);
  assert.equal(server.piStatus.rules.reason, "unverifiable");
  assert.match(piVersionWarning(server.piStatus), new RegExp(`^警告：pi 9\\.0\\.0 未测过（已测过：.*），照常运行。${SENTENCE}（无法核对：`));
  const client = await connect(server, await pair(server));
  t.after(() => client.close());
  const [hello] = client.messages;
  assert.equal(hello.type, "banners");
  const banner = hello.banners.find(b => b.source === "pane");
  assert.equal(banner.id, "pi-version");
  assert.equal(banner.sourceUnavailable, false);
  assert.equal(banner.title, `pi 9.0.0 未测过，${SENTENCE}`);
  // 横幅不落盘：换成已测过的 pi 重启后就不再出现。
  assert.throws(() => readFileSync(path.join(dir, "home", "banners.json")), { code: "ENOENT" });
});

test("服务端：规则核对在后台进行，不推迟启动；核对结束后横幅更新帧推给已登录的客户端", async t => {
  const dir = scratch(t, "pane-pi-bg-");
  let release; let calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const server = await PaneServer.start({ home: path.join(dir, "home"), agentDir: path.join(dir, "agent"), piPath: fakePi(dir, "9.0.0"), port: 0,
    piRulesCheck: () => { calls++; return gate; } });
  t.after(() => server.close());
  // 核对一直没结束，start() 照常返回，服务可以配对和登录。
  assert.equal(calls, 1);
  assert.equal(server.piStatus.tested, false);
  assert.equal(server.piStatus.rules, undefined);
  const client = await connect(server, await pair(server));
  t.after(() => client.close());
  const [hello] = client.messages;
  assert.equal(hello.type, "banners");
  const checking = hello.banners.find(b => b.source === "pane");
  assert.equal(checking.title, "pi 9.0.0 未测过");
  assert.match(checking.body, /pi-hostkit 正在核对会话写锁依赖的路径规则和参数解析/);

  release({ ok: false, reason: "mismatch", details: ["向量 a 不一致"] });
  const status = await server.piRulesChecked;
  assert.deepEqual(status.rules, { ok: false, reason: "mismatch", details: ["向量 a 不一致"] });
  assert.equal(server.piStatus, status);
  await until(() => client.messages.some(m => m.type === "banner" && m.banner.source === "pane"));
  const update = client.messages.find(m => m.type === "banner" && m.banner.source === "pane").banner;
  assert.equal(update.id, "pi-version");
  assert.equal(update.title, `pi 9.0.0 未测过，${SENTENCE}`);
  assert.match(update.body, /核对结果：不一致/);
  assert.ok(!update.body.includes("正在核对"));
  assert.equal(server.plugins.banners.list().find(b => b.source === "pane").title, update.title);
});

test("服务端：规则核对抛错时横幅显示无法核对，服务照常可用；关闭后才结束的核对不再更新横幅", async t => {
  const dir = scratch(t, "pane-pi-throw-");
  const server = await PaneServer.start({ home: path.join(dir, "home"), agentDir: path.join(dir, "agent"), piPath: fakePi(dir, "9.0.0"), port: 0,
    piRulesCheck: async () => { throw new Error("加载失败"); } });
  t.after(() => server.close());
  const status = await server.piRulesChecked;
  assert.deepEqual(status.rules, { ok: false, reason: "unverifiable", details: ["加载失败"] });
  const client = await connect(server, await pair(server));
  t.after(() => client.close());
  const banner = client.messages[0].banners.find(b => b.source === "pane");
  assert.equal(banner.title, `pi 9.0.0 未测过，${SENTENCE}`);
  assert.match(banner.body, /核对结果：无法核对/);
  assert.match(banner.body, /- 加载失败/);

  let release;
  const late = await PaneServer.start({ home: path.join(dir, "late"), agentDir: path.join(dir, "agent"), piPath: fakePi(path.join(dir, "late-pi"), "9.0.0"), port: 0,
    piRulesCheck: () => new Promise(resolve => { release = resolve; }) });
  await late.close();
  release({ ok: true });
  assert.deepEqual((await late.piRulesChecked).rules, { ok: true });
  assert.match(late.plugins.banners.list().find(b => b.source === "pane").body, /正在核对/, "关闭后不再改横幅");
});

test("真实 pi：已测过时没有横幅；未测过时核对通过，横幅只写版本和未测过", async t => {
  const f = await piFixture();
  t.after(() => f.cleanup());
  const start = (name, testedPiVersions) => PaneServer.start({ home: path.join(f.root, name), agentDir: f.agentDir, piPath: f.install.packageDir,
    port: 0, env: f.env, extraExtensions: [providerPath], containment, testedPiVersions });
  const tested = await start("tested", testedAs(f.install));
  try {
    assert.equal(tested.piStatus.tested, true);
    assert.equal(tested.piStatus.rules, undefined);
    assert.deepEqual(tested.plugins.banners.list(), []);
  } finally { await tested.close(); }
  const untested = await start("untested", { "0.1": "0.1.0" });
  try {
    assert.equal(untested.piStatus.tested, false);
    await untested.piRulesChecked;
    assert.deepEqual(untested.piStatus.rules, { ok: true }, `pi ${f.install.version} 的规则核对应通过`);
    const [banner] = untested.plugins.banners.list();
    assert.equal(banner.source, "pane");
    assert.equal(banner.title, `pi ${f.install.version} 未测过`);
  } finally { await untested.close(); }
});
