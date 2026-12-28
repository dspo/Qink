/** 服务端共用小工具。 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 抛出值的 message（pi-durable 同名工具的本地实现——根出口未导出）。 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return "（无法字符串化的抛出值）";
  }
}

/** 错误的线上名字（契约 §3：durable/pi-ai 错误类名，未知时 Error）。 */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "Error";
}
