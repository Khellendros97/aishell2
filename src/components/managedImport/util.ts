/**
 * 第三方网站托管导入：公共错误解析工具。
 * 对照说明：新增功能（无对应 .proto 原型文件）。
 * 与后端接口点：解析 Tauri invoke 抛出的中文 Err String / Error 对象，统一转为可读文案。
 */
export function extractErrorMessage(err: unknown, fallback = '操作失败，请稍后重试'): string {
  if (typeof err === 'string' && err.trim()) return err;
  if (err && typeof err === 'object') {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === 'string' && msg.trim()) return msg;
  }
  if (err !== null && err !== undefined) {
    const s = String(err).trim();
    if (s && s !== '[object Object]') return s;
  }
  return fallback;
}
