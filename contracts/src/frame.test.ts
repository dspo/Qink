import { describe, expect, test } from "bun:test";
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

describe("parseFrame", () => {
  test("会话行：路由 + 空格 + 信纸", () => {
    const parsed = parseFrame('/sessions/abc-123 {"id":"1","type":"prompt","message":"你好"}');
    expect(parsed.kind).toBe("session");
    expect(parsed.sessionId).toBe("abc-123");
    expect(parsed.letter).toBe('{"id":"1","type":"prompt","message":"你好"}');
  });

  test("控制行：/process + 空格 + 控制 JSON", () => {
    const parsed = parseFrame('/process {"op":"hello"}');
    expect(parsed.kind).toBe("process");
    expect(parsed.processRoute).toBe(PROCESS_ROUTE);
    expect(parsed.letter).toBe('{"op":"hello"}');
  });

  test("无路由前缀：整行是信纸，落默认会话", () => {
    const letter = '{"id":"9","type":"get_state"}';
    const parsed = parseFrame(letter);
    expect(parsed.kind).toBe("session");
    expect(parsed.sessionId).toBe(DEFAULT_SESSION_ID);
    expect(parsed.letter).toBe(letter);
  });

  test("未知斜杠开头的行不当作路由", () => {
    const parsed = parseFrame("/other stuff");
    expect(parsed.kind).toBe("session");
    expect(parsed.sessionId).toBe(DEFAULT_SESSION_ID);
    expect(parsed.letter).toBe("/other stuff");
  });

  test("/sessions/ 后没有 id 不当作会话路由", () => {
    const parsed = parseFrame("/sessions ");
    expect(parsed.sessionId).toBe(DEFAULT_SESSION_ID);
  });

  test("路由后面没有空格时信纸为空", () => {
    const parsed = parseFrame("/process");
    expect(parsed.kind).toBe("process");
    expect(parsed.letter).toBe("");
  });
});

describe("frameLine", () => {
  test("拼出站会话行", () => {
    expect(frameLine(sessionRoute("s1"), '{"type":"turn_start"}')).toBe(
      '/sessions/s1 {"type":"turn_start"}',
    );
  });

  test("拼控制应答行", () => {
    expect(frameLine(PROCESS_ROUTE, '{"op":"hello","ok":true}')).toBe(
      '/process {"op":"hello","ok":true}',
    );
  });

  test("parseFrame(frameLine(route, letter)) 往返一致", () => {
    const letter = '{"id":"4","type":"prompt","message":"hi"}';
    const parsed = parseFrame(frameLine(sessionRoute("x"), letter));
    expect(parsed.sessionId).toBe("x");
    expect(parsed.letter).toBe(letter);
  });
});

describe("常量", () => {
  test("单行上限 32 MiB", () => {
    expect(MAX_FRAME_BYTES).toBe(32 * 1024 * 1024);
  });
  test("协议版本为 2（1→2：新增附着进度通知 op:progress）", () => {
    expect(PROTOCOL_VERSION).toBe(2);
    expect(helloResponse("1.5.0").protocolVersion).toBe(2);
  });
});
