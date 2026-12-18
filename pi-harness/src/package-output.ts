/**
 * 资源装载期包安装/刷新的输出策略。
 *
 * sidecar 的 stdout 是 JSON 行协议（docs/pi-harness-protocol.md §2）；SDK 的
 * PackageManager 缺省把 git/npm 输出 inherit 到终端，会直接污染这条管道。
 * 1.6.0 起 `packageCommandOutput: "capture"` 让 SDK 管道捕获输出（git/ssh 也
 * 不再交互等待口令），失败细节留在捕获结果里；进度经 `onPackageProgress`
 * 回到应用日志（stderr），与其余装载日志同路。
 */
import type { ProgressEvent } from "@earendil-works/pi-coding-agent";

export interface PackageOutputOptions {
  packageCommandOutput: "capture";
  onPackageProgress: (event: ProgressEvent) => void;
}

export function packageOutputOptions(log: (line: string) => void): PackageOutputOptions {
  return {
    packageCommandOutput: "capture",
    onPackageProgress: (event) => {
      if (event.message) log(event.message);
    },
  };
}
