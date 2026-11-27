/**
 * 编译后的单文件二进制读不到自己的 package.json，SDK 的 VERSION 在
 * `bun build --compile` 产物里会退化为 "0.0.0"，所以这里的版本是源码常量。
 * `scripts/check-version.mjs` 保证它与 package.json 里锁定的
 * `@earendil-works/pi-coding-agent` 版本一致（照  的同名脚本做法）。
 * 升级 SDK 时：改 package.json 的 pin 与这里的常量，脚本会拦住不一致。
 */
export const PI_SDK_VERSION = "1.5.0";
