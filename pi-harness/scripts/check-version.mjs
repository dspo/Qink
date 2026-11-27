// 编译后的二进制读不到 package.json，版本以 src/version.ts 的源码常量为准；
// 这个脚本保证常量与 package.json 里锁定的 SDK pin 一致（照  同名脚本做法）。
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const pin = pkg.dependencies["@earendil-works/pi-coding-agent"];
const source = readFileSync(new URL("../src/version.ts", import.meta.url), "utf8");
if (!source.includes(`export const PI_SDK_VERSION = "${pin}"`)) {
  console.error(`src/version.ts 的 PI_SDK_VERSION 必须等于锁定的 SDK 版本 ${pin}`);
  process.exit(1);
}
