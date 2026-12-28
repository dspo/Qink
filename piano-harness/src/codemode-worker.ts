/**
 * codemode 沙箱的 worker 入口（编译产物用）：pi-codemode 的 worker 文件在
 * 单文件产物里解析不到（默认按创建者模块的 URL 找），所以自带一个入口把
 * `@earendil-works/pi-codemode/worker` 打进去。构建时作为第二 entrypoint
 * 嵌入产物，运行时把它的相对 specifier 经 CodemodeSandboxOptions.workerUrl
 * 传给沙箱（包文档对 Bun 编译产物的指引，见 types.d.ts workerUrl 注记）。
 */
import "@earendil-works/pi-codemode/worker";
