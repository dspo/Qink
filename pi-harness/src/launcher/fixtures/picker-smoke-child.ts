/**
 * picker TUI 壳 smoke 的真 TTY 子进程（由 picker.smoke.test.ts 经 @steer/pty
 * 拉起，见该文件的协议说明）。真终端里构造 picker 会话，给一张「首行置灰」
 * 的混合清单，选完把结果 JSON 落到 PICKER_SMOKE_OUT。
 *
 * 自带 20s 自毁定时：宿主注入失败时不挂死（exit 3，测试据此报超时原因）。
 */

import { writeFileSync } from "node:fs";
import { openPickerSession } from "../picker";

const outPath = process.env.PICKER_SMOKE_OUT;
if (outPath === undefined) {
  console.error("PICKER_SMOKE_OUT 未设置");
  process.exit(2);
}

const suicide = setTimeout(() => {
  writeFileSync(outPath, JSON.stringify({ kind: "timeout" }));
  process.exit(3);
}, 20_000);

const session = openPickerSession();
const result = await session.step("Agents", [
  { value: "codex", label: "codex", disabled: true },
  { value: "claude", label: "claude" },
  { value: "copilot", label: "copilot" },
]);
session.close();
clearTimeout(suicide);
writeFileSync(
  outPath,
  JSON.stringify(result.kind === "picked" ? { kind: "picked", value: result.item.value } : result),
);
process.exit(0);
