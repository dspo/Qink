/**
 * 算式解释器 sidecar——qink-plugin-shell 的演示后端（issues-1210 issue_2 §3）。
 *
 * 要证明的通路：「原生前端（Steer/CalcSheet.qml）× sidecar 后端」经插件的
 * 多实例 spawn + 公共频道，一行算式换一行结果。帧在全程里的形状：
 *
 * - 前端 SidecarPlugin.spawn("calc") 拉起本进程，宿主监管 hello 握手
 *   （SDK 编排应答，protocolVersion 1 与 manifest runtime 块一致）；
 * - 前端 processHandle.send("1 + 2") → 宿主拼公共频道帧体 " 1 + 2"
 *   （帧体 = address + 空格 + 负载；address 为空 = 公共频道——issue_2 线协议
 *   定稿，宿主 SidecarRuntime 按第一个空格切分）；
 * - SDK handleLine → parseFrame：帧体首字符即空格 → head 为空，不命中
 *   /process 与 /sessions/ → 落 default 会话，letter 就是算式本体；
 * - host.write("", result) 产出 " <结果>" 帧 → 宿主按第一个空格切出
 *   address "" → 投回进程级句柄的 messageReceived（公共频道）。
 *
 * 无会话、无频道、无状态：每行独立求值；进程随 sheet 生命周期（manifest
 * restore never / termination immediate）。本演示不建频道，宿主不会发
 * /host 帧——SDK 的 parseFrame 目前把 /host 行也当 default 会话信纸，
 * 将来用到频道时随 Pi 迁移在 SDK 侧加 /host 回调（issue_2 简报 §7）。
 * stdout 只写协议，日志全走 stderr（SDK 约定）。
 */

import { createSidecarHost, type SidecarHost, type SidecarHostOptions } from "@steer/sidecar-sdk";
import { evaluate } from "./calc";

/** 本 sidecar 的线协议版本：与 subapps/calc.ts runtime.protocolVersion 同值 */
const PROTOCOL_VERSION = 1;

/**
 * 装配 host：握手之外的唯一业务是「公共频道一行算式 → 一行结果」。
 * 出参可注入（stdin / stdout / exit / log）供 main.test.ts 用假流驱动；
 * 生产入口不传，走 Bun.stdin / process.stdout / process.exit。
 */
export function createCalcHost(overrides: Partial<SidecarHostOptions> = {}): SidecarHost {
  const host = createSidecarHost({ appId: "calc", protocolVersion: PROTOCOL_VERSION, ...overrides });
  host.onSessionLine((_sessionId, line) => {
    // write 的 Promise 在本行写完时 resolve；写失败由 SDK 的 LineWriter 记日志
    // 不抛，故不必 await——回调保持同步，下一帧照常接
    void host.write("", evaluate(line.trim()));
  });
  return host;
}

// import.meta.main：bun build --compile 的入口为真；被测试 import 时为假
if (import.meta.main) {
  createCalcHost().start();
}
