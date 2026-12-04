import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import busboy from "busboy";
import { acquireInstanceLock, ensurePrivateDir, locatePi, type HeldLock, type PiInstall, type PiRulesCheck } from "pi-hostkit";
import { negotiateProtocol, type StreamCursor } from "@pi-pane/plugin-api";
import { AuthStore, checkOrigin } from "./auth.js";
import { AssetStore, MAX_IMAGE_BYTES } from "./assets.js";
import { BridgeBroker } from "./bridge.js";
import { assert, PaneError } from "./errors.js";
import { Sessions, type SessionManagerOptions } from "./sessions.js";
import type { PaneClaimResult, PaneSavedDraftsList } from "./web-api.js";
import { expandPiPath, PiStore } from "./store.js";
import { TrustDecisions } from "./trust.js";
import { observeHostkit } from "./hostkit-cleanup.js";
import { CLOSE_IO_TIMEOUT_MS } from "./inflight.js";
import { PluginHost } from "./plugins/host.js";
import { NOT_PLUGIN_ROUTE, pluginHttp } from "./plugins/http.js";
import { MainTree } from "./plugins/main-tree.js";
import { toMainTreeRow } from "./session-catalog.js";
import { isForbiddenPort, listenAvoidingForbidden } from "./ports.js";
import { assessPi, loadTestedPiVersions, PANE_BANNER_SOURCE, piVersionBanner, verifyPiRules, withRules, type PiVersionStatus, type TestedPiVersions } from "./pi-version.js";

export interface PaneServerOptions extends Partial<Omit<SessionManagerOptions, "pi" | "bridgeUrl" | "instanceId" | "extensionPath">> {
  home: string; piPath?: string; port?: number; agentDir?: string; extensionPath?: string; webRoot?: string;
  plugins?: string[]; pluginTimeoutMs?: number;
  /** 已测名单；省略时读 packages/server/pi-versions.json。测试用它模拟“未测过”。 */
  testedPiVersions?: TestedPiVersions;
  /** 未测过时的规则核对；省略时用 hostkit 的 `checkPiRules`。测试用它控制核对的结果和完成时间。 */
  piRulesCheck?: (install: PiInstall) => Promise<PiRulesCheck>;
}
interface Client {
  ws: WebSocket; id: string; credential?: string; state: "pending" | "authed" | "closed";
  subscriptions: Map<string, () => void>; pending: any[]; pendingBytes: number; needsResync: Map<string, any>;
}
async function jsonBody(req: IncomingMessage, limit = 2 * 1024 * 1024): Promise<any> {
  assert(req.headers["content-type"]?.split(";")[0] === "application/json", "contentType", "请求必须使用 application/json", 415);
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; assert(size <= limit, "bodyTooLarge", "请求体超过大小上限", 413); chunks.push(chunk); }
  try { const value = JSON.parse(Buffer.concat(chunks).toString("utf8")); assert(value && typeof value === "object" && !Array.isArray(value), "invalidBody", "请求体必须是 JSON 对象"); return value; }
  catch (error) { if (error instanceof PaneError) throw error; throw new PaneError("invalidJson", "请求体不是合法 JSON"); }
}
function subscriptionKey(kind: string, source: string, id = ""): string { return JSON.stringify([kind, source, id]); }
function sendJson(res: ServerResponse, status: number, value: unknown): void { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(value)); }
function bearer(req: IncomingMessage): string { return req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1] ?? ""; }
function rejectUpgrade(socket: Duplex, status: 403 | 503): void {
  if (socket.destroyed) return;
  // 拒绝后不能只发送 FIN；半开对端无需配合关闭写侧。
  const timeout = setTimeout(() => socket.destroy(), 1000); timeout.unref();
  socket.once("close", () => clearTimeout(timeout));
  socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}
