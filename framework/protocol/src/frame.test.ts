import { describe, expect, test } from "bun:test";
import {
  HOST_ROUTE,
  MAX_FRAME_BYTES,
  PROCESS_ROUTE,
  PROTOCOL_VERSION,
  frameLine,
  parseFrame,
} from "./index";

describe("parseFrame", () => {
  test("host 行：/host + 空格 + 框架 op", () => {
    const parsed = parseFrame('/host {"op":"channel.open","address":"abc-123"}');
    expect(parsed).toEqual({
      kind: "host",
      address: HOST_ROUTE,
      payload: '{"op":"channel.open","address":"abc-123"}',
    });
  });

  test("control 行：/process + 空格 + hello", () => {
    const parsed = parseFrame('/process {"op":"hello"}');
    expect(parsed).toEqual({
      kind: "control",
      address: PROCESS_ROUTE,
      payload: '{"op":"hello"}',
    });
  });

  test("data 行：地址就是频道地址，不再剥 /sessions/ 前缀", () => {
    const parsed = parseFrame('abc-123 {"id":"1","type":"prompt","message":"你好"}');
    expect(parsed).toEqual({
      kind: "data",
      address: "abc-123",
      payload: '{"id":"1","type":"prompt","message":"你好"}',
    });
  });

  test("镜像地址含斜杠：首空格之前整段是地址", () => {
    const parsed = parseFrame("captain/run-1 " + '{"type":"get_state"}');
    expect(parsed.kind).toBe("data");
    expect(parsed.address).toBe("captain/run-1");
    expect(parsed.payload).toBe('{"type":"get_state"}');
  });

  test("v2 的 /sessions/<id> 整个成了地址（前缀不再特殊）", () => {
    const parsed = parseFrame('/sessions/abc {"type":"get_state"}');
    expect(parsed).toEqual({ kind: "data", address: "/sessions/abc", payload: '{"type":"get_state"}' });
  });

  test("无空格整帧：地址为空（公共频道），整行是负载", () => {
    const payload = '{"id":"9","type":"get_state"}';
    expect(parseFrame(payload)).toEqual({ kind: "data", address: "", payload });
  });

  test("无空格的整行不认路由：裸 /process、裸 /host 也是公共频道负载", () => {
    expect(parseFrame("/process")).toEqual({ kind: "data", address: "", payload: "/process" });
    expect(parseFrame(HOST_ROUTE)).toEqual({ kind: "data", address: "", payload: HOST_ROUTE });
  });

  test("前导空格 = 空地址 + 负载（frameLine 空地址的往返）", () => {
    expect(parseFrame(" 1 + 2")).toEqual({ kind: "data", address: "", payload: "1 + 2" });
  });

  test("按第一个空格切：负载里的空格原样保留", () => {
    const payload = '{"message":"a b  c"} {"x":1}';
    const parsed = parseFrame("s1 " + payload);
    expect(parsed.address).toBe("s1");
    expect(parsed.payload).toBe(payload);
  });

  test("地址后没有负载：payload 为空串", () => {
    expect(parseFrame("s1 ")).toEqual({ kind: "data", address: "s1", payload: "" });
    expect(parseFrame("/host ")).toEqual({ kind: "host", address: "/host", payload: "" });
    expect(parseFrame("/process ")).toEqual({ kind: "control", address: "/process", payload: "" });
  });

  test("自定义 controlRoute：只认传入的路由，缺省 /process 退为数据面", () => {
    expect(parseFrame('/ctl {"op":"hello"}', "/ctl")).toEqual({
      kind: "control",
      address: "/ctl",
      payload: '{"op":"hello"}',
    });
    expect(parseFrame('/process {"op":"hello"}', "/ctl").kind).toBe("data");
  });
});

describe("frameLine", () => {
  test("拼数据行：地址 + 空格 + 负载", () => {
    expect(frameLine("s1", '{"type":"turn_start"}')).toBe('s1 {"type":"turn_start"}');
  });

  test("拼控制应答行", () => {
    expect(frameLine(PROCESS_ROUTE, '{"op":"hello","ok":true}')).toBe(
      '/process {"op":"hello","ok":true}',
    );
  });

  test("空地址产出前导空格（公共频道帧）", () => {
    expect(frameLine("", "42")).toBe(" 42");
  });

  test("parseFrame(frameLine(address, payload)) 往返一致", () => {
    const payload = '{"id":"4","type":"prompt","message":"hi"}';
    const parsed = parseFrame(frameLine("x", payload));
    expect(parsed.address).toBe("x");
    expect(parsed.payload).toBe(payload);
  });
});

describe("常量", () => {
  test("单行上限 32 MiB", () => {
    expect(MAX_FRAME_BYTES).toBe(32 * 1024 * 1024);
  });
  test("协议版本为 3（2→3：频道化——地址即频道地址、控制面只剩 hello、频道 op 走 /host）", () => {
    expect(PROTOCOL_VERSION).toBe(3);
  });
});
