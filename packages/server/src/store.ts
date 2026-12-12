import { randomUUID } from "node:crypto";
import { readFile, copyFile, mkdtemp, rm, writeFile, mkdir, readdir } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { comparisonKey, realPathOrPending, type PiInstall } from "pi-hostkit";
import { assert } from "./errors.js";
import { firstUserText } from "./session-title.js";

export interface Entry { type: string; id: string; parentId: string | null; [key: string]: any }
export interface SessionFile { header?: Record<string, any>; entries: Entry[]; leafId: string | null; diagnostics: string[] }
export function parseSession(text: string): SessionFile {
  const records: any[] = []; const diagnostics: string[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      if (item && typeof item === "object" && typeof item.type === "string") records.push(item);
      else diagnostics.push(`第 ${index + 1} 行不是会话条目`);
    } catch { diagnostics.push(`第 ${index + 1} 行不完整或不是 JSON，已跳过`); }
  }
  const header = records.find((r) => r.type === "session");
  const version = header?.version ?? 1;
  assert(version >= 1 && version <= 3, "sessionVersion", "不支持此会话文件版本");
  if (version < 2) {
    let previous: string | null = null;
    for (const entry of records) {
      if (entry.type === "session") continue;
      entry.id = randomUUID().slice(0, 8); entry.parentId = previous; previous = entry.id;
      if (entry.type === "compaction" && typeof entry.firstKeptEntryIndex === "number") {
        entry.firstKeptEntryId = records[entry.firstKeptEntryIndex]?.id; delete entry.firstKeptEntryIndex;
      }
    }
  }
  if (version < 3) for (const entry of records) if (entry.type === "message" && entry.message?.role === "hookMessage") entry.message.role = "custom";
  const entries = records.filter((r) => r.type !== "session" && typeof r.id === "string") as Entry[];
  return { header: header && { ...header, version: 3 }, entries, leafId: entries.at(-1)?.id ?? null, diagnostics };
}
export async function readSession(file: string): Promise<SessionFile> {
  try { return parseSession(await readFile(file, "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: [], leafId: null, diagnostics: [] }; throw error; }
}
export function branch(entries: readonly Entry[], leafId: string | null): Entry[] {
  const index = new Map(entries.map((e) => [e.id, e])); const result: Entry[] = []; const seen = new Set<string>();
  for (let id = leafId; id;) {
    assert(!seen.has(id), "sessionCycle", "会话条目存在循环引用"); seen.add(id);
    const entry = index.get(id); if (!entry) break;
    result.push(entry); id = entry.parentId;
  }
  return result.reverse();
}
export function fileKey(file: string): string {
  return comparisonKey(realPathOrPending(file));
}
/** 目录占位有歧义时，只读到首条文本即关闭文件，不再读余下存档。 */
async function readFirstUserText(file: string): Promise<string> {
  const input = createReadStream(file, { encoding: "utf8" }); const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let entry: Entry; try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || typeof entry !== "object") continue;
      const text = firstUserText([entry]); if (text) return text;
    }
    return "";
  } finally { lines.close(); input.destroy(); }
}
/**
 * pi 子进程里 `os.homedir()` 的结果（pi 1.5.0–1.10.0 的 `getAgentDir()` 和 `normalizePath` 都用它）。
 * pi 子进程使用传入的这份环境，所以按这份环境取值，不直接用 pane 进程自己的主目录。
 * Node 24 的 `os.homedir()` 在 Windows 上读 `USERPROFILE`、其他平台读 `HOME`，变量存在就用它的值（其他平台上空字符串也照用；
 * Windows 上为空或不足 3 个字符时报错，pi 无法启动，这里原样返回）。传入的环境里没有这个变量时：
 * - 其他平台：子进程里也没有 `HOME`，`os.homedir()` 取系统账号记录的主目录，即 `os.userInfo().homedir`；
 *   查不到账号时 pi 无法启动，这里退回 pane 进程的主目录。
 * - Windows：Node（libuv）拉起子进程时会把缺少的 `USERPROFILE` 等必需变量从父进程补进环境，
 *   pi 子进程由 pane 进程经 hostkit 拉起，得到的是 pane 进程的 `USERPROFILE`，所以取 pane 进程的 `os.homedir()`。
 * 环境就是 `process.env` 时与 `os.homedir()` 相同。
 */
