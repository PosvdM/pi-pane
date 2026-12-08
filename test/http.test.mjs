import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { WebSocket } from "ws";
import { PANE_PROTOCOL } from "@pi-pane/plugin-api";
import { checkRequestSource } from "../packages/server/dist/origin.js";
import { piFixture, until } from "./fixtures/helpers.mjs";
import { startServer, request } from "./fixtures/client.mjs";
import { connect } from "./fixtures/ws-client.mjs";
async function raw(server, headers, pathname = "/api/instance", method = "GET") {
 return new Promise((resolve, reject) => { const req = http.request(server.origin + pathname, { method, headers }, response => { let body = ""; response.on("data", c => body += c); response.on("end", () => resolve({ code: response.statusCode, headers: response.headers, body })); }); req.on("error", reject); req.end(method === "POST" ? "{}" : undefined); });
}
/** WebSocket 握手结果：成功时为 "open"，被拒时为 HTTP 状态码。 */
function upgrade(server, headers = {}) {
 return new Promise((resolve) => {
  const ws = new WebSocket(server.origin.replace("http:", "ws:") + "/ws", { headers });
  ws.once("open", () => { ws.terminate(); resolve("open"); });
  ws.once("unexpected-response", (_req, response) => { response.resume(); resolve(response.statusCode); ws.terminate(); });
  ws.once("error", () => {});
 });
}

test("请求来源校验：Host 和 Origin 必须是规范源，Sec-Fetch-Site 只接受 same-origin 和 none", () => {
 const port = 4319; const host = "127.0.0.1:4319"; const origin = "http://" + host;
 assert.equal(checkRequestSource({ host }, port), true);
 assert.equal(checkRequestSource({ host, origin }, port), true);
 for (const site of ["same-origin", "none"]) assert.equal(checkRequestSource({ host, origin, "sec-fetch-site": site }, port), true, site);
 for (const site of ["same-site", "cross-site", "", "same-origin, cross-site"]) assert.equal(checkRequestSource({ host, "sec-fetch-site": site }, port), false, site);
 for (const bad of ["localhost:4319", "127.0.0.1", "127.0.0.1:4320", undefined]) assert.equal(checkRequestSource({ host: bad }, port), false, String(bad));
 for (const bad of ["http://localhost:4319", "http://127.0.0.1:4320", "null", origin + "/"]) assert.equal(checkRequestSource({ host, origin: bad }, port), false, bad);
});

test("HTTP 和 WebSocket 不需要凭证；Host、Origin、Sec-Fetch-Site 不符时拒绝；响应安全头", { timeout: 60000 }, async () => {
 const f = await piFixture(); const server = await startServer(f); const clients = [];
 try {
  const port = new URL(server.origin).port;
  for (const host of ["localhost:" + port, "evil.test:" + port, "127.0.0.1", "[::1]:" + port, "127.0.0.1:" + (Number(port) + 1)]) assert.equal((await raw(server, { Host: host })).code, 403);
  for (const origin of ["http://localhost:" + port, "http://127.0.0.1:" + (Number(port) + 1), "null", server.origin + "/"]) assert.equal((await raw(server, { Origin: origin })).code, 403);
  const good = await raw(server, { Origin: server.origin }); assert.equal(good.code, 200);
  assert.equal(JSON.parse(good.body).paneProtocol, PANE_PROTOCOL);
  assert.equal(good.headers["cache-control"], "no-store"); assert.equal(good.headers["x-content-type-options"], "nosniff"); assert.equal(good.headers["referrer-policy"], "no-referrer"); assert.equal(good.headers["set-cookie"], undefined); assert.equal(good.headers["access-control-allow-origin"], undefined);
  assert.match(good.headers["content-security-policy"], /frame-ancestors 'none'/);

  // 浏览器发起的跨源请求：同机其他端口的页面是 same-site，也要拒绝；GET 和 POST 都适用。
  for (const pathname of ["/api/instance", "/api/sessions"]) {
   for (const site of ["same-site", "cross-site"]) assert.equal((await raw(server, { "Sec-Fetch-Site": site }, pathname)).code, 403, `${pathname} ${site}`);
   for (const site of ["same-origin", "none"]) assert.equal((await raw(server, { "Sec-Fetch-Site": site }, pathname)).code, 200, `${pathname} ${site}`);
   assert.equal((await raw(server, {}, pathname)).code, 200, `${pathname} 无来源头`);
  }
  assert.equal((await raw(server, { "Sec-Fetch-Site": "same-site", "Content-Type": "application/json" }, "/api/tree/snapshot", "POST")).code, 403);
  assert.equal((await raw(server, { "Sec-Fetch-Site": "same-origin", Origin: server.origin, "Content-Type": "application/json" }, "/api/tree/snapshot", "POST")).code, 200);

  // 不带任何凭证即可调用接口。
  assert.equal((await request(server, "/api/sessions")).code, 200);
  assert.equal((await request(server, "/api/tree/snapshot", {})).code, 200);

  // WebSocket 握手同样校验来源。
  assert.equal(await upgrade(server, { Origin: server.origin, "Sec-Fetch-Site": "same-origin" }), "open");
  assert.equal(await upgrade(server), "open");
  for (const site of ["same-site", "cross-site"]) assert.equal(await upgrade(server, { Origin: server.origin, "Sec-Fetch-Site": site }), 403, site);
  assert.equal(await upgrade(server, { Origin: "http://localhost:" + port }), 403);
  assert.equal(await upgrade(server, { Host: "localhost:" + port }), 403);

  // 连接建立即收到 banners，不需要首帧；之后的消息不需要凭证。
  const first = await connect(server); clients.push(first);
  assert.equal(first.messages[0].type, "banners"); assert.equal(first.messages[0].paneProtocol, PANE_PROTOCOL); assert.equal(typeof first.messages[0].connectionId, "string");
  first.ws.send(JSON.stringify({ type: "ping" })); await until(() => first.messages.some(m => m.type === "pong"));
  const second = await connect(server); clients.push(second);
  assert.notEqual(second.messages[0].connectionId, first.messages[0].connectionId);
  // 不认识的帧和格式错误的帧关闭连接。
  for (const frame of [{ type: "auth", ticket: "x" }, { type: "device", device: {} }, { type: "presenceResponse", id: "x", response: {} }]) {
   const client = await connect(server); clients.push(client);
   client.ws.send(JSON.stringify(frame)); await until(() => client.closed);
   assert.equal(client.closed.code, 4400, JSON.stringify(frame));
  }
  const binary = await connect(server); clients.push(binary);
  binary.ws.send(Buffer.from("{}")); await until(() => binary.closed); assert.equal(binary.closed.code, 4400);
  assert.equal(first.closed, undefined);
 } finally { for (const client of clients) client.close(); await server.close(); await f.cleanup(); }
});
