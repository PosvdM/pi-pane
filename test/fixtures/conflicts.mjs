// 测试只放行预期的 409：按接口、命令或查询类型和错误码核对页面收到的每个 409 响应，避免只按状态码和 URL 放行时漏掉别的失败。
import assert from "node:assert/strict";

/**
 * 页面自行发出的状态、统计和命令列表查询（session.ts 的 refreshState、refreshStats、refreshAuxiliary）与进程换绑之间的竞争：
 * 会话的写者刚离开或正在换绑时服务端回 notHosted，前端忽略这次查询。只放行这三种查询的 notHosted，查询被 pi 拒绝（rpcRejected）等仍报错。
 * sessionId 省略时不限会话。
 */
export const notHostedQuery = (sessionId) => ({ path: new RegExp(`^/api/sessions/${sessionId ? encodeURIComponent(sessionId) : "[^/]+"}/query$`), kind: ["state", "stats", "commands"], error: "notHosted" });
/** pi 拒绝了发送的消息（例如没有 API key）。 */
export const rejectedPrompt = { path: /^\/api\/sessions\/[^/]+\/control$/, kind: "prompt", error: "rpcRejected" };

/**
 * 记录 page 收到的 409 响应：路径、请求体中的命令类型（control）或查询类型（query）、错误码。verify() 断言每个 409 都符合 allowed 中的一项，
 * 再从页面错误记录中移除这些响应在控制台留下的 “status of 409” 条目（每个响应一条）；其他 409 和其他错误仍由 setup 的收尾检查报告。
 */
export function allowConflicts(page, allowed) {
  const seen = []; const reading = [];
  page.on("response", response => {
    if (response.status() !== 409) return;
    reading.push((async () => {
      const url = new URL(response.url()); let post = null; let body = null;
      try { post = response.request().postDataJSON(); } catch { /* 没有请求体。 */ }
      try { body = await response.json(); } catch { /* 页面已刷新或响应体不可读。 */ }
      seen.push({ url: response.url(), path: url.pathname, kind: post?.command?.type ?? post?.type ?? null, error: body?.error ?? null });
    })());
  });
  return {
    seen,
    async verify() {
      await Promise.all(reading);
      for (const conflict of seen) {
        assert.ok(allowed.some(rule => rule.path.test(conflict.path) && [rule.kind].flat().includes(conflict.kind) && rule.error === conflict.error), "未放行的 409：" + JSON.stringify(conflict));
        const index = page.paneErrors.findIndex(message => /status of 409/.test(message) && message.endsWith(" @ " + conflict.url));
        if (index >= 0) page.paneErrors.splice(index, 1);
      }
    },
  };
}
