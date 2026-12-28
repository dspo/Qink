/**
 * 录制 QML 侧 mock 素材：跑 `bun run record-mock`，把每个场景经进程内协议
 * 服务（faux provider、无网络、临时状态根）的真实帧序列写进 mock/：
 *
 *   mock/<scenario>.json           { scenario, attach: {conversation, view}, events: [...] }
 *   mock/<scenario>.requests.json  { scenario, requests: [...] }（产生录制的请求序列）
 *
 * 场景（docs/piano-protocol.md 的视图流与事件形状由此逐字锚定）：
 *   chat    一条用户消息 + 流式回答（thinking + markdown + 围栏代码块）；
 *   tools   工具调用轮（bash 槽 running + 流式输出 → tool-result → 终答）；
 *   queue   慢工具在途时两条 steer + 两条 follow-up 入队，move + setMode 后
 *           边界一次放置（进程默认 steeringMode/followUpMode = "all"）；
 *   failure run 以 model_error 收场（pi.live.runFailure），settled unanswered；
 *   images  带内联 PNG 的提交（fitImages 归一化后并入用户消息内容块）。
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { recordMock, SCENARIOS } from "../src/server/record";

const mockDir = join(new URL("../mock", import.meta.url).pathname);

for (const scenario of Object.keys(SCENARIOS)) {
  const { recording, requests } = await recordMock(scenario);
  await mkdir(mockDir, { recursive: true });
  const recordingPath = join(mockDir, `${scenario}.json`);
  const requestsPath = join(mockDir, `${scenario}.requests.json`);
  await writeFile(recordingPath, `${JSON.stringify(recording, null, 2)}\n`, "utf8");
  await writeFile(requestsPath, `${JSON.stringify(requests, null, 2)}\n`, "utf8");
  console.log(
    `[record-mock] ${scenario}: events=${recording.events.length} attach.view.entries=${(recording.attach.view as { entries?: unknown[] }).entries?.length ?? 0} → ${recordingPath}`,
  );
}
