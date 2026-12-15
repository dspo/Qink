/**
 * `@steer/protocol` 根入口：纯类型纯函数，零运行时依赖（§7.1）。
 * 分帧（自 contracts/frame.ts 迁入）+ 框架控制面最小类型（hello 留应用
 * 控制路由，metrics 走 /host）。TypeBox schema 与校验器隔离在 "./manifest"
 * 子路径（仅构建脚本消费）——这里的 type-only 再导出在转译时擦除，
 * 页面与 sidecar 的运行时包不背 TypeBox。
 */

export * from "./frame";
export * from "./host";
export * from "./events";
export type {
  SurfaceDecl,
  RuntimeDecl,
  SidecarBundleDecl,
  MetricDecl,
  SettingsSchema,
  SubAppManifest,
} from "./manifest";