async function upload(req: IncomingMessage): Promise<{ image: Buffer; mimeType: string; thumb: Buffer }> {
  return new Promise((resolve, reject) => {
    let image: Buffer | undefined; let thumb: Buffer | undefined; let mimeType = ""; let failed: unknown;
    let parser;
    try { parser = busboy({ headers: req.headers, limits: { files: 3, parts: 3, fields: 0, fileSize: MAX_IMAGE_BYTES + 1, headerPairs: 64 } }); }
    catch { reject(new PaneError("invalidUpload", "图片上传格式无效")); return; }
    const names = new Set<string>();
    parser.on("file", (name, stream, info) => {
      if (!["image", "thumb"].includes(name) || names.has(name)) failed = new PaneError("invalidUpload", "上传必须包含 image 和 thumb 各一份"); names.add(name);
      const parts: Buffer[] = []; let size = 0;
      stream.on("data", (chunk: Buffer) => { size += chunk.length; if (size > (name === "thumb" ? 512 * 1024 : MAX_IMAGE_BYTES)) failed = new PaneError("imageTooLarge", "上传图片或缩略图超过大小上限", 413); else parts.push(chunk); });
      stream.on("limit", () => { failed = new PaneError("imageTooLarge", "上传图片超过大小上限", 413); });
      stream.on("error", reject);
      stream.on("end", () => { if (name === "image") { image = Buffer.concat(parts); mimeType = info.mimeType; } else thumb = Buffer.concat(parts); });
    });
    for (const event of ["partsLimit", "filesLimit", "fieldsLimit"]) parser.on(event, () => { failed = new PaneError("invalidUpload", "上传部分数量无效"); });
    parser.on("error", reject); req.on("error", reject);
    parser.on("close", () => { if (failed) reject(failed); else if (!image || !thumb) reject(new PaneError("invalidUpload", "上传必须包含 image 和 thumb")); else resolve({ image, mimeType, thumb }); });
    req.pipe(parser);
  });
}
export class PaneServer {
  readonly auth = new AuthStore(); readonly broker = new BridgeBroker(); readonly assets: AssetStore;
  readonly sessions: Sessions; readonly trust: TrustDecisions; readonly http: http.Server; readonly plugins: PluginHost; readonly mainTree: MainTree;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
  private readonly upgrades = new Set<Duplex>(); private stopping = false;
  private readonly clients = new Set<Client>(); private port = 0; private lock?: HeldLock; private sweep?: ReturnType<typeof setInterval>; private closePromise?: Promise<void>;
  private piState: PiVersionStatus; private piRulesDone: Promise<PiVersionStatus>;
  /** 当前的 pi 版本状态；未测过时，后台核对结束后带上 rules。 */
  get piStatus(): PiVersionStatus { return this.piState; }
  /** 后台核对结束后的 pi 版本状态，不会 reject；已测过时立即得到当前状态。 */
  get piRulesChecked(): Promise<PiVersionStatus> { return this.piRulesDone; }
  private constructor(private readonly options: PaneServerOptions, private readonly store: PiStore, piStatus: PiVersionStatus) {
    this.piState = piStatus; this.piRulesDone = Promise.resolve(piStatus);
    this.assets = new AssetStore(options.home);
    this.trust = new TrustDecisions(store, () => [...this.clients].some((c) => c.state === "authed"), (request) => this.broadcast({ type: "project_trust", request }), 55000, (id) => this.broadcast({ type: "project_trust_resolved", id }));
    this.sessions = new Sessions(this.assets, store, this.trust, this.broker, {
      ...options, pi: store.install, instanceId: this.auth.instanceId, bridgeUrl: "", extensionPath: options.extensionPath ?? fileURLToPath(new URL("../../bridge-extension/dist/index.js", import.meta.url)),
    }, (id, request) => { for (const client of this.clients) if (client.subscriptions.has(subscriptionKey("session", "pane", id))) this.push(client, { type: "ui_request", ref: { source: "pane", id }, request }); },
    (sessionId, id, reason) => { for (const client of this.clients) if (client.subscriptions.has(subscriptionKey("session", "pane", sessionId))) this.push(client, { type: "ui_resolved", ref: { source: "pane", id: sessionId }, id, reason }); });
    this.mainTree = new MainTree({
      load: async () => { await this.sessions.refreshCatalog(); return this.mainTreeRows(); },
      current: () => this.mainTreeRows(), watch: (listener) => this.sessions.mainSessions("pane").onChange(listener),
    });
    this.plugins = new PluginHost({ home: options.home, plugins: options.plugins ?? [], assets: this.assets,
      mainSessions: (source) => this.sessions.mainSessions(source), emit: (message) => this.broadcast(message), timeoutMs: options.pluginTimeoutMs });
    this.http = http.createServer((req, res) => { void this.request(req, res).catch((error) => this.error(res, error)); });
    this.http.requestTimeout = 65000; this.http.headersTimeout = 10000; this.http.keepAliveTimeout = 5000;
    this.http.on("upgrade", (req, socket, head) => {
      // HTTP 在交付 upgrade 时移除原错误监听；任何拒绝分支之前接管 socket。
      const onError = () => socket.destroy(); socket.on("error", onError);
      this.upgrades.add(socket); socket.once("close", () => this.upgrades.delete(socket));
      if (this.stopping) { rejectUpgrade(socket, 503); return; }
      if (!checkOrigin(req.headers, this.port) || req.url !== "/ws") { rejectUpgrade(socket, 403); return; }
      this.wss.handleUpgrade(req, socket, head, (ws) => { this.upgrades.delete(socket); socket.off("error", onError); this.connection(ws); });
    });
    this.auth.onRevoke((credential) => { for (const client of this.clients) if (client.credential === credential) this.closeClient(client, 4403, "凭证已失效"); });
  }
  static async start(options: PaneServerOptions): Promise<PaneServer> {
    const port = options.port === undefined ? 4319 : options.port;
    assert(Number.isInteger(port) && port >= 0 && port <= 65535, "invalidPort", "端口必须为 1–65535 的整数，或使用 0 自动分配");
    assert(port === 0 || !isForbiddenPort(port), "forbiddenPort", `浏览器会拒绝访问端口 ${port}，请更换端口`);
    await ensurePrivateDir(options.home);
    const pi = await locatePi(options.piPath ? { piPath: options.piPath } : {});
    const piStatus = assessPi(pi, options.testedPiVersions ?? loadTestedPiVersions());
    // 未测过时的规则核对可能要等 hostkit 的子进程，放到后台，不推迟取实例锁、恢复会话和监听端口。
    const rules = piStatus.tested ? undefined : verifyPiRules(pi, options.piRulesCheck);
    const home = options.env?.HOME ?? process.env.HOME ?? process.env.USERPROFILE ?? "";
    const configuredAgentDir = options.env?.PI_CODING_AGENT_DIR ?? process.env.PI_CODING_AGENT_DIR;
    // 与 pi 的 getAgentDir() 一致：空值视为未设置，`~` 等按 pi 的路径规则展开。
    const agentDir = options.agentDir ?? (configuredAgentDir ? expandPiPath(configuredAgentDir, options.env ?? process.env) : path.join(home, ".pi/agent"));
    const server = new PaneServer(options, new PiStore(pi, agentDir, path.join(options.home, "tmp"), options.env ?? process.env), piStatus);
    try {
      const lock = await server.sessions.inflight.run("server.acquireInstanceLock", () => observeHostkit(() => acquireInstanceLock("pi-pane", options.home), (error) => server.sessions.recordCleanupFailure(error))); assert(lock, "instanceBusy", "同一数据目录已有 pi-pane 服务端", 409); server.lock = lock;
      await server.sessions.recover();
      if (options.plugins?.length) await server.sessions.refreshCatalog();
      await server.plugins.start();
      // 未测过的提示放进横幅，沿用登录和重连时的 banners 帧；不持久化，每次启动按当时的 pi 重新判断。
      // 横幅在插件宿主载入持久横幅之后设置，先写明正在核对，核对结束后替换。
      server.showPiStatus();
      if (rules) server.piRulesDone = rules.then((result) => server.applyPiRules(result));
      server.port = await listenAvoidingForbidden(server.http, "127.0.0.1", port);
      // 驱动延迟到第一次发送才启动，监听端口确定后设置回连地址。
      server.sessions.setBridgeUrl(server.origin);
      const sweepDrafts = () => { void server.sessions.inflight.run("drafts.sweep", () => server.sessions.outbox.sweep()).catch(() => {}); };
      // 仍被服务端暂存的清出草稿引用的附件不清理；读不出引用时放弃本次附件清理。清理故障不影响会话，下次重试。
      const sweepAssets = () => { void server.sessions.inflight.run("assets.sweep", async () => { server.assets.sweep(await server.sessions.outbox.assets()); }).catch(() => {}); };
      sweepDrafts();
      server.sweep = setInterval(() => { server.auth.sweep(); sweepDrafts(); void server.sessions.inflight.run("exports.sweep", () => server.sessions.exports.sweep()).catch(() => {}); sweepAssets(); }, 60000); server.sweep.unref();
      return server;
    } catch (error) { await server.close().catch(() => {}); throw error; }
  }
  get origin(): string { return `http://127.0.0.1:${this.port}`; }
  private showPiStatus(): void {
    const banner = piVersionBanner(this.piState); if (banner) this.plugins.banners.set(PANE_BANNER_SOURCE, banner);
  }
  /** 记下后台核对的结果并更新横幅；服务端已在关闭时不再广播。更新失败只记日志，不影响服务运行。 */
  private applyPiRules(rules: PiRulesCheck): PiVersionStatus {
    this.piState = withRules(this.piState, rules);
    if (!this.stopping) {
      try { this.showPiStatus(); }
      catch (error) { console.error("更新 pi 版本横幅失败：", error); }
    }
    return this.piState;
  }
  private headers(res: ServerResponse): void {
    res.setHeader("Cache-Control", "no-store"); res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", `default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' blob: data:; connect-src 'self' ws://127.0.0.1:${this.port}`);
  }
  private error(res: ServerResponse, error: any): void {
    if (res.writableEnded) return;
    if (res.headersSent) { res.destroy(); return; }
    sendJson(res, Number.isInteger(error.status) ? error.status : 500, { error: error.code ?? "internalError", message: error.status ? error.message : "服务端处理失败", instanceId: this.auth.instanceId });
  }
  private assertAccepting(): void { assert(!this.stopping, "serverStopping", "服务端正在关闭", 503); }
  private async request(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.headers(res); assert(checkOrigin(req.headers, this.port), "badOrigin", "只允许规范的本机来源", 403);
    const url = new URL(req.url ?? "/", this.origin); const pathname = url.pathname;
    if (req.method === "GET" && pathname === "/api/instance") { sendJson(res, 200, { instanceId: this.auth.instanceId, paneProtocol: 1 }); return; }
    this.assertAccepting();
    if (req.method === "POST" && pathname === "/api/auth/pair") { const body = await jsonBody(req, 4096); this.assertAccepting(); sendJson(res, 200, this.auth.pair(body.code)); return; }
    if (req.method === "POST" && pathname.startsWith("/bridge/")) {
      const body = await jsonBody(req, 65536); this.assertAccepting();
      if (pathname === "/bridge/launch") sendJson(res, 200, this.broker.launch(body.ticket));
      else if (pathname === "/bridge/event") sendJson(res, 200, await this.broker.event(bearer(req), body));
      else throw new PaneError("notFound", "接口不存在", 404);
      return;
    }
    if (pathname.startsWith("/api/")) {
      const credential = bearer(req); assert(this.auth.useCredential(credential), "unauthorized", "请重新配对", 401);
      if (req.method === "POST" && pathname === "/api/ws-ticket") { sendJson(res, 200, { ticket: this.auth.issueTicket(credential) }); return; }
      if (req.method === "POST" && pathname === "/api/auth/logout") { this.auth.revoke(credential); sendJson(res, 200, { status: "done" }); return; }
      if (req.method === "POST" && pathname === "/api/auth/code") { sendJson(res, 200, { code: this.auth.issuePairCode() }); return; }
      if (req.method === "POST" && pathname === "/api/tree/snapshot") { const body = await jsonBody(req); this.assertAccepting(); sendJson(res, 200, await this.mainTree.snapshot({ openNodeIds: body.openNodeIds ?? [], recentSince: body.recentSince ?? new Date(Date.now() - 7 * 86400000).toISOString() })); return; }
      if (req.method === "GET" && pathname === "/api/tree/children") { sendJson(res, 200, await this.mainTree.children(url.searchParams.get("parentId") ?? "", { epoch: url.searchParams.get("epoch") ?? "", cursor: url.searchParams.get("cursor") ?? undefined, limit: Number(url.searchParams.get("limit") ?? 50) })); return; }
      if (pathname === "/api/plugins" || pathname.startsWith("/api/plugins/") || pathname === "/api/forms" || pathname.startsWith("/api/presence/") || pathname.startsWith("/api/banners/")) {
        const pluginResult = await pluginHttp({ host: this.plugins, request: req, url, credential, body: () => jsonBody(req), assertAccepting: () => this.assertAccepting() });
        if (pluginResult !== NOT_PLUGIN_ROUTE) { sendJson(res, 200, pluginResult); return; }
        this.assertAccepting();
      }
      if (req.method === "GET" && pathname === "/api/sessions") { sendJson(res, 200, await this.sessions.list()); return; }
      if (req.method === "GET" && pathname === "/api/trust") { sendJson(res, 200, { requests: this.trust.list() }); return; }
      const exported = pathname.match(/^\/api\/exports\/([^/]+)$/);
      if (req.method === "GET" && exported) {
        const content = await this.sessions.exports.download(exported[1]);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Content-Disposition", 'attachment; filename="pi-session.html"'); res.end(content); return;
      }
      const trust = pathname.match(/^\/api\/trust\/([^/]+)$/);
      if (req.method === "POST" && trust) {
        const body = await jsonBody(req); this.assertAccepting(); sendJson(res, 200, await this.sessions.ledger.execute(body.requestId, { path: pathname, body }, async () => { this.assertAccepting(); this.trust.answer(trust[1], body.decision); return { status: "done" }; })); return;
      }
      if (req.method === "POST" && pathname === "/api/sessions/open") {
        const body = await jsonBody(req); this.assertAccepting(); sendJson(res, 200, await this.sessions.ledger.execute(body.requestId, { path: pathname, body }, () => { this.assertAccepting(); return this.sessions.open(body); })); return;
      }
      const route = pathname.match(/^\/api\/sessions\/([^/]+)\/(snapshot|history|control|query|ui|drafts)$/);
      if (route) {
        const id = decodeURIComponent(route[1]); const operation = route[2];
        if (req.method === "GET" && operation === "snapshot") { sendJson(res, 200, this.sessions.snapshot(id)); return; }
        if (req.method === "GET" && operation === "history") { sendJson(res, 200, this.sessions.history(id, url.searchParams.get("before") ?? "", Number(url.searchParams.get("limit") ?? 50))); return; }
        if (req.method === "POST" && operation === "control") { const body = await jsonBody(req); this.assertAccepting(); sendJson(res, 200, await this.sessions.command(id, body)); return; }
        if (req.method === "POST" && operation === "query") { const body = await jsonBody(req); this.assertAccepting(); sendJson(res, 200, await this.sessions.query(id, body.type)); return; }
        if (req.method === "GET" && operation === "drafts") { sendJson(res, 200, { records: await this.sessions.savedDrafts(id) } satisfies PaneSavedDraftsList); return; }
        if (req.method === "POST" && operation === "ui") { const body = await jsonBody(req); this.assertAccepting(); sendJson(res, 200, await this.sessions.ledger.execute(body.requestId, { path: pathname, body }, async () => { this.assertAccepting(); return this.sessions.respondUi(id, body); })); return; }
      }
      const claim = pathname.match(/^\/api\/sessions\/([^/]+)\/drafts\/([^/]+)\/claim$/);
      if (req.method === "POST" && claim) {
        const id = decodeURIComponent(claim[1]); const recordId = decodeURIComponent(claim[2]);
        const body = await jsonBody(req); this.assertAccepting();
        // 领取会删除记录：响应丢失时浏览器用同一 requestId 重试，由幂等记录返回同一份内容。
        sendJson(res, 200, await this.sessions.ledger.execute(body.requestId, { path: pathname, body }, async (): Promise<PaneClaimResult> => {
          this.assertAccepting(); const record = await this.sessions.claimSavedDrafts(id, recordId);
          return record ? { status: "claimed", record } : { status: "gone" };
        })); return;
      }
      if (req.method === "POST" && pathname === "/api/assets") {
        const parts = await upload(req); this.assertAccepting(); const id = req.headers["x-request-id"];
        assert(typeof id === "string", "invalidRequestId", "上传必须提供 X-Request-Id");
        const { hashId } = await import("./assets.js"); this.assertAccepting();
        sendJson(res, 200, await this.sessions.ledger.execute(id, { path: pathname, image: hashId(parts.image), thumb: hashId(parts.thumb), mimeType: parts.mimeType }, async () => { this.assertAccepting(); return this.assets.upload(parts.image, parts.mimeType, parts.thumb); })); return;
      }
      if (req.method === "POST" && pathname === "/api/assets/touch") {
        const body = await jsonBody(req); this.assertAccepting(); assert(Array.isArray(body.assetIds) && body.assetIds.length <= 10000, "invalidAssetIds", "图片标识列表无效");
        sendJson(res, 200, await this.sessions.ledger.execute(body.requestId, { path: pathname, body }, async () => { this.assertAccepting(); return this.assets.touch(body.assetIds); })); return;
      }
      const asset = pathname.match(/^\/api\/(assets|blobs)\/(sha256-[a-f0-9]{64})(\/thumb)?$/);
      if (req.method === "GET" && asset) {
        let content;
        if (asset[1] === "assets") content = this.assets.asset(asset[2], !!asset[3]);
        else {
          try { content = this.assets.blob(asset[2]); }
          catch (error) { if (error instanceof PaneError && error.code === "blobMissing") { await this.sessions.reextractBlobs(); content = this.assets.blob(asset[2]); } else throw error; }
        }
        const safe = ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(content.mimeType);
        res.setHeader("Content-Type", safe ? content.mimeType : "application/octet-stream"); if (!safe) res.setHeader("Content-Disposition", "attachment"); res.end(content.data); return;
      }
      throw new PaneError("notFound", "接口不存在", 404);
    }
    if (req.method === "GET" && this.options.webRoot) {
      let root: string;
      try { root = await import("node:fs/promises").then((fs) => fs.realpath(this.options.webRoot!)); }
      catch (error) { if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new PaneError("notFound", "Web 界面未构建，请运行 npm run build", 404); throw error; }
      const target = path.resolve(root, "." + decodeURIComponent(pathname === "/" ? "/index.html" : pathname));
      assert(target.startsWith(root + path.sep), "notFound", "文件不存在", 404);
      let actual: string;
      try { actual = await import("node:fs/promises").then((fs) => fs.realpath(target)); }
      catch (error) { if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new PaneError("notFound", "文件不存在", 404); throw error; }
      assert(actual.startsWith(root + path.sep), "notFound", "文件不存在", 404);
      assert((await stat(actual)).isFile(), "notFound", "文件不存在", 404);
      const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
        ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".webp": "image/webp", ".woff2": "font/woff2", ".json": "application/json; charset=utf-8", ".map": "application/json; charset=utf-8" };
      res.setHeader("Content-Type", types[path.extname(actual)] ?? "application/octet-stream"); res.end(await readFile(actual)); return;
    }
    throw new PaneError("notFound", "Web 界面未构建，请运行 npm run build", 404);
  }
  private connection(ws: WebSocket): void {
    if (this.stopping) { ws.on("error", () => {}); ws.terminate(); return; }
    const client: Client = { ws, id: randomUUID(), state: "pending", subscriptions: new Map(), pending: [], pendingBytes: 0, needsResync: new Map() }; this.clients.add(client);
    const timeout = setTimeout(() => this.closeClient(client, 4401, "首帧鉴权超时"), 5000); timeout.unref();
    const flush = setInterval(() => this.flush(client), 25); flush.unref();
    ws.on("error", () => this.closeClient(client, 1011, "连接故障"));
    ws.on("close", () => { clearTimeout(timeout); clearInterval(flush); this.disposeClient(client); client.state = "closed"; this.clients.delete(client); });
    ws.on("message", (raw, binary) => {
      if (this.stopping) { this.closeClient(client, 1001, "服务端停止"); ws.terminate(); return; }
      if (client.state === "closed") return;
      try {
        assert(!binary, "invalidFrame", "只接受 JSON 文本帧"); const message = JSON.parse(raw.toString());
        if (client.state === "pending") {
          assert(message.type === "auth" && typeof message.ticket === "string", "invalidFirstFrame", "第一帧必须是 ticket 鉴权");
          const credential = this.auth.redeemTicket(message.ticket); const paneProtocol = negotiateProtocol(message.paneProtocol === undefined ? [1, 1] : message.paneProtocol);
          client.credential = credential; client.state = "authed"; clearTimeout(timeout);
          this.push(client, { type: "banners", banners: this.plugins.banners.list(), paneProtocol, connectionId: client.id });
          this.plugins.presence.connect(client.id, credential, (message) => this.push(client, message));
          void this.plugins.alignForms().then(() => {
            if (this.stopping || client.state !== "authed") return;
            for (const form of this.plugins.operations.pending()) this.push(client, { type: "form", form });
            // 浏览器据此结束对齐：不在这批 form 里的表单已在别处处理，关闭仍打开的旧表单弹窗。
            this.push(client, { type: "formsAligned" });
          });
          return;
        }
        assert(this.auth.useCredential(client.credential!), "unauthorized", "凭证已失效");
        if (message.type === "subscribe") {
          assert(typeof message.ref?.source === "string" && typeof message.ref.id === "string", "invalidRef", "会话来源无效");
          const key = subscriptionKey("session", message.ref.source, message.ref.id);
          client.subscriptions.get(key)?.(); client.subscriptions.delete(key);
          const emit = (event: any) => this.push(client, { type: "session", ...event });
          const ref = { source: message.ref.source, id: message.ref.id };
          // 重新订阅时，待回答的询问只补发给本连接，不广播给已订阅的其他标签页。
          if (ref.source === "pane") {
            const off = this.sessions.subscribe(ref.id, message.after as StreamCursor, emit, (request) => this.push(client, { type: "ui_request", ref, request }));
            // 该会话的清出草稿记录增删时通知，浏览器重新读取待取回列表。
            const offDrafts = this.sessions.outbox.onChange((sessionId) => { if (sessionId === ref.id) this.push(client, { type: "drafts_changed", ref }); });
            client.subscriptions.set(key, () => { offDrafts(); off(); });
            // 订阅生效后补推一次：浏览器用 HTTP 读取列表与订阅生效之间的变更不会漏掉。
            this.push(client, { type: "drafts_changed", ref });
          }
          else this.pluginSubscription(client, ref.source, key, () => this.plugins.subscribe(message.ref, message.after, emit));
        } else if (message.type === "unsubscribe") { const key = subscriptionKey("session", message.ref?.source, message.ref?.id); client.subscriptions.get(key)?.(); client.subscriptions.delete(key); }
        else if (message.type === "treeSubscribe") {
          assert(typeof message.source === "string", "invalidRef", "树来源无效");
          const key = subscriptionKey("tree", message.source); client.subscriptions.get(key)?.(); client.subscriptions.delete(key);
          const emit = (change: any) => this.push(client, { type: "tree", source: message.source, change });
          if (message.source === "pane") client.subscriptions.set(key, this.mainTree.subscribe(message.after, emit));
          else this.pluginSubscription(client, message.source, key, () => this.plugins.treeSubscribe(message.source, message.after, emit));
        } else if (message.type === "treeUnsubscribe") { const key = subscriptionKey("tree", message.source); client.subscriptions.get(key)?.(); client.subscriptions.delete(key); }
        else if (message.type === "device") this.plugins.presence.device(client.id, message.device);
        else if (message.type === "presenceResponse") this.plugins.presence.respond(client.id, message.id, message.response);
        else if (message.type === "ping") this.push(client, { type: "pong" });
        else throw new PaneError("invalidFrame", "不支持此 WebSocket 消息");
      } catch { this.closeClient(client, 4401, "鉴权或消息格式无效"); }
    });
  }
  private pluginSubscription(client: Client, source: string, key: string, subscribe: () => () => void): void {
    try { client.subscriptions.set(key, subscribe()); }
    catch (error) {
      console.error(`插件 ${source} 的实时订阅失败：`, error);
      this.push(client, { type: "notification", notification: { id: randomUUID(), source, level: "error", title: "插件订阅失败", body: "该插件的实时订阅不可用，主会话仍可使用。" } });
    }
  }
  private mainTreeRows() { return this.sessions.catalog().map(toMainTreeRow); }
  private disposeClient(client: Client): void {
    this.plugins.presence.disconnect(client.id);
    for (const off of client.subscriptions.values()) { try { off(); } catch (error) { console.error("浏览器订阅清理失败：", error); } }
    client.subscriptions.clear();
  }
  private closeClient(client: Client, code: number, reason: string): void { if (client.state === "closed") return; client.state = "closed"; this.disposeClient(client); client.pending = []; client.needsResync.clear(); client.ws.close(code, reason); }
  private broadcast(message: unknown): void { for (const client of this.clients) this.push(client, message); }
  private push(client: Client, message: any): void {
    if (client.state !== "authed" || client.ws.readyState !== WebSocket.OPEN) return;
    const text = JSON.stringify(message);
    if (!client.pending.length && client.ws.bufferedAmount < 1024 * 1024) { client.ws.send(text); return; }
    if (message.type === "session" && client.needsResync.size) { client.needsResync.set(subscriptionKey("session", message.ref.source, message.ref.id), { ...message, event: { type: "resync" } }); return; }
    const last = client.pending.at(-1); const delta = message.event?.assistantMessageEvent; const prev = last?.event?.assistantMessageEvent;
    if (message.type === "session" && last?.ref?.source === message.ref.source && last?.ref?.id === message.ref.id && message.cursor?.epoch === last.cursor?.epoch && delta?.type === "text_delta" && prev?.type === "text_delta" && delta.contentIndex === prev.contentIndex) {
      client.pendingBytes -= Buffer.byteLength(JSON.stringify(last));
      const merged = { ...message, event: { ...message.event, assistantMessageEvent: { ...delta, delta: prev.delta + delta.delta } } };
      client.pending[client.pending.length - 1] = merged; client.pendingBytes += Buffer.byteLength(JSON.stringify(merged));
    } else { client.pending.push(message); client.pendingBytes += Buffer.byteLength(text); }
    if (client.pendingBytes + client.ws.bufferedAmount > 8 * 1024 * 1024) {
      for (const item of client.pending) if (item.type === "session") client.needsResync.set(subscriptionKey("session", item.ref.source, item.ref.id), { ...item, event: { type: "resync" } });
      client.pending = client.pending.filter((item) => item.type !== "session"); client.pendingBytes = client.pending.reduce((n, item) => n + Buffer.byteLength(JSON.stringify(item)), 0);
      if (client.pendingBytes > 1024 * 1024) this.closeClient(client, 1013, "客户端处理过慢，请重新连接");
    }
  }
  private flush(client: Client): void {
    if (client.state !== "authed" || client.ws.bufferedAmount >= 1024 * 1024) return;
    for (const item of client.pending.splice(0)) { client.pendingBytes -= Buffer.byteLength(JSON.stringify(item)); client.ws.send(JSON.stringify(item)); }
    for (const item of client.needsResync.values()) client.ws.send(JSON.stringify(item)); client.needsResync.clear();
  }
  close(): Promise<void> {
    if (!this.closePromise) { this.stopping = true; this.closePromise = this.performClose(); }
    return this.closePromise;
  }
  private terminateConnections(): void {
    for (const socket of this.upgrades) socket.destroy();
    for (const client of this.clients) { this.closeClient(client, 1001, "服务端停止"); client.ws.terminate(); }
    // wss 也包含握手已完成、尚未交付 connection 回调的连接。
    for (const ws of this.wss.clients) ws.terminate();
  }
  private async performClose(): Promise<void> {
    clearInterval(this.sweep); this.mainTree.close();
    this.terminateConnections();
    const errors: unknown[] = []; const inflight = this.sessions.inflight;
    await Promise.allSettled([this.plugins.close(), this.sessions.close()].map((operation) => operation.catch((error) => { errors.push(error); })));
    // 网络收尾前再次终结连接，覆盖关闭等待期间的迟到交付。
    this.terminateConnections();
    // 同时关闭监听与 WebSocket；任一回调缺失都不能阻止另一项开始收尾。
    try {
      await inflight.wait(Promise.all([
        new Promise<void>(resolve => this.wss.close(() => resolve())),
        new Promise<void>(resolve => {
          if (!this.http.listening) { resolve(); return; }
          this.http.closeAllConnections(); this.http.close(() => resolve());
        }),
      ]), CLOSE_IO_TIMEOUT_MS, "HTTP/WebSocket 关闭");
    } catch (error) { errors.push(error); }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, "服务端关闭未确认");
    await inflight.wait(inflight.finalize("server.releaseInstanceLock", () => {
      inflight.assertCleanupAllowed();
      return observeHostkit(async () => { await this.lock?.release(); }, error => this.sessions.recordCleanupFailure(error), true);
    }), CLOSE_IO_TIMEOUT_MS, "实例锁释放");
  }
}
