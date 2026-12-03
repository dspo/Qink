/**
 * 选区门禁（纯函数）：起止须在同一条消息行内、文本非空、单条 ≤8000 字符。
 * 超限给 "single"（工具条显示警告而非按钮）；不同行 / 空文本给 "ineligible"
 * （不显示工具条）。行归属与内容种类的判定在组件侧（DOM 端点 + 转录行种类），
 * 这里只收判定结果。
 */
import { USER_SELECT_MAX_TEXT_LENGTH } from "@steer/pi-contracts";

export type SelectionGateResult = "ok" | "single" | "ineligible";

export interface SelectionGateInput {
  /** 起止端点是否落在同一条转录行（[data-list-key] 同值） */
  sameRow: boolean;
  /** 是否是可批注的行种类（当前只放行助手回复） */
  supportedRow: boolean;
  /** 选区原文（Range.toString().trim()） */
  text: string;
}

export function gateSelection(input: SelectionGateInput): SelectionGateResult {
  if (!input.sameRow || !input.supportedRow) return "ineligible";
  const text = input.text.trim();
  if (!text) return "ineligible";
  if (text.length > USER_SELECT_MAX_TEXT_LENGTH) return "single";
  return "ok";
}
