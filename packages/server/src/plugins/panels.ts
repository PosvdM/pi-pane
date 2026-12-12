// 面板内容的校验与 timeline 分页参数（plugin-api.md“面板”）。
import type { PanelContent, PanelPage } from "@pi-pane/plugin-api";
import { assert } from "../errors.js";

export const PANEL_PAGE_MAX_LIMIT = 200;
export const PANEL_PAGE_DEFAULT_LIMIT = 50;
export const PANEL_CURSOR_MAX_LENGTH = 1024;
const STEP_STATUSES = new Set(["pending", "active", "done", "failed", "skipped"]);

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const optionalString = (value: unknown) => value === undefined || isString(value);
const isId = (value: unknown): value is string => isString(value) && value.length > 0;
const isCursor = (value: unknown): value is string => isString(value) && value.length > 0 && value.length <= PANEL_CURSOR_MAX_LENGTH;
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

function invalid(condition: unknown, what: string): asserts condition {
  assert(condition, "invalidPluginResult", `插件面板内容无效：${what}`, 502);
}

function uniqueIds(list: { id: string }[], what: string): void {
  invalid(new Set(list.map((item) => item.id)).size === list.length, `${what}的 id 重复`);
}

/**
 * 解析浏览器传来的分页参数：没有 before 时不分页（不能单独给 limit）；
 * before 是插件给的 beforeCursor，limit 为 1–200 的整数，省略时取 50。
 */
export function panelPage(before: string | null, limit: string | null): PanelPage | undefined {
  if (before === null) {
    assert(limit === null, "invalidPanelPage", "limit 只能和 before 一起使用");
    return undefined;
  }
  assert(isCursor(before), "invalidPanelPage", `before 必须是 1–${PANEL_CURSOR_MAX_LENGTH} 个字符`);
  const value = limit === null ? PANEL_PAGE_DEFAULT_LIMIT : Number(limit);
  assert(limit === null || /^\d+$/.test(limit), "invalidPanelPage", `limit 必须是 1–${PANEL_PAGE_MAX_LIMIT} 的整数`);
  assert(Number.isSafeInteger(value) && value >= 1 && value <= PANEL_PAGE_MAX_LIMIT, "invalidPanelPage", `limit 必须是 1–${PANEL_PAGE_MAX_LIMIT} 的整数`);
  return { before, limit: value };
}

/**
 * 校验插件返回的面板内容。timeline 和 steps 逐个字段检查；其他已知类型和不认识的类型只检查 type，
 * 不认识的类型由浏览器显示“此面板需要更新的 pi-pane”。带分页参数时内容必须是 timeline。
 */
export function checkPanelContent(value: unknown, page?: PanelPage): PanelContent {
  invalid(isObject(value) && isId(value.type), "缺少 type");
  if (page) invalid(value.type === "timeline", "加载更多时必须返回 timeline");
  if (value.type === "timeline") {
    invalid(Array.isArray(value.items), "items 不是数组");
    invalid(typeof value.hasMoreBefore === "boolean", "hasMoreBefore 不是布尔值");
    invalid(value.beforeCursor === undefined || isCursor(value.beforeCursor), `beforeCursor 必须是 1–${PANEL_CURSOR_MAX_LENGTH} 个字符`);
    invalid(!value.hasMoreBefore || value.beforeCursor !== undefined, "hasMoreBefore 为 true 时缺少 beforeCursor");
    for (const item of value.items as unknown[]) {
      invalid(isObject(item) && isId(item.id) && Number.isSafeInteger(item.seq) && isString(item.badge) && isString(item.author)
        && isString(item.markdown) && isString(item.time) && optionalString(item.note), "timeline 条目字段无效");
      invalid(item.refs === undefined || Array.isArray(item.refs) && item.refs.every((ref) => isObject(ref) && isId(ref.id) && isString(ref.label)), "timeline 条目的 refs 无效");
    }
    uniqueIds(value.items as { id: string }[], "timeline 条目");
  } else if (value.type === "steps") {
    invalid(optionalString(value.title), "title 不是字符串");
    invalid(Array.isArray(value.steps), "steps 不是数组");
    for (const step of value.steps as unknown[]) {
      invalid(isObject(step) && isId(step.id) && isString(step.title) && STEP_STATUSES.has(step.status as string)
        && optionalString(step.detail) && (step.nodeId === undefined || isId(step.nodeId)) && optionalString(step.time), "步骤字段无效");
    }
    uniqueIds(value.steps as { id: string }[], "步骤");
    const progress = value.progress;
    invalid(progress === undefined || isObject(progress) && count(progress.current) && count(progress.total) && (progress.current as number) <= (progress.total as number),
      "progress 必须满足 0 ≤ current ≤ total");
  }
  return value as unknown as PanelContent;
}
