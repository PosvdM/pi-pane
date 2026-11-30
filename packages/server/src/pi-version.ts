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

/** 已测过的 pi 不带 rules；未测过的 pi 带 hostkit `checkPiRules` 的核对结果。 */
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
const MAX_RULES_DETAILS = 5;

function versionLine(version: string): string | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match ? `${Number(match[1])}.${Number(match[2])}` : undefined;
}

function compareLines(a: string, b: string): number {
  const [am, an] = a.split(".").map(Number); const [bm, bn] = b.split(".").map(Number);
  return am - bm || an - bn;
}

/** 校验名单文件内容：至少一条，键为 `x.y`，值为该次版本线上的 `x.y.z` 正式版。 */
export function parseTestedPiVersions(value: unknown): TestedPiVersions {
  const tested = (value as { tested?: unknown } | null)?.tested;
  if (!tested || typeof tested !== "object" || Array.isArray(tested) || Object.keys(tested).length === 0) throw new Error("tested 必须为非空对象");
  const result: Record<string, string> = {};
  for (const [line, version] of Object.entries(tested)) {
    if (!/^\d+\.\d+$/.test(line) || typeof version !== "string" || versionLine(version) !== line) throw new Error(`名单项无效：${line}`);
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

/**
 * 不支持的 pi 拒绝启动；未测过的 pi 照常运行，并用 hostkit 当场核对路径规则和参数解析。
 * 核对不通过时 pi-pane 也不拒绝，只在提示里说明写锁依赖的参数解析可能不一致。
 */
export async function assessPi(install: PiInstall, tested: TestedPiVersions, check: (install: PiInstall) => Promise<PiRulesCheck> = checkPiRules): Promise<PiVersionStatus> {
  if (!install.supported) throw new PaneError("piVersion", unsupportedPiMessage(install));
  const testedLines = Object.keys(tested).sort(compareLines);
  if (isTestedPiVersion(install.version, tested)) return { version: install.version, tested: true, testedLines };
  let rules: PiRulesCheck;
  try { rules = await check(install); }
  catch (error) { rules = { ok: false, reason: "unverifiable", details: [error instanceof Error ? error.message : String(error)] }; }
  return { version: install.version, tested: false, testedLines, rules };
}

function rulesFailed(status: PiVersionStatus): Extract<PiRulesCheck, { ok: false }> | undefined {
  return status.rules && !status.rules.ok ? status.rules : undefined;
}

function testedText(status: PiVersionStatus): string {
  return status.testedLines.map((line) => `${line}.x`).join("、");
}

/** 未测过时浏览器顶部的常驻横幅；已测过时没有横幅。 */
export function piVersionBanner(status: PiVersionStatus): PaneBanner | undefined {
  if (status.tested) return undefined;
  const failed = rulesFailed(status);
  const body = [`已测过的 pi 版本：${testedText(status)}。pi-pane 照常运行；遇到问题时可以改用已测过的版本。`];
  if (failed) {
    body.push(`${RULES_SENTENCE}。pi-hostkit 的核对结果：${failed.reason === "mismatch" ? "不一致" : "无法核对"}。`);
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

/** 未测过时终端输出的一行警告。 */
export function piVersionWarning(status: PiVersionStatus): string | undefined {
  if (status.tested) return undefined;
  const failed = rulesFailed(status);
  return `警告：pi ${status.version} 未测过（已测过：${testedText(status)}），照常运行。`
    + (failed ? `${RULES_SENTENCE}（${failed.reason === "mismatch" ? "不一致" : "无法核对"}：${failed.details.join("；")}）。` : "");
}
