// 未测过的 pi：浏览器顶部常驻横幅写明 pi 版本和“未测过”，来源标为 pi-pane（server 的 pi-version.ts）。
import test from "node:test";
import assert from "node:assert/strict";
import { loadTestedPiVersions } from "../packages/server/dist/pi-version.js";
import { screenshot } from "./fixtures/browser.mjs";
import { byId, setup } from "./fixtures/web-e2e.mjs";

/** 仓库名单去掉当前 pi 的次版本线，模拟该 pi 未测过。 */
function withoutLine(version) {
  const line = version.split(".").slice(0, 2).join(".");
  const tested = Object.fromEntries(Object.entries(loadTestedPiVersions()).filter(([key]) => key !== line));
  return Object.keys(tested).length ? tested : { "0.1": "0.1.0" };
}

test("未测过的 pi 在页面顶部显示常驻横幅，重连后仍在", async t => {
  const s = await setup(t, undefined, { serverOptions: fixture => ({ testedPiVersions: withoutLine(fixture.install.version) }) });
  if (!s) return;
  const version = s.fixture.install.version;
  const banner = s.page.locator('[data-testid="global-banner"][data-source="pane"][data-banner-id="pi-version"]');
  await banner.waitFor();
  assert.equal(await banner.locator('[data-testid="banner-title"]').textContent(), `pi ${version} 未测过`);
  assert.equal(await banner.locator(".src-tag").textContent(), "pi-pane");
  await banner.locator(".g-banner-line").click();
  assert.match(await banner.locator(".g-banner-body").textContent(), /已测过的 pi 版本：.*pi-pane 照常运行/);
  await screenshot(s.page, "pi-version-untested");
  // 横幅属于服务端状态，刷新页面（新连接）后照样出现。
  await s.page.reload();
  await byId(s.page, "sidebar").waitFor();
  await banner.waitFor();
});
