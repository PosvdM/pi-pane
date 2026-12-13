export class PaneError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400, readonly detail?: unknown) { super(message); }
}
/**
 * 控制请求冷启动 pi 后会话换了 id 时的错误：original 为原错误，不改动（同一个错误如停止抢占的 controlPreempted 可能同时交给多个请求）；
 * 响应的状态码、错误码和消息都按原错误，只多带 sessionId（web-api.ts 的 PaneErrorBody）。
 */
export class Relocated extends Error {
  constructor(readonly original: unknown, readonly sessionId: string) { super(original instanceof Error ? original.message : String(original)); }
}
export function assert(condition: unknown, code: string, message: string, status = 400): asserts condition {
  if (!condition) throw new PaneError(code, message, status);
}
export function duration(value: number | undefined, fallback: number): number {
  const result = value ?? fallback;
  assert(Number.isSafeInteger(result) && result > 0 && result <= 2 ** 31 - 1, "invalidConfig", "超时必须为正整数毫秒");
  return result;
}
