import type { IncomingHttpHeaders } from "node:http";

/**
 * 判断请求是否来自规范源 `http://127.0.0.1:<port>` 或非浏览器客户端（architecture.md“请求来源校验”）。
 * Host 必须是规范源，防 DNS 重绑定；带 Origin 时必须是规范源；带 Sec-Fetch-Site 时只接受 same-origin
 * 和 none（地址栏、书签等用户直接发起的导航），拒绝其他网页借浏览器发起的请求，包括同机其他端口的 same-site 页面。
 * 非浏览器客户端通常不带这两个头，只校验 Host。
 */
export function checkRequestSource(headers: IncomingHttpHeaders, port: number): boolean {
  const host = `127.0.0.1:${port}`;
  const site = headers["sec-fetch-site"];
  return headers.host === host
    && (headers.origin === undefined || headers.origin === `http://${host}`)
    && (site === undefined || site === "same-origin" || site === "none");
}
