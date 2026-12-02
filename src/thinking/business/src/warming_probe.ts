// warming 探针（M16-a）：tests/warming_test.py 经 `harness prompt --script` 驱动
// （mock Anthropic SSE 全链路）。先加载完整 agent（含 warming 计划评估），再显式触发
// 一次 warming，报告前后观测面。
//
// CLI 单 run 结束即 exit（warming 定时器被取消，不持 drain），所以探针用导出的
// triggerCacheWarming() 立即执行同一重放路径：未开启 / budget-thinking 不可重放 /
// 经济学不达标时返回 null 且不发请求。长活 sidecar 则依赖 agent 内部的 TTL 定时器。
import { emit, exit } from "engine:runtime";

const agent = await import("./agent.js");

const before = agent.cacheWarmingStatus();
const result = await agent.triggerCacheWarming();
const after = agent.cacheWarmingStatus();

emit("warming_probe", { before, result, after });
exit(0);
