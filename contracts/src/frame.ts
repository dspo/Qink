/**
 * 分帧已迁入 @steer/protocol 根入口（framework/protocol/src/frame.ts，
 * docs/subapp-framework.md §7.1）。本文件是兼容 re-export 垫片：现有全部导出名
 * 保持可用，pi-harness / pi-app / codespace-app 的现有导入零改动。垫片不再含
 * 任何 Pi 概念——公共频道的默认会话 id（DEFAULT_SESSION_ID）归 control.ts，
 * 频道 op（open / close / state）的类型归 @steer/protocol 的 host.ts。
 */

export * from "@steer/protocol";
