// 真模型冒烟 runner（P3 泳道 K）：读 Pi 配置真源（~/.pi/agent，只读）→ pi-config
// 构建模型来源 → agent.js CLI 单 run 真对话一轮。key 只经 config 通道进 agent，
// runner 输出仅 selected/providers/error 元数据（key 不落日志）。
// 运行：harness run tests/real_smoke_runner.js --config input=... --config sessionPath=...
// （env：PI_SMOKE_BASE 可覆盖配置目录；无可用 key/网络时本脚本即失败——如实冒烟级）。
import { exit, print } from "engine:runtime";
import * as fs from "engine:fs";
import { buildModelSource } from "../business/pi-config.js";

const base = (globalThis.__config && globalThis.__config.piSmokeBase) || "/Users/chenzhongrun/.pi/agent";
const modelsText = fs.read_file(base + "/models.json");
const authText = fs.read_file(base + "/auth.json");
let settingsText = "";
try {
  settingsText = fs.read_file(base + "/settings.json");
} catch {
  settingsText = ""; // settings 缺失可容忍（缺省策略退首有凭据 provider）
}
const source = buildModelSource(modelsText, authText, settingsText);
print(
  JSON.stringify({
    kind: "smoke",
    ok: source.ok,
    selected: source.selected,
    providers: source.models.length,
    error: source.error ?? "",
  }),
);
if (!source.ok) exit(1);
Object.assign(globalThis.__config, source.config);
// agent.js CLI 单 run：cfg.input 一轮真对话，exit 码反映成败（请求失败 → fatal/1）。
await import("../business/agent.js");
