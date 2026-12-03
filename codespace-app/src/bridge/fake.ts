/**
 * 测试用的假桥：接口与真桥相同（CodespaceBridge），不经过 Qt。
 * 单测用它检查页面发出的请求/监听登记，并手工推应答与变更信号。
 * 镜像 pi-app/src/bridge/fake.ts 的纪律。
 */
import type { CodespaceBridge, FsMethod } from "./types";

export interface RecordedRequest {
  id: number;
  method: FsMethod;
  params: Record<string, unknown>;
}

export class FakeCodespaceBridge implements CodespaceBridge {
  /** 页面发出的每一次 request，按序保留（paramsJson 已解析） */
  readonly requests: RecordedRequest[] = [];
  /** 页面上报的标题，按序保留 */
  readonly titles: string[] = [];
  /** 会内 UI 态寄存（内存；空串 = 无寄存） */
  uiState = "";
  /** 页面寄存的 UI 态 JSON，按序保留（写入留痕） */
  readonly uiStates: string[] = [];
  /** 当前登记监听的路径集合（watch/unwatch 维护） */
  readonly watched = new Set<string>();
  readonly responseHandlers: ((id: number, resultJson: string) => void)[] = [];
  readonly fsChangedHandlers: ((paths: string[]) => void)[] = [];
  readonly darkChangedHandlers: ((dark: boolean) => void)[] = [];
  readonly rootChangedHandlers: ((root: string) => void)[] = [];

  constructor(
    public root = "/tmp/project",
    public dark = false,
  ) {}

  reportTitle(title: string): void {
    this.titles.push(title);
  }

  reportUiState(json: string): void {
    this.uiState = json;
    this.uiStates.push(json);
  }

  request(id: number, method: FsMethod, paramsJson: string): void {
    this.requests.push({ id, method, params: JSON.parse(paramsJson) as Record<string, unknown> });
  }

  watch(paths: string[]): void {
    for (const path of paths) this.watched.add(path);
  }

  unwatch(paths: string[]): void {
    for (const path of paths) this.watched.delete(path);
  }

  onResponse(handler: (id: number, resultJson: string) => void): () => void {
    this.responseHandlers.push(handler);
    return () => {
      const index = this.responseHandlers.indexOf(handler);
      if (index !== -1) this.responseHandlers.splice(index, 1);
    };
  }

  onFsChanged(handler: (paths: string[]) => void): () => void {
    this.fsChangedHandlers.push(handler);
    return () => {
      const index = this.fsChangedHandlers.indexOf(handler);
      if (index !== -1) this.fsChangedHandlers.splice(index, 1);
    };
  }

  onDarkChanged(handler: (dark: boolean) => void): () => void {
    this.darkChangedHandlers.push(handler);
    return () => {
      const index = this.darkChangedHandlers.indexOf(handler);
      if (index !== -1) this.darkChangedHandlers.splice(index, 1);
    };
  }

  onRootChanged(handler: (root: string) => void): () => void {
    this.rootChangedHandlers.push(handler);
    return () => {
      const index = this.rootChangedHandlers.indexOf(handler);
      if (index !== -1) this.rootChangedHandlers.splice(index, 1);
    };
  }

  /** 测试推一次应答（result 序列化成 resultJson，与真桥同形） */
  emitResponse(id: number, result: unknown): void {
    const json = JSON.stringify(result);
    for (const handler of [...this.responseHandlers]) handler(id, json);
  }

  /** 测试推一次原始应答字符串（非法 JSON 用例） */
  emitRawResponse(id: number, resultJson: string): void {
    for (const handler of [...this.responseHandlers]) handler(id, resultJson);
  }

  emitFsChanged(paths: string[]): void {
    for (const handler of [...this.fsChangedHandlers]) handler(paths);
  }

  emitDarkChanged(dark: boolean): void {
    this.dark = dark;
    for (const handler of [...this.darkChangedHandlers]) handler(dark);
  }

  emitRootChanged(root: string): void {
    this.root = root;
    for (const handler of [...this.rootChangedHandlers]) handler(root);
  }
}
