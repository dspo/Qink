import { describe, expect, test } from "bun:test";
import { FRAMEWORK_EVENTS, eventOp, type FrameworkEventName, type HostNotice } from "./index";

describe("FRAMEWORK_EVENTS", () => {
  test("四个框架封闭词（attention 系列 = 可对账边沿，work 系列 = 一次性事实）", () => {
    expect(FRAMEWORK_EVENTS).toEqual([
      "steer.attention",
      "steer.attentionCleared",
      "steer.workCompleted",
      "steer.workFailed",
    ]);
    const name: FrameworkEventName = "steer.attention";
    expect(name).toBe("steer.attention");
  });
});

describe("eventOp（/host event 通知形状）", () => {
  test("省略 opts：只带 op 与 name，键序 op, name", () => {
    const op = eventOp("steer.attention");
    expect(op).toEqual({ op: "event", name: "steer.attention" });
    expect(Object.keys(op)).toEqual(["op", "name"]);
    expect(JSON.stringify(op)).toBe('{"op":"event","name":"steer.attention"}');
  });

  test("address / summary / data 在场才带，键序即线协议键序（op, address, name, summary, data）", () => {
    const op = eventOp("steer.workFailed", { address: "s1", summary: "provider exploded", data: { turn: 3 } });
    expect(op).toEqual({
      op: "event",
      address: "s1",
      name: "steer.workFailed",
      summary: "provider exploded",
      data: { turn: 3 },
    });
    expect(Object.keys(op)).toEqual(["op", "address", "name", "summary", "data"]);
    expect(JSON.stringify(op)).toBe(
      '{"op":"event","address":"s1","name":"steer.workFailed","summary":"provider exploded","data":{"turn":3}}',
    );
  });

  test("只带部分键：address 空串视同缺省；data 空对象视同不在场", () => {
    expect(JSON.stringify(eventOp("steer.attentionCleared", { address: "" }))).toBe(
      '{"op":"event","name":"steer.attentionCleared"}',
    );
    expect(JSON.stringify(eventOp("steer.workCompleted", { data: {} }))).toBe(
      '{"op":"event","name":"steer.workCompleted"}',
    );
    expect(JSON.stringify(eventOp("steer.attention", { address: "s1", data: {} }))).toBe(
      '{"op":"event","address":"s1","name":"steer.attention"}',
    );
  });

  test("summary 空串算在场（defined 即带，由调用方决定内容）；自定义事件名原样透传", () => {
    expect(JSON.stringify(eventOp("my.custom.event", { summary: "" }))).toBe(
      '{"op":"event","name":"my.custom.event","summary":""}',
    );
  });

  test("EventOp 是 HostNotice 联合的成员（type-only）", () => {
    const notice: HostNotice = eventOp("steer.attention");
    expect(notice).toEqual({ op: "event", name: "steer.attention" });
  });
});