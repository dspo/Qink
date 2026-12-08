/**
 * 分帧已迁入 @steer/protocol 根入口（framework/protocol/src/frame.ts，
 * docs/subapp-framework.md §7.1）。本文件是兼容 re-export 垫片：
 * 现有全部导出名保持可用，pi-harness / pi-app / codespace-app 的现有导入
 * 零改动。应用控制面（control.ts）不迁——那是 pi 的应用语义，留 contracts。
 */

export * from "@steer/protocol";