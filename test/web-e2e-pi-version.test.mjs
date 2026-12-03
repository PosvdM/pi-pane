// 未测过的 pi：浏览器顶部常驻横幅写明 pi 版本和“未测过”，来源标为 pi-pane（server 的 pi-version.ts）。
// 测试夹具默认按已测过启动服务端，这里都显式传入去掉当前次版本线的名单。
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadTestedPiVersions } from "../packages/server/dist/pi-version.js";
import { screenshot } from "./fixtures/browser.mjs";
import { byId, setup } from "./fixtures/web-e2e.mjs";

const pluginDir = fileURLToPath(new URL("./fixtures/ui-plugin/", import.meta.url));
const SENTENCE = "会话写锁依赖的参数解析可能和这个版本的 pi 不一致";

/** 仓库名单去掉当前 pi 的次版本线，模拟该 pi 未测过。 */
function withoutLine(version) {
  const line = version.split(".").slice(0, 2).join(".");
  const tested = Object.fromEntries(Object.entries(loadTestedPiVersions()).filter(([key]) => key !== line));
  return Object.keys(tested).length ? tested : { "0.1": "0.1.0" };
}

function deferred() {
  let resolve;
  const promise = new Promise((yes) => { resolve = yes; });
  return { promise, resolve };
}

const versionBanner = (page) => page.locator('[data-testid="global-banner"][data-source="pane"][data-banner-id="pi-version"]');

test("未测过的 pi 在页面顶部显示常驻横幅：核对中先写明未测过，核对结束后更新，重连后仍在", async t => {
  const check = deferred();
  const s = await setup(t, undefined, { serverOptions: fixture => ({ testedPiVersions: withoutLine(fixture.install.version), piRulesCheck: () => check.promise }) });
  if (!s) return;
  const version = s.fixture.install.version;
  const banner = versionBanner(s.page);
  await banner.waitFor();
  assert.equal(await banner.locator('[data-testid="banner-title"]').textContent(), `pi ${version} 未测过`);
  assert.equal(await banner.locator(".src-tag").textContent(), "pi-pane");
  await banner.locator(".g-banner-line").click();
  const body = banner.locator(".g-banner-body");
  assert.match(await body.textContent(), /已测过的 pi 版本：.*pi-pane 照常运行[\s\S]*正在核对/);
  await screenshot(s.page, "pi-version-checking");

  // 核对通过：横幅去掉“正在核对”，标题不变。
  check.resolve({ ok: true });
  assert.equal((await s.server.piRulesChecked).rules.ok, true);
  await s.page.waitForFunction((el) => !el.textContent.includes("正在核对"), await body.elementHandle());
  assert.equal(await banner.locator('[data-testid="banner-title"]').textContent(), `pi ${version} 未测过`);
  await screenshot(s.page, "pi-version-untested");
  // 横幅属于服务端状态，刷新页面（新连接）后照样出现。
  await s.page.reload();
  await byId(s.page, "sidebar").waitFor();
  await banner.waitFor();
});

test("插件横幅占满默认视图时，pi 版本横幅仍然显示，不被折叠", async t => {
  const s = await setup(t, undefined, { serverOptions: fixture => ({
    plugins: [pluginDir], testedPiVersions: withoutLine(fixture.install.version),
    piRulesCheck: async () => ({ ok: false, reason: "mismatch", details: ["向量不一致"] }),
  }) });
  if (!s) return;
  const { page } = s;
  await page.locator('[data-node-id="uitest:session:a"]').first().waitFor();
  await s.server.piRulesChecked;
  // 三条 error 横幅排在 warning 级的版本横幅之前；共 4 条时默认只显示前 2 条插件横幅，版本横幅不计入。
  for (const id of ["b1", "b2", "b3"]) globalThis.__uiPlugin.banner({ id, level: "error", title: "横幅" + id });
  await byId(page, "banners-more").filter({ hasText: "另有 1 条横幅" }).waitFor();
  assert.deepEqual(await byId(page, "banner-title").allTextContents(), ["横幅b1", "横幅b2", `pi ${s.fixture.install.version} 未测过，${SENTENCE}`]);
  await versionBanner(page).waitFor();
  await byId(page, "banners-more").click();
  assert.deepEqual(await byId(page, "banner-title").allTextContents(), ["横幅b1", "横幅b2", "横幅b3", `pi ${s.fixture.install.version} 未测过，${SENTENCE}`]);
  await byId(page, "banners-less").click();
  await byId(page, "banners-more").filter({ hasText: "另有 1 条横幅" }).waitFor();
  await versionBanner(page).waitFor();
});
