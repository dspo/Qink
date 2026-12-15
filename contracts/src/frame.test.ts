// 分帧测试已随 frame.ts 迁往 @steer/protocol（framework/protocol/src/frame.test.ts）。
// 这里留垫片冒烟：re-export 后框架导出名经 contracts 仍可用；helloResponse 与
// sessionRoute 已随控制面 open/close/status 退役（v3：/process 只剩 hello，由
// sidecar-sdk 编排；地址即频道地址），coverage 不随迁。
import { expect, test } from "bun:test";
import * as protocol from "@steer/protocol";
import { HOST_ROUTE, MAX_FRAME_BYTES, PROCESS_ROUTE, PROTOCOL_VERSION, frameLine, parseFrame } from "./index";

test("垫片：分帧导出名经 contracts 保持可用（v3）", () => {
  expect(PROCESS_ROUTE).toBe("/process");
  expect(HOST_ROUTE).toBe("/host");
  expect(MAX_FRAME_BYTES).toBe(32 * 1024 * 1024);
  expect(PROTOCOL_VERSION).toBe(3);
  expect(frameLine("", '{"op":"hello"}')).toBe(' {"op":"hello"}');
  expect(parseFrame("/host x")).toEqual({ kind: "host", address: "/host", payload: "x" });
  expect(parseFrame("/sessions/s1 x")).toEqual({ kind: "data", address: "/sessions/s1", payload: "x" });
  expect(parseFrame("no-space")).toEqual({ kind: "data", address: "", payload: "no-space" });
});

test("垫片不再含 Pi 概念：默认会话 id 归 control.ts，@steer/protocol 不导出它", () => {
  expect("DEFAULT_SESSION_ID" in protocol).toBe(false);
  expect("SESSION_ROUTE_PREFIX" in protocol).toBe(false);
});
