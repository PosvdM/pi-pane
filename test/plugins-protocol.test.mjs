import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PANE_PROTOCOL, PANE_PROTOCOL_RANGE } from "@pi-pane/plugin-api";
import { PluginHost } from "../packages/server/dist/plugins/host.js";
import { AssetStore } from "../packages/server/dist/assets.js";
import { PaneError } from "../packages/server/dist/errors.js";

/** 每个插件声明一个 paneProtocol 范围；activate 时把拿到的上下文存进模块导出的 state。 */
async function fixture(t, ranges) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "pane-plugin-protocol-"))); const messages = []; const directories = [];
  for (const [i, range] of ranges.entries()) {
    const directory = path.join(home, "module-" + i); await mkdir(directory); directories.push(directory);
    await writeFile(path.join(directory, "package.json"), JSON.stringify({ type: "module", piPane: { entry: "./plugin.mjs", paneProtocol: range } }));
    await writeFile(path.join(directory, "plugin.mjs"), `export const state = {};
export default function () { return { id: "p${i}", paneProtocol: ${JSON.stringify(range)}, async activate(ctx) { state.ctx = ctx; } }; }`);
  }
  const host = new PluginHost({ home, plugins: directories, assets: new AssetStore(home), timeoutMs: 1000, emit: message => messages.push(message), mainSessions: () => ({
    list: () => [], get: () => undefined, onChange: () => () => {}, hold: () => () => {},
  }) });
  t.after(async () => { await host.close(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); });
  await host.start();
  const modules = await Promise.all(directories.map(directory => import(pathToFileURL(path.join(directory, "plugin.mjs")).href)));
  return { host, messages, contexts: modules.map(module => module.state.ctx) };
}

test("pi-pane 支持 pane 协议 [1, 2]，取交集中的最大值", async t => {
  assert.equal(PANE_PROTOCOL, 2); assert.deepEqual(PANE_PROTOCOL_RANGE, [1, 2]);
  const f = await fixture(t, [[1, 1], [1, 2], [2, 2], [1, 9]]);
  assert.deepEqual(f.contexts.map(ctx => ctx.paneProtocol), [1, 2, 2, 2]);
  assert.deepEqual(f.host.runtime.list().map(state => [state.state, state.paneProtocol]), [["active", 1], ["active", 2], ["active", 2], ["active", 2]]);
});

test("v2 插件拿不到 userPresence；v1 插件的 confirm() 以 unsupported 拒绝，devices() 为空，不发任何帧", async t => {
  const f = await fixture(t, [[1, 1], [2, 2]]);
  const [v1, v2] = f.contexts;
  assert.equal("userPresence" in v2, false);
  assert.equal(v2.userPresence, undefined);
  const before = f.messages.length;
  assert.deepEqual(v1.userPresence.devices(), []);
  const off = v1.userPresence.onDevicesChange(() => assert.fail("不会通知设备变化")); assert.equal(typeof off, "function"); off();
  await assert.rejects(v1.userPresence.confirm({ title: "确认", summary: "说明", payload: { a: 1 } }), error => error.code === "unsupported");
  assert.equal(f.messages.length, before, "不弹任何界面");
});

test("RequestOrigin 由服务端按在线连接填写，不含 deviceId", async t => {
  const f = await fixture(t, [[2, 2]]);
  assert.throws(() => f.host.origin("tab-1"), error => error instanceof PaneError && error.status === 403 && error.code === "invalidOrigin");
  assert.throws(() => f.host.origin(undefined), error => error instanceof PaneError && error.status === 403);
  f.host.connect("tab-1");
  const origin = f.host.origin("tab-1");
  assert.deepEqual(Object.keys(origin).sort(), ["client", "connectionId", "receivedAt"]);
  assert.equal(origin.client, "browser"); assert.equal(origin.connectionId, "tab-1"); assert.ok(Number.isFinite(Date.parse(origin.receivedAt)));
  f.host.disconnect("tab-1");
  assert.throws(() => f.host.origin("tab-1"), error => error.code === "invalidOrigin");
});
