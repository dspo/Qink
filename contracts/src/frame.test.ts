// 分帧测试已随 frame.ts 迁往 @steer/protocol（framework/protocol/src/frame.test.ts）。
// 这里留垫片冒烟：re-export 后现有导出名经 contracts 仍可用；helloResponse
// 断言原住本文件，控制面留 contracts（§7.1），coverage 不随迁。
import { expect, test } from "bun:test";
import {
  DEFAULT_SESSION_ID,
  MAX_FRAME_BYTES,
  PROCESS_ROUTE,
  PROTOCOL_VERSION,
  frameLine,
  helloResponse,
  parseFrame,
  sessionRoute,
} from "./index";

test("垫片：分帧导出名经 contracts 保持可用", () => {
  expect(PROCESS_ROUTE).toBe("/process");
  expect(MAX_FRAME_BYTES).toBe(32 * 1024 * 1024);
  expect(PROTOCOL_VERSION).toBe(2);
  expect(sessionRoute("s1")).toBe("/sessions/s1");
  expect(frameLine(PROCESS_ROUTE, '{"op":"hello"}')).toBe('/process {"op":"hello"}');
  expect(parseFrame('/sessions/abc {"id":"1"}').sessionId).toBe("abc");
  expect(parseFrame("no-route").sessionId).toBe(DEFAULT_SESSION_ID);
});

test("helloResponse 携带协议版本 2（1→2：新增附着进度通知 op:progress）", () => {
  expect(helloResponse("1.5.0").protocolVersion).toBe(2);
});