export function piHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === "win32") return env.USERPROFILE ?? homedir();
  if (env.HOME !== undefined) return env.HOME;
  try { return userInfo().homedir; } catch { return homedir(); }
}
/**
 * 按 pi `settings-manager.js` 的 `loadFromStorage` 读取一层设置（pi 1.5.0–1.10.0 相同）：文件不存在或为零字节时是空设置；
 * 读取或解析出错、或内容不是对象时，pi 记一条设置诊断并只舍弃这一层，这里同样舍弃并打印警告，不让请求失败。
 */
async function readSettingsLayer(file: string): Promise<Record<string, unknown>> {
  let text: string;
  try { text = await readFile(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`无法读取 pi 设置，已忽略：${file}`, error);
    return {};
  }
  if (!text) return {};
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ""));
    // pi 的迁移步骤对 null 和非对象值抛错，这一层随之被舍弃。
    if (value !== null && typeof value === "object") return value;
    console.warn(`pi 设置不是 JSON 对象，已忽略：${file}`);
  } catch (error) { console.warn(`pi 设置不是有效的 JSON，已忽略：${file}`, error); }
  return {};
}
/**
 * 按 pi `utils/paths.js` 的 `normalizePath` 展开设置和环境变量中的路径（pi 1.5.0–1.10.0 相同，pi 未从包入口导出）：
 * Windows 上把 `/c/...`、`/mnt/c/...`、`/cygdrive/c/...` 转成盘符路径；`~`、`~/` 和 Windows 上的 `~\` 展开为主目录；
 * `file://` URL 转成路径。相对路径原样返回，由调用方按 cwd 解析。
 * 主目录取 `piHomeDir(env)`。
 */
