import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkPiRules, MIN_PI_VERSION, type PiInstall, type PiRulesCheck } from "pi-hostkit";
import type { PaneBanner } from "@pi-pane/plugin-api";
import { PaneError } from "./errors.js";

/**
 * 已测名单：键是次版本线（如 "1.7"），值是在三平台 CI 上实际通过的确切版本。同一次版本线上的补丁版本都算已测过。
 * 名单文件是 packages/server/pi-versions.json，CI 的矩阵和定时跟踪读同一文件，修改规则见 docs/development.md。
 */
export type TestedPiVersions = Readonly<Record<string, string>>;

/**
 * pi 的版本状态。已测过的 pi 不核对，没有 rules；未测过的 pi 在后台用 hostkit 的 `checkPiRules` 核对，
 * 核对结束前没有 rules，结束后带上核对结果。
 */
export interface PiVersionStatus {
  version: string;
  tested: boolean;
  testedLines: string[];
  rules?: PiRulesCheck;
}

/** pi-pane 自己设置的横幅的来源；`pane` 是插件 id 的保留名，插件不会占用。 */
export const PANE_BANNER_SOURCE = "pane";
export const PI_VERSION_BANNER_ID = "pi-version";
const RULES_SENTENCE = "会话写锁依赖的参数解析可能和这个版本的 pi 不一致";
const RULES_SUBJECT = "会话写锁依赖的路径规则和参数解析";
const MAX_RULES_DETAILS = 5;

