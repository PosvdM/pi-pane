import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { acquireSessionWriterLock,
  type Containment, type ExtensionUiResponse, type ManagedProcess, type PiInstall, type ProcessIdentity,
  type RpcCommand, type RpcResponse, type SessionWriterLock, type StopOptions, type StopReport } from "pi-hostkit";
import { BridgeBroker, type TrustChoice } from "./bridge.js";
import { assert, duration, PaneError } from "./errors.js";
import { fileKey } from "./store.js";
import { carriesUnconfirmedCleanup, observeHostkit, observeHostkitSync } from "./hostkit-cleanup.js";
import { acquireRecoveredWriter } from "./writer-recovery.js";
import { verifyStopped } from "./stop-report.js";
import type { Inflight, InflightOwner } from "./inflight.js";
export { checkStopReport, verifyStopped } from "./stop-report.js";

export interface DriverSpec { cwd: string; sessionFile: string; sessionDir: string; decisions: Record<string, TrustChoice>; assumeNoWriter?: boolean }
export interface DriverOptions {
  home: string; instanceId: string; pi: PiInstall; bridgeUrl: string; extensionPath: string;
  env?: Record<string, string>; extraExtensions?: string[]; containment?: Containment;
  readyTimeoutMs?: number; rpcTimeoutMs?: number; stopOptions?: StopOptions; snapshotIntervalMs?: number;
  onTrust?: (cwd: string) => Promise<TrustChoice | undefined>;
  /**
   * 按 cwd 返回新建会话用的目录（PiStore.sessionDir）。每次 bridgeReady 时按当前会话的 cwd 计算并随回应交给 pane-bridge，
   * 由它改写 pi 会话管理器的新建目录；未提供时不改写，沿用 pi 自己的取值。
   */
  sessionDirFor?: (cwd: string) => Promise<string>;
}
export interface DriverCallbacks {
  onHandle?(handle: DriverHandle): void;
  onCleanupFailure?(error: unknown): void;
  onRecord(event: any): void;
  onReady(state: any, entries: any, reason: string, handle: DriverHandle): void;
  onExit(reason: string, report?: StopReport, error?: unknown): void;
  /**
   * 停止流程发送 clear_queue 之前同步调用。返回的函数接收 clear_queue 清出的文字；超时、传输失败或 pi 拒绝时为 undefined，
   * 表示不知道队列是否已清空（超时后 pi 仍可能清空队列）。停止流程最多等它 CLEARED_SAVE_TIMEOUT_MS 再结束进程，
   * 用于在进程退出前保存清出的草稿。
   */
  beforeClearQueue?(): ((cleared: ClearedQueue | undefined) => Promise<void>) | undefined;
}
/** 停止流程等待保存清出草稿的上限，见 DriverCallbacks.beforeClearQueue。 */
export const CLEARED_SAVE_TIMEOUT_MS = 2000;
/** pi clear_queue 响应的 data：按队列顺序清出的文字。 */
export interface ClearedQueue { steering?: string[]; followUp?: string[] }
export interface SessionDriver { start(spec: DriverSpec, callbacks: DriverCallbacks, signal?: AbortSignal): Promise<DriverHandle> }
export interface DriverHandle {
  readonly identity: ProcessIdentity; readonly ready: Promise<void>; readonly exited: Promise<void>; readonly sessionFile: string;
  readonly acceptingInput: boolean;
  send(command: RpcCommand, opts?: { timeoutMs?: number; trackResult?: boolean }): Promise<RpcResponse>;
  respondUi(response: ExtensionUiResponse): void;
  stop(): Promise<StopReport>;
  drain(): Promise<void>;
}
export class RpcSubprocessDriver implements SessionDriver {
  private retainedLocks = new Set<SessionWriterLock>();
  constructor(private readonly broker: BridgeBroker, private readonly options: DriverOptions,
    private readonly acquireWriter = acquireSessionWriterLock) { duration(options.readyTimeoutMs, 10000); }
  async start(spec: DriverSpec, callbacks: DriverCallbacks, signal?: AbortSignal): Promise<DriverHandle> {
    const owner = this.broker.inflight.owner("driver.writer");
    try { return await owner.run("start", () => this.performStart(spec, callbacks, owner, signal)); }
    catch (error) { owner.close(); throw error; }
  }
  private async performStart(spec: DriverSpec, callbacks: DriverCallbacks, owner: InflightOwner, signal?: AbortSignal): Promise<DriverHandle> {
    signal?.throwIfAborted();
    const lock = await acquireRecoveredWriter(spec.sessionFile, this.options.home, this.options.instanceId,
      { ...this.options.stopOptions, assumeNoWriter: spec.assumeNoWriter }, this.acquireWriter, callbacks.onCleanupFailure);
    // 创建 handle 前也持有强引用；关闭超时后不能因对象回收而遗失隔离写锁。
    this.retainedLocks.add(lock);
    const release = async () => {
      this.broker.inflight.assertCleanupAllowed();
      await observeHostkit(() => lock.release(), callbacks.onCleanupFailure, true); this.retainedLocks.delete(lock);
    };
    if (signal?.aborted) { await release(); signal.throwIfAborted(); }
    let handle!: RpcHandle; let attachHandle!: () => void; const available = new Promise<void>((resolve) => { attachHandle = resolve; });
    const launch = this.broker.issue(spec.decisions, async (event) => { await available; return handle.bridgeEvent(event); }, callbacks.onCleanupFailure);
    const env = { ...process.env, ...this.options.env, PANE_BRIDGE_URL: this.options.bridgeUrl, PANE_BRIDGE_TICKET: launch.ticket } as Record<string, string>;
    // 调用方传入完整隔离环境时不能从宿主补入模型凭证或用户配置。
    if (this.options.env) for (const name of Object.keys(env)) if (!(name in this.options.env) && !["PANE_BRIDGE_URL", "PANE_BRIDGE_TICKET"].includes(name)) delete env[name];
    const argv = [this.options.pi.cliEntry, "--mode", "rpc", "--session", spec.sessionFile, "--session-dir", spec.sessionDir,
      "-e", this.options.extensionPath];
    for (const extension of this.options.extraExtensions ?? []) argv.push("-e", extension);
    let proc: ManagedProcess;
    try {
      this.broker.inflight.assertCleanupAllowed();
      proc = await observeHostkit(() => lock.spawnWriter({ argv, cwd: spec.cwd, env, runId: randomUUID(), instanceId: this.options.instanceId, containment: this.options.containment, snapshotIntervalMs: this.options.snapshotIntervalMs }), callbacks.onCleanupFailure);
      launch.attach(proc.identity);
    } catch (error) {
      launch.close(); await release(); throw error;
    }
    handle = new RpcHandle(proc, lock, launch.close, spec, callbacks, this.options, this.acquireWriter, this.broker.inflight, owner);
    this.retainedLocks.delete(lock); attachHandle();
    try {
      // spawn 可能晚于取消返回；先交付 handle，再检查取消，停止无需等待首次持久化或 ready。
      callbacks.onHandle?.(handle);
      if (signal?.aborted) { await handle.stop(); signal.throwIfAborted(); }
      await handle.persist(); return handle;
    }
    catch (error) { try { await handle.stop(); } finally { await handle.drain(); } throw error; }
  }
}
class RpcHandle implements DriverHandle {
  readonly identity: ProcessIdentity; readonly ready: Promise<void>; readonly exited: Promise<void>;
  private resolveReady!: () => void; private rejectReady!: (error: unknown) => void; private resolveExit!: () => void;
  private locks = new Map<string, SessionWriterLock>(); private current: SessionWriterLock;
  private enabled = false; private stopping = false; private stopPromise?: Promise<StopReport>; private fatalReason?: string;
  private timer?: ReturnType<typeof setTimeout>; private pendingTarget?: string; private switchFailure?: unknown;
  private generation = 0; private initialization = Promise.resolve(); private started = false; private listeners: (() => void)[] = [];
  private readonly recordFile: string; private persistence = Promise.resolve();
  private targets = new Set<Promise<boolean>>(); private cleanupErrors: unknown[] = [];
  private rpcWaits = new Set<(error: unknown) => void>(); private rpcWaitFailure?: PaneError;
  constructor(private readonly proc: ManagedProcess, lock: SessionWriterLock, private readonly revoke: () => void,
    private readonly spec: DriverSpec, private readonly callbacks: DriverCallbacks, private readonly options: DriverOptions,
    private readonly acquireWriter: typeof acquireSessionWriterLock, private readonly inflight: Inflight, private readonly owner: InflightOwner) {
    this.identity = proc.identity; this.current = lock; this.locks.set(fileKey(lock.sessionFile), lock);
    this.recordFile = path.join(options.home, "run", `${proc.identity.runId}.json`);
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; }); this.ready.catch(() => {});
    this.exited = new Promise((resolve) => { this.resolveExit = resolve; });
    // 资源 owner 覆盖空闲持锁、停止及迟到清理；失败另外交给实例保存，不能阻塞排空本身。
    void this.exited.then(() => this.drain()).then(() => owner.close(), error => { callbacks.onCleanupFailure?.(error); owner.close(); });
    this.listeners.push(proc.rpc.onEvent((event) => callbacks.onRecord(event)), proc.rpc.onUiRequest((event) => callbacks.onRecord(event)), proc.rpc.onError((error) => {
      if (carriesUnconfirmedCleanup(error)) callbacks.onCleanupFailure?.(error);
      this.fail("RPC 传输故障", error);
    }));
    this.armTimeout();
    void proc.rpc.closed.then(() => { if (!this.stopping) this.fail("RPC 输出管道关闭"); });
    void proc.exited.then((info) => { if (!this.stopping) this.fail(this.started ? "pi 进程意外退出" : `pane-bridge 就绪前退出（${info.code}）：${proc.stderrTail()}`); });
  }
  private hostkit<T>(operation: () => Promise<T>, cleanup = false): Promise<T> {
    return this.owner.run("hostkit", () => observeHostkit(operation, this.callbacks.onCleanupFailure, cleanup));
  }
  private release(lock: SessionWriterLock, switched = false): Promise<void> {
    this.inflight.assertCleanupAllowed();
    return this.hostkit(() => lock.release(switched ? { writerSwitchedAway: true } : undefined), !switched);
  }
  private rpc(command: RpcCommand, options: { timeoutMs?: number }): Promise<RpcResponse> {
    return this.owner.run("hostkit", () => {
      if (this.rpcWaitFailure) return Promise.reject(this.rpcWaitFailure);
      return new Promise<RpcResponse>((resolve, reject) => {
        const cancel = (error: unknown) => { this.rpcWaits.delete(cancel); reject(error); };
        this.rpcWaits.add(cancel);
        // 仅终结 pane 的等待；底层传输仍独立观察迟到清理错误，不伪造远端结果。
        void observeHostkit(() => this.proc.rpc.send(command, options), this.callbacks.onCleanupFailure).then(
          response => { this.rpcWaits.delete(cancel); resolve(response); }, cancel);
      });
    });
  }
  private endRpcWaits(): void {
    this.rpcWaitFailure ??= new PaneError("rpcResultUnknown", "停止未确认，无法确认 RPC 操作结果；请核查会话和恢复记录", 503);
    for (const cancel of this.rpcWaits) cancel(this.rpcWaitFailure);
  }
  get sessionFile(): string { return this.current.sessionFile; }
  get acceptingInput(): boolean { return this.enabled && !this.stopping; }
  persist(): Promise<void> {
    if (this.stopping) return this.persistence;
    return this.owner.run("persist", () => this.performPersist());
  }
  private performPersist(): Promise<void> {
    const write = this.persistence.then(async () => {
      if (this.stopping) return;
      await this.writeRecord();
    });
    // 停止等待已进入的写入（含 rename）结束；停止后才进入的持久化不创建文件。
    this.persistence = write.catch(() => {}); return write;
  }
  private async writeRecord(): Promise<void> {
    const data = JSON.stringify({ identity: this.identity, sessionFile: this.sessionFile, cwd: this.spec.cwd });
    await mkdir(path.dirname(this.recordFile), { recursive: true });
    const temp = this.recordFile + ".tmp"; await writeFile(temp, data, { mode: 0o600 }); await rename(temp, this.recordFile);
  }
  private armTimeout(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail("pane-bridge 就绪超时，请重启会话"), duration(this.options.readyTimeoutMs, 10000)); this.timer.unref();
  }
  private target(file: string): Promise<boolean> {
    const operation = this.owner.run("target", () => this.acquireTarget(file)); this.targets.add(operation);
    void operation.then(() => this.targets.delete(operation), (error) => {
      this.targets.delete(operation);
      // 关闭期间恢复失败可能留下隔离锁；不能把失败当作已排空并释放实例锁。
      if (this.stopping && !(error instanceof PaneError && ["bridgeStopping", "externalWriter"].includes(error.code))) this.cleanupErrors.push(error);
    });
    return operation;
  }
  private async acquireTarget(file: string): Promise<boolean> {
    const key = fileKey(file); if (this.locks.has(key)) return true;
    const lock = await acquireRecoveredWriter(file, this.options.home, this.options.instanceId, this.options.stopOptions, this.acquireWriter, this.callbacks.onCleanupFailure);
    // 取锁可能晚于停止返回；迟到锁不登记 writer，仍须在停止确认后清理。
    this.locks.set(key, lock);
    if (this.stopping) {
      try { await this.stop(); await this.release(lock); this.locks.delete(key); }
      catch (error) { this.cleanupErrors.push(error); this.callbacks.onRecord({ type: "pane_diagnostic", message: `迟到目标锁清理未确认：${String(error)}` }); throw error; }
      throw new PaneError("bridgeStopping", "会话正在停止，目标写锁已释放", 409);
    }
    // 保留每个已取得的目标锁，直到 session_start 确认切走或写者停止。
    await this.hostkit(() => lock.update({ writer: this.identity, state: "running" }));
    assert(!this.stopping, "bridgeStopping", "会话正在停止", 409); return true;
  }
  bridgeEvent(event: any): Promise<any> { return this.inflight.run("driver.bridgeEvent", () => this.performBridgeEvent(event)); }
  private async performBridgeEvent(event: any): Promise<any> {
    assert(!this.stopping, "bridgeStopping", "会话正在停止", 409);
    switch (event.type) {
      case "trust": {
        // 新目录的信任决定可以等待用户；就绪截止时间从决定返回后计算，不能在弹窗期间杀掉写者。
        clearTimeout(this.timer);
        try { return { decision: await this.options.onTrust?.(event.cwd) }; }
        finally { if (!this.stopping && !this.enabled) this.armTimeout(); }
      }
      case "instance":
      case "beforeSwitch":
      case "beforeFork": return { accepted: true };
      case "lock": {
        assert(typeof event.target === "string" && path.isAbsolute(event.target), "invalidTarget", "会话目标必须是绝对路径");
        return { acquired: await this.target(event.target) };
      }
      case "shutdown": {
        if (event.reason === "quit") { this.enabled = false; return { accepted: true }; }
        this.enabled = false; const generation = ++this.generation; this.armTimeout();
        if (typeof event.target === "string") {
          this.pendingTarget = event.target;
          try { if (!await this.target(event.target)) throw new Error("目标会话正被别处托管"); }
          catch (error) { if (!this.stopping && generation === this.generation) this.switchFailure = error; }
        }
        return { accepted: true };
      }
      case "bridgeReady": {
        assert(typeof event.sessionFile === "string" && typeof event.sessionId === "string", "invalidReady", "pane-bridge 缺少会话身份");
        const generation = this.generation;
        // pi 进程内切换会话后，/new、fork、clone 的目录各版本不同：1.5–1.7 用目标文件所在的目录，
        // 1.8 起沿用拉起时传给源会话的 --session-dir。这里按当前 cwd 算出与拉起时同一规则的目录，由 pane-bridge 在
        // session_start 里改写后才结束处理器，切换后的第一个命令已使用新目录。
        let sessionDir: string | undefined;
        if (this.options.sessionDirFor && typeof event.cwd === "string" && path.isAbsolute(event.cwd)) {
          try { sessionDir = await this.options.sessionDirFor(event.cwd); }
          catch (error) { this.fail("无法确定会话目录", error); throw error; }
          assert(!this.stopping, "bridgeStopping", "会话正在停止", 409);
        }
        // session_start 处理器等待此 HTTP 回应；RPC 在回应之后才会处理初始化命令。
        // 调度时即登记；关闭不能越过尚未进入 setImmediate 的初始化。
        const scheduled = new Promise<void>(resolve => setImmediate(resolve));
        this.initialization = this.owner.run("initialize", () => this.initialization.then(async () => {
            await scheduled;
            if (this.stopping || generation !== this.generation) return;
            if (this.switchFailure) throw this.switchFailure;
            const destination = this.locks.get(fileKey(event.sessionFile));
            assert(destination, "unlockedWriter", "pi 切换到未取得写锁的会话");
            const state = await this.raw({ type: "get_state" });
            if (this.stopping || generation !== this.generation) return;
            assert(fileKey(state.data.sessionFile) === fileKey(event.sessionFile) && state.data.sessionId === event.sessionId, "readyMismatch", "pane-bridge 与 RPC 的会话身份不符");
            const entries = await this.raw({ type: "get_entries" });
            if (this.stopping || generation !== this.generation) return;
            for (const [key, lock] of this.locks) if (lock !== destination) {
              await this.release(lock, true); this.locks.delete(key);
              if (this.stopping || generation !== this.generation) return;
            }
            this.current = destination; this.pendingTarget = undefined;
            await this.persist();
            if (this.stopping || generation !== this.generation) return;
            this.callbacks.onReady({ ...state.data, projectTrusted: event.trusted, cwd: event.cwd }, entries.data, event.reason, this);
            if (this.stopping || generation !== this.generation) return;
            this.enabled = true; this.started = true; clearTimeout(this.timer); this.resolveReady();
          })).catch((error) => this.fail("pane-bridge 重绑定失败", error));
        return sessionDir ? { accepted: true, sessionDir } : { accepted: true };
      }
      default: throw new PaneError("unknownBridgeEvent", "不支持此 pane-bridge 请求");
    }
  }
  private raw(command: RpcCommand, timeoutMs = this.options.rpcTimeoutMs ?? 30000, trackResult = false): Promise<any> {
    return this.rpc(command, trackResult ? {} : { timeoutMs }).then((response) => { assert(response.success, "rpcRejected", response.error ?? "pi 拒绝命令", 409); return response; });
  }
  send(command: RpcCommand, opts?: { timeoutMs?: number; trackResult?: boolean }): Promise<RpcResponse> {
    return this.inflight.run("driver.send", () => this.performSend(command, opts));
  }
  private async performSend(command: RpcCommand, opts?: { timeoutMs?: number; trackResult?: boolean }): Promise<RpcResponse> {
    assert(this.acceptingInput, "bridgeNotReady", "pane-bridge 尚未就绪或会话正在停止", 409);
    let response: RpcResponse;
    try { response = await this.raw(command, opts?.timeoutMs, opts?.trackResult); }
    catch (error) {
      if (opts?.trackResult && !(error instanceof PaneError && error.code === "rpcRejected"))
        throw new PaneError("rpcResultUnknown", "RPC 连接中断，无法确认操作结果；请读取会话状态核对", 503);
      throw error;
    }
    if (["prompt", "new_session", "fork", "clone"].includes(command.type) && this.enabled && !this.pendingTarget && this.locks.size > 1) {
      const generation = this.generation;
      try {
        const state = await this.raw({ type: "get_state" });
        if (!this.stopping && generation === this.generation && this.enabled && !this.pendingTarget && fileKey(state.data.sessionFile) === fileKey(this.current.sessionFile)) {
          for (const [key, lock] of this.locks) if (lock !== this.current) {
            await this.release(lock, true); this.locks.delete(key);
            if (this.stopping || generation !== this.generation) break;
          }
        }
      } catch (error) {
        // 控制响应已经确认；清理故障只记录诊断并停止写者，锁在确认进程退出前继续保留。
        this.callbacks.onRecord({ type: "pane_diagnostic", message: `切换后写锁清理未确认：${String(error)}` });
        this.fail("切换后写锁清理未确认", error);
      }
    }
    return response;
  }
  respondUi(response: ExtensionUiResponse): void {
    this.inflight.runSync("driver.respondUi", () => {
      assert(this.acceptingInput, "bridgeNotReady", "pane-bridge 尚未就绪", 409);
      observeHostkitSync(() => this.proc.rpc.respondUi(response), this.callbacks.onCleanupFailure);
    });
  }
  private fail(reason: string, error?: unknown): void {
    if (this.stopping) return;
    this.fatalReason = `${reason}${error ? `：${String(error)}` : ""}`;
    this.rejectReady(new PaneError("bridgeFailed", this.fatalReason, 503));
    void this.stop().catch(() => {});
  }
  stop(): Promise<StopReport> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true; this.enabled = false; clearTimeout(this.timer); this.revoke();
    this.stopPromise = this.owner.run("stop", () => this.performStop()); return this.stopPromise;
  }
  async drain(): Promise<void> {
    // exited 只表示退出回调已执行；排空必须同时保留缓存的停止结果及迟到清理错误。
    // stop 不等待 target 或 initialization，迟到目标可以安全等待同一个 stop 结果。
    const results = await Promise.allSettled([this.stop(), this.initialization, ...this.targets]);
    // 目标请求的 bridgeStopping/externalWriter 拒绝不是清理失败；未确认的清理由 cleanupErrors 保存。
    const errors = [...this.cleanupErrors];
    if (results[0]!.status === "rejected") errors.push(results[0]!.reason);
    if (errors.length) throw new AggregateError(errors, "会话停止或目标锁清理未确认");
  }
  private async performStop(): Promise<StopReport> {
    let report: StopReport | undefined; let failure: unknown;
    try {
      for (const lock of this.locks.values()) { try { await this.hostkit(() => lock.update({ state: "stopping" })); } catch (error) { failure ??= error; } }
      // 清出的文字交给会话层保存，不能随进程结束而丢失；保存失败由回调自行报告，不影响停止。
      let settle: ((cleared: ClearedQueue | undefined) => Promise<void>) | undefined;
      try { settle = this.callbacks.beforeClearQueue?.(); } catch { /* 回调不得阻止停止。 */ }
      let cleared: ClearedQueue | undefined;
      try { const response = await this.rpc({ type: "clear_queue" }, { timeoutMs: 2000 }); if (response.success) cleared = (response.data ?? {}) as ClearedQueue; }
      catch { /* 管道已关闭时仍执行 hostkit 的停止和身份复查。 */ }
      // 落盘挂起时不能拖住进程停止：超过期限后继续停止，保存在后台完成或失败。
      if (settle) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([settle(cleared).catch(() => {}), new Promise<void>((resolve) => { timer = setTimeout(resolve, CLEARED_SAVE_TIMEOUT_MS); })]);
        clearTimeout(timer);
      }
      report = await this.hostkit(() => this.proc.stop(this.options.stopOptions), true); await this.hostkit(() => verifyStopped(this.identity, report!));
      if (failure) throw failure;
      for (const lock of this.locks.values()) await this.release(lock); this.locks.clear();
      await this.persistence;
      this.inflight.assertCleanupAllowed(); await rm(this.recordFile + ".tmp", { force: true });
      this.inflight.assertCleanupAllowed(); await rm(this.recordFile, { force: true });
      return report;
    } catch (error) { failure = error; this.endRpcWaits(); throw error; }
    finally {
      for (const off of this.listeners.splice(0)) off();
      this.rejectReady(new PaneError("interrupted", this.fatalReason ?? "会话已关闭", 409));
      const reason = this.fatalReason ?? (report?.steps.some((step) => step.step === "abort" && !step.ok) ? "停止超时，已强制结束进程" : "会话已关闭");
      this.callbacks.onExit(reason, report, failure); this.resolveExit();
    }
  }
}
