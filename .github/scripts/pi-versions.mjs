#!/usr/bin/env node
// CI 读写已测 pi 版本名单 packages/server/pi-versions.json，服务端运行时读同一文件。格式：
//   { "tested": { "1.5": "1.5.0", "1.7": "1.7.0" } }
// 键是次版本线，值是该线上在三平台 CI 实际通过的确切版本。
//
// 用法（输出为 GITHUB_OUTPUT 的 key=value 格式）：
//   node .github/scripts/pi-versions.mjs matrix            输出 pi=<JSON 数组>：名单里最旧和最新的确切版本
//   node .github/scripts/pi-versions.mjs check <version>   输出 version、line、listed、versions 四行；不是 x.y.z 正式版时退出码为 1
//   node .github/scripts/pi-versions.mjs add <version>     把版本写进名单；该次版本线已在名单中时报错
//   node .github/scripts/pi-versions.mjs latest <file>     输出 file（`npm view <包> versions --json` 的输出）中最新的正式版
// 名单文件可用环境变量 PI_VERSIONS_FILE 指向别处（测试用）。
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TESTED_FILE = process.env.PI_VERSIONS_FILE || fileURLToPath(new URL("../../packages/server/pi-versions.json", import.meta.url));

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const LINE = /^(\d+)\.(\d+)$/;

/** `x.y.z` 所在的次版本线 `x.y`；不是正式版的版本号抛错。 */
export function lineOf(version) {
  const match = VERSION.exec(version ?? "");
  if (!match) throw new Error(`不是 x.y.z 形式的正式版：${JSON.stringify(version)}`);
  return `${Number(match[1])}.${Number(match[2])}`;
}

/** 按数字逐段比较两个由相同个数的数字段组成的版本号（`x.y` 或 `x.y.z`）。 */
function compareNumeric(a, b) {
  const x = a.split(".").map(BigInt);
  const y = b.split(".").map(BigInt);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/** 校验名单内容，返回按次版本线排序的 `[line, version]` 列表。 */
export function parseTested(text) {
  const tested = JSON.parse(text)?.tested;
  if (!tested || typeof tested !== "object" || Array.isArray(tested)) throw new Error("tested 必须是对象");
  const entries = Object.entries(tested);
  if (entries.length === 0) throw new Error("名单为空");
  for (const [line, version] of entries) {
    if (!LINE.test(line)) throw new Error(`次版本线写法不对：${JSON.stringify(line)}`);
    if (typeof version !== "string" || !VERSION.test(version) || lineOf(version) !== line) throw new Error(`${line} 的版本不在这条次版本线上：${JSON.stringify(version)}`);
  }
  return entries.sort((a, b) => compareNumeric(a[0], b[0]));
}

/** 普通 CI 要测的版本：名单中最旧和最新的确切版本（只有一条线时只有一个）。 */
export function matrixVersions(entries) {
  return [...new Set([entries[0][1], entries.at(-1)[1]])];
}

/** 把 `version` 加进名单后的文件内容。 */
export function addVersion(entries, version) {
  const line = lineOf(version);
  if (entries.some(([l]) => l === line)) throw new Error(`次版本线 ${line} 已在名单中`);
  const tested = Object.fromEntries([...entries, [line, version]].sort((a, b) => compareNumeric(a[0], b[0])));
  return `${JSON.stringify({ tested }, null, 2)}\n`;
}

/**
 * `npm view <包> versions --json` 输出中最新的正式版（`x.y.z`，不含预发布版）。
 * npm 的 `latest` 标签可能指向预发布版，所以不用它。没有正式版时抛错。
 */
export function latestRelease(text) {
  const data = JSON.parse(text);
  const versions = (Array.isArray(data) ? data : [data]).filter((v) => typeof v === "string" && VERSION.test(v));
  if (versions.length === 0) throw new Error("没有正式版");
  return versions.sort(compareNumeric).at(-1);
}

function main([command, arg]) {
  if (command === "latest") {
    console.log(latestRelease(readFileSync(arg, "utf8")));
    return;
  }
  const entries = parseTested(readFileSync(TESTED_FILE, "utf8"));
  if (command === "matrix") {
    console.log(`pi=${JSON.stringify(matrixVersions(entries))}`);
  } else if (command === "check") {
    const line = lineOf(arg);
    console.log(`version=${arg}`);
    console.log(`line=${line}`);
    console.log(`listed=${entries.some(([l]) => l === line)}`);
    console.log(`versions=${JSON.stringify([arg])}`);
  } else if (command === "add") {
    writeFileSync(TESTED_FILE, addVersion(entries, arg));
  } else {
    throw new Error("用法：pi-versions.mjs matrix | check <version> | add <version> | latest <file>");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