// SemVer 2.0.0 的版本号，写法与 hostkit 判断 pi 是否受支持时一致：数字部分不带前导零，预发布标识和构建元数据都是点分隔的非空标识。
const NUMERIC = "0|[1-9]\\d*";
const PRERELEASE_ID = `(?:${NUMERIC}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const BUILD_ID = "[0-9A-Za-z-]+";
const SEMVER = new RegExp(
  `^(${NUMERIC})\\.(${NUMERIC})\\.(${NUMERIC})(?:-(${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*))?(?:\\+${BUILD_ID}(?:\\.${BUILD_ID})*)?$`,
);

/** 正式版所在的次版本线 `x.y`；构建元数据（`+…`）不影响结果，预发布版和解析不了的版本号返回 undefined。 */
export function versionLine(version: string): string | undefined {
  const match = SEMVER.exec(version);
  return match && !match[4] ? `${Number(match[1])}.${Number(match[2])}` : undefined;
}

function compareLines(a: string, b: string): number {
  const [am, an] = a.split(".").map(Number); const [bm, bn] = b.split(".").map(Number);
  return am - bm || an - bn;
}

/** 校验名单文件内容：至少一条，键为 `x.y`，值为该次版本线上的 `x.y.z` 正式版（不带构建元数据，与 CI 的名单脚本一致）。 */
export function parseTestedPiVersions(value: unknown): TestedPiVersions {
  const tested = (value as { tested?: unknown } | null)?.tested;
  if (!tested || typeof tested !== "object" || Array.isArray(tested) || Object.keys(tested).length === 0) throw new Error("tested 必须为非空对象");
  const result: Record<string, string> = {};
  for (const [line, version] of Object.entries(tested)) {
    if (!/^\d+\.\d+$/.test(line) || typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version) || versionLine(version) !== line) throw new Error(`名单项无效：${line}`);
    result[line] = version;
  }
  return result;
}

export function loadTestedPiVersions(file: URL = new URL("../pi-versions.json", import.meta.url)): TestedPiVersions {
  try { return parseTestedPiVersions(JSON.parse(readFileSync(file, "utf8"))); }
  catch (error) { throw new PaneError("piVersionList", `已测 pi 版本名单无效（${fileURLToPath(file)}）：${error instanceof Error ? error.message : String(error)}`, 500); }
}

export function isTestedPiVersion(version: string, tested: TestedPiVersions): boolean {
  const line = versionLine(version);
  return line !== undefined && Object.hasOwn(tested, line);
}

export function unsupportedPiMessage(install: Pick<PiInstall, "version" | "unsupportedReason">): string {
  switch (install.unsupportedReason) {
    case "too-old": return `pi ${install.version} 版本过低，需要 ${MIN_PI_VERSION} 及以上的正式版`;
    case "prerelease": return `不支持 pi 预发布版 ${install.version}，请改用 ${MIN_PI_VERSION} 及以上的正式版`;
    default: return `无法识别 pi 版本“${install.version}”，需要 ${MIN_PI_VERSION} 及以上的正式版`;
  }
}

/** 不支持的 pi 拒绝启动；其余按名单分成已测过和未测过。未测过时由调用方在后台用 `verifyPiRules` 核对，结果用 `withRules` 记进状态。 */
export function assessPi(install: PiInstall, tested: TestedPiVersions): PiVersionStatus {
  if (!install.supported) throw new PaneError("piVersion", unsupportedPiMessage(install));
  return { version: install.version, tested: isTestedPiVersion(install.version, tested), testedLines: Object.keys(tested).sort(compareLines) };
}

/**
 * 用 hostkit 当场核对这个 pi 的路径规则和参数解析。hostkit 的核对可能要等子进程，最长约 60 秒，启动流程不等它。
 * 核对抛错时按“无法核对”处理，返回的 Promise 不会 reject。核对不通过时 pi-pane 也不拒绝运行。
 */
export async function verifyPiRules(install: PiInstall, check: (install: PiInstall) => Promise<PiRulesCheck> = checkPiRules): Promise<PiRulesCheck> {
  try { return await check(install); }
  catch (error) { return { ok: false, reason: "unverifiable", details: [error instanceof Error ? error.message : String(error)] }; }
}

export function withRules(status: PiVersionStatus, rules: PiRulesCheck): PiVersionStatus {
  return { ...status, rules };
}

function rulesFailed(status: PiVersionStatus): Extract<PiRulesCheck, { ok: false }> | undefined {
  return status.rules && !status.rules.ok ? status.rules : undefined;
}

function failedText(failed: Extract<PiRulesCheck, { ok: false }>): string {
  return failed.reason === "mismatch" ? "不一致" : "无法核对";
}

function testedText(status: PiVersionStatus): string {
  return status.testedLines.map((line) => `${line}.x`).join("、");
}

/** 未测过时浏览器顶部的常驻横幅；已测过时没有横幅。核对结束前写明正在核对，结束后由调用方用新状态替换。 */
export function piVersionBanner(status: PiVersionStatus): PaneBanner | undefined {
  if (status.tested) return undefined;
  const failed = rulesFailed(status);
  const body = [`已测过的 pi 版本：${testedText(status)}。pi-pane 照常运行；遇到问题时可以改用已测过的版本。`];
  if (!status.rules) body.push(`pi-hostkit 正在核对${RULES_SUBJECT}，核对完成后更新这条提示。`);
  if (failed) {
    body.push(`${RULES_SENTENCE}。pi-hostkit 的核对结果：${failedText(failed)}。`);
    const details = failed.details.slice(0, MAX_RULES_DETAILS);
    if (details.length) body.push(details.map((detail) => `- ${detail.replace(/\s+/g, " ")}`).join("\n"));
    if (failed.details.length > details.length) body.push(`另有 ${failed.details.length - details.length} 项，见终端输出。`);
  }
  return {
    id: PI_VERSION_BANNER_ID, level: "warning",
    title: `pi ${status.version} 未测过${failed ? `，${RULES_SENTENCE}` : ""}`,
    body: body.join("\n\n"),
  };
}

function rulesSentence(failed: Extract<PiRulesCheck, { ok: false }>): string {
  return `${RULES_SENTENCE}（${failedText(failed)}：${failed.details.join("；")}）。`;
}

/** 未测过时终端输出的一行警告；核对还没结束时写明正在后台核对。 */
export function piVersionWarning(status: PiVersionStatus): string | undefined {
  if (status.tested) return undefined;
  const failed = rulesFailed(status);
  return `警告：pi ${status.version} 未测过（已测过：${testedText(status)}），照常运行。`
    + (!status.rules ? `正在后台核对${RULES_SUBJECT}。` : failed ? rulesSentence(failed) : "");
}

/** 后台核对结束后终端补打的警告；核对通过时没有。 */
export function piRulesWarning(status: PiVersionStatus): string | undefined {
  const failed = rulesFailed(status);
  return failed ? `警告：pi ${status.version} ${rulesSentence(failed)}` : undefined;
}
