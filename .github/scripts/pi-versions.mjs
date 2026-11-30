// CI 读写已测 pi 版本名单 packages/server/pi-versions.json，服务端运行时读同一文件。
// 用法：
//   node .github/scripts/pi-versions.mjs matrix            输出 pi=<JSON 数组>：名单里最旧和最新的确切版本
//   node .github/scripts/pi-versions.mjs check <version>   输出 line=<次版本线> 和 listed=true|false；不是 x.y.z 正式版时退出码为 1
//   node .github/scripts/pi-versions.mjs add <version>     把版本写进名单（同一次版本线已有记录时替换）
// 输出为 GITHUB_OUTPUT 的 key=value 格式。名单文件可用环境变量 PI_VERSIONS_FILE 指向别处（测试用）。
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const file = process.env.PI_VERSIONS_FILE || fileURLToPath(new URL("../../packages/server/pi-versions.json", import.meta.url));

function line(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? "");
  return match ? `${Number(match[1])}.${Number(match[2])}` : undefined;
}
function compare(a, b) {
  const [am, an] = a.split(".").map(Number); const [bm, bn] = b.split(".").map(Number);
  return am - bm || an - bn;
}
function load() {
  const tested = JSON.parse(readFileSync(file, "utf8")).tested;
  if (!tested || typeof tested !== "object" || Array.isArray(tested) || !Object.keys(tested).length) throw new Error(`${file}：tested 必须为非空对象`);
  for (const [key, version] of Object.entries(tested)) if (!/^\d+\.\d+$/.test(key) || line(version) !== key) throw new Error(`${file}：名单项无效：${key}`);
  return tested;
}
function fail(message) { console.error(message); process.exit(1); }

const [command, version] = process.argv.slice(2);
const tested = load();
if (command === "matrix") {
  const lines = Object.keys(tested).sort(compare);
  const versions = [...new Set([tested[lines[0]], tested[lines.at(-1)]])];
  console.log(`pi=${JSON.stringify(versions)}`);
} else if (command === "check") {
  const key = line(version);
  if (!key) fail(`不是 x.y.z 形式的正式版：${version}`);
  console.log(`line=${key}`);
  console.log(`listed=${Object.hasOwn(tested, key)}`);
} else if (command === "add") {
  const key = line(version);
  if (!key) fail(`不是 x.y.z 形式的正式版：${version}`);
  const next = Object.fromEntries(Object.entries({ ...tested, [key]: version }).sort(([a], [b]) => compare(a, b)));
  writeFileSync(file, `${JSON.stringify({ tested: next }, null, 2)}\n`);
} else fail("用法：pi-versions.mjs matrix | check <version> | add <version>");