export function expandPiPath(input: string, env: NodeJS.ProcessEnv = process.env): string {
  const windows = process.platform === "win32";
  let value = input;
  if (windows && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\")) {
    const match = value.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
    if (match) value = `${match[1].toUpperCase()}:\\${match[2]?.replaceAll("/", "\\") ?? ""}`;
  }
  const home = piHomeDir(env);
  if (value === "~") return home;
  if (value.startsWith("~/") || windows && value.startsWith("~\\")) return path.join(home, value.slice(2));
  if (/^file:\/\//.test(value)) return fileURLToPath(value);
  return value;
}
/**
 * 没有配置会话目录时 pi 为 cwd 使用的目录：`<agent 目录>/sessions/--<编码后的 cwd>--`，
 * 编码去掉开头的一个路径分隔符，再把 `/`、`\`、`:` 换成 `-`。
 * 依据：pi `dist/core/session-manager.js` 的 `getDefaultSessionDirPath()`（1.5.0–1.10.0 相同，未从包入口导出）。
 */
export function defaultSessionDir(agentDir: string, cwd: string): string {
  const encoded = `--${path.resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return path.join(path.resolve(agentDir), "sessions", encoded);
}
export class PiStore {
  private modules?: Promise<any>;
  /** agentDir 是展开 `~` 后的 agent 目录，可以是相对路径：pi 子进程在会话 cwd 中运行，相对路径按该 cwd 解析，见 `agentDirFor()`。 */
  constructor(readonly install: PiInstall, readonly agentDir: string, readonly tmpDir: string, private readonly env: NodeJS.ProcessEnv = process.env) {}
  /** 在 cwd 中运行的 pi 使用的 agent 目录；cwd 省略时（不针对某个项目的列表）按 pane 进程目录解析。 */
  agentDirFor(cwd?: string): string { return path.resolve(cwd ?? process.cwd(), this.agentDir); }
  private api(): Promise<any> { return this.modules ??= import(pathToFileURL(path.join(this.install.packageDir, "dist/index.js")).href); }
  async trust(cwd: string): Promise<{ resources: boolean; saved?: boolean }> {
    const pi = await this.api();
    return { resources: pi.hasTrustRequiringProjectResources(cwd), saved: new pi.ProjectTrustStore(this.agentDirFor(cwd)).get(cwd) };
  }
  /**
   * 新建、fork 和拉起 pi（`--session-dir`）使用的会话目录，取值与在 cwd 中运行的 pi 相同：
   * `PI_CODING_AGENT_SESSION_DIR` 优先，其次是项目 `.pi/settings.json` 与全局 `settings.json` 的 `sessionDir`，
   * 相对路径按 cwd 解析；都没有时用 pi 的默认目录 `defaultSessionDir()`，agent 目录也按 cwd 解析。
   */
  async sessionDir(cwd: string): Promise<string> {
    return await this.configuredSessionDir(cwd) ?? defaultSessionDir(this.agentDirFor(cwd), cwd);
  }
  /**
   * 环境变量或设置指定的会话目录；cwd 省略时只读全局设置，agent 目录和环境变量的相对路径按 pane 进程目录、设置的相对路径按 agent 目录解析。
   * 展开后为空字符串（如主目录为空时的 `~`）按未配置处理：pi 把这个空值交给 `SessionManager`，后者对空值使用默认目录。
   * 环境变量非空时 pi 不再读设置，即使展开后为空。
   */
  private async configuredSessionDir(cwd?: string): Promise<string | undefined> {
    const environment = this.env.PI_CODING_AGENT_SESSION_DIR;
    if (environment) {
      const expanded = expandPiPath(environment, this.env);
      return expanded ? path.resolve(cwd ?? process.cwd(), expanded) : undefined;
    }
    const agentDir = this.agentDirFor(cwd);
    const global = await readSettingsLayer(path.join(agentDir, "settings.json"));
    const project = cwd ? await readSettingsLayer(path.join(cwd, ".pi", "settings.json")) : {};
    // pi 合并两层设置时只跳过 undefined：项目设置写了 sessionDir，即使是 null 或空字符串，也覆盖全局设置；
    // 合并结果为空值时 pi 使用默认目录。非字符串的真值会让 pi 启动失败，这里按未配置处理。
    const setting = project.sessionDir !== undefined ? project.sessionDir : global.sessionDir;
    const expanded = typeof setting === "string" ? expandPiPath(setting, this.env) : "";
    return expanded ? path.resolve(cwd ?? agentDir, expanded) : undefined;
  }
  async list(cwds: string[] = []): Promise<any[]> {
    const pi = await this.api(); const unique = new Map<string, any>();
    const add = (rows: any[]) => { for (const row of rows) unique.set(fileKey(row.path), row); };
    const configured = await this.configuredSessionDir(); const root = configured ?? path.join(this.agentDirFor(), "sessions");
    add(await pi.SessionManager.listAll(root));
    // pi 默认存储按编码后的 cwd 分目录；显式传入根目录的 listAll 只读取该目录本身。
    // 环境变量展开后为空时等于未配置，也按默认存储扫描子目录。
    if (fileKey(root) === fileKey(path.join(this.agentDirFor(), "sessions")) && (configured === undefined || !this.env.PI_CODING_AGENT_SESSION_DIR)) {
      try { for (const entry of await readdir(root, { withFileTypes: true })) if (entry.isDirectory()) add(await pi.SessionManager.listAll(path.join(root, entry.name))); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    for (const cwd of cwds) add(await pi.SessionManager.list(cwd, await this.sessionDir(cwd)));
    const rows: any[] = [];
    for (const row of unique.values()) {
      let text = typeof row.firstMessage === "string" ? row.firstMessage : "";
      if (text === "(no messages)") {
        if (row.messageCount === 0 || typeof row.allMessagesText === "string" && !row.allMessagesText.includes(text)) text = "";
        else {
          // 占位值也可能是用户真的输入的文本；仅此歧义需要只读复核。
          try { text = await readFirstUserText(row.path); }
          catch (error) { console.warn(`无法读取会话标题：${row.path}`, error); continue; }
        }
      }
      rows.push({ ...row, firstUserText: text });
    }
    return rows;
  }
  async fork(source: string, cwd: string, sessionDir: string): Promise<string> {
    await mkdir(this.tmpDir, { recursive: true }); await mkdir(sessionDir, { recursive: true });
    const temp = await mkdtemp(path.join(this.tmpDir, "fork-"));
    try {
      const copy = path.join(temp, "source.jsonl"); await copyFile(source, copy);
      const pi = await this.api(); const manager = pi.SessionManager.forkFrom(copy, cwd, sessionDir);
      const target: string = manager.getSessionFile();
      const text = await readFile(target, "utf8"); const end = text.indexOf("\n");
      const header = JSON.parse(end < 0 ? text : text.slice(0, end)); header.parentSession = realPathOrPending(source);
      await writeFile(target, JSON.stringify(header) + (end < 0 ? "\n" : text.slice(end)), { mode: 0o600 });
      return target;
    } finally { await rm(temp, { recursive: true, force: true }); }
  }
}
