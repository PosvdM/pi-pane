import type { Entry } from "./store.js";

export function normalizeSessionName(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

/** 文本块按存储目录的提取规则连接；没有文本的用户消息不占据回退位置。 */
export function firstUserText(entries: readonly Entry[]): string {
  for (const entry of entries) {
    if (entry.type !== "message" || entry.message?.role !== "user") continue;
    const content = entry.message.content;
    const text = typeof content === "string" ? content : Array.isArray(content)
      ? content.filter((block: any) => block?.type === "text" && typeof block.text === "string").map((block: any) => block.text).join(" ") : "";
    if (text) return text;
  }
  return "";
}

/** 从首条文本生成的标题最多保留的 Unicode 字符数，超过时截断并加“…”。 */
export const TITLE_MAX_CHARS = 40;
/** 图片的显示标签 [Image #n]（image-placeholders.md），不进入标题。 */
const IMAGE_LABEL = /\[Image #\d+\]/g;

/**
 * 首条用户文本生成的短标题：去掉图片标签，取第一个非空行，连续空白压成一个空格，
 * 超过 TITLE_MAX_CHARS 个 Unicode 字符时截断并加“…”（按码点计，不拆开代理对）。没有剩余文字时返回空字符串。
 * 前端 packages/web/src/lib/title.ts 的 titleFromText 与此相同，修改时同步。
 */
export function titleFromText(value: unknown): string {
  if (typeof value !== "string") return "";
  const line = value.replace(IMAGE_LABEL, " ").split(/\r\n|\r|\n/).map((part) => part.replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
  const characters = [...line];
  return characters.length > TITLE_MAX_CHARS ? characters.slice(0, TITLE_MAX_CHARS).join("") + "…" : line;
}

export function fallbackSessionTitle(firstText: unknown, fallback: string): string {
  return titleFromText(firstText) || fallback;
}

export function sessionTitle(name: unknown, firstText: unknown, id: string): string {
  return normalizeSessionName(name) ?? fallbackSessionTitle(firstText, id);
}
