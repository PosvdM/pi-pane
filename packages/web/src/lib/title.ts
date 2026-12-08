// 没有会话名称时由首条用户文本生成的短标题。规则与服务端 packages/server/src/session-title.ts 的 titleFromText 相同，修改时同步。

/** 标题最多保留的 Unicode 字符数，超过时截断并加“…”。 */
export const TITLE_MAX_CHARS = 40;
/** 图片的显示标签 [Image #n]（image-placeholders.md），不进入标题。 */
const IMAGE_LABEL = /\[Image #\d+\]/g;

/**
 * 去掉图片标签，取第一个非空行，连续空白压成一个空格，超过 TITLE_MAX_CHARS 个 Unicode 字符时截断并加“…”
 * （按码点计，不拆开代理对）。没有剩余文字时返回空字符串，由调用方显示占位文字。
 */
export function titleFromText(value: unknown): string {
  if (typeof value !== "string") return "";
  const line = value.replace(IMAGE_LABEL, " ").split(/\r\n|\r|\n/).map((part) => part.replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
  const characters = [...line];
  return characters.length > TITLE_MAX_CHARS ? characters.slice(0, TITLE_MAX_CHARS).join("") + "…" : line;
}

/** 会话视图标题栏使用的首条用户文本：文本块以空格连接，与服务端的提取规则一致；没有文本的用户消息跳过。 */
export function firstUserText(entries: readonly { type: string; message?: any }[]): string {
  for (const entry of entries) {
    const content = entry.type === "message" && entry.message?.role === "user" ? entry.message.content : undefined;
    const text = typeof content === "string" ? content : Array.isArray(content)
      ? content.filter((block: any) => block?.type === "text" && typeof block.text === "string").map((block: any) => block.text).join(" ") : "";
    if (text) return text;
  }
  return "";
}
