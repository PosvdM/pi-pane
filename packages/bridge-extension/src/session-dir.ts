/**
 * 把 pi 会话管理器新建会话（/new、fork、clone）所用的目录固定为 pane 按当前 cwd 算出的目录。
 *
 * pane 拉起 pi 时用 `--session-dir` 传入这个目录，但进程内切换会话（扩展调用 `ctx.switchSession()`）后，
 * pi 各版本另行确定新会话的目录：1.5–1.7 用目标会话文件所在的目录（`SessionManager.open()` 未传目录时取文件的上级目录），
 * 1.8 起沿用切换前会话的自定义目录（`getCustomSessionDir()`），切到另一项目后新会话会写进源项目的目录。
 * pi 的运行时读取新建目录只经过会话管理器的公开方法：1.5–1.7 是 `getSessionDir()`，1.8 起是 `getCustomSessionDir()`；
 * 管理器自身拼新文件路径也用 `getSessionDir()`。这里在当前会话的管理器实例上覆盖这两个方法，不改 pi 的私有字段。
 * 新的管理器由 pi 用这里返回的目录创建，切换到新会话后 pane 在它的 session_start 中再次覆盖。
 *
 * 返回是否已覆盖；管理器不持久化或缺少这些方法时不处理。
 */
export function useSessionDir(manager: any, dir: unknown): boolean {
  if (typeof dir !== "string" || !dir || !manager || typeof manager.getSessionDir !== "function") return false;
  if (typeof manager.isPersisted === "function" && !manager.isPersisted()) return false;
  manager.getSessionDir = () => dir;
  // 1.8 起的管理器把与 cwd 默认目录相同的自定义目录记为未指定；pi 用返回值新建管理器时同样换算，这里直接返回目录即可。
  if (typeof manager.getCustomSessionDir === "function") manager.getCustomSessionDir = () => dir;
  return true;
}
