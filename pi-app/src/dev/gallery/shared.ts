/**
 * 样板页（gallery.html）与会话文档（dev/live.html）共用的两样东西：剧本清单与两份
 * 文档之间的 postMessage 协议。样板页用 iframe 承载会话文档（设计规格 §13），
 * 控制条在 iframe 外面——sheet 的每一像素高度都留给页面本体，剧本按钮不再挤占
 * 页面宽度；单独打开会话文档时，它自带一条同款的工具栏。
 *
 * 协议只有开发可见，不进生产构建。
 */
import type { Locale } from "@/ui/i18n";

export interface Scenario {
  label: string;
  /** 发进会话的那条消息；带前缀的由脚本化后端的 scriptFor 选剧本 */
  message: string;
}

export interface ScenarioGroup {
  id: string;
  label: string;
  items: readonly Scenario[];
}

/** 与 script/scripted-pi-harness.mjs 的 scriptFor 一一对应（前缀选剧本，回复文本完全确定） */
export const SCENARIO_GROUPS: readonly ScenarioGroup[] = [
  {
    id: "reply",
    label: "回复",
    items: [
      { label: "纯文本", message: "帮我把 clamp 的边界条件补上测试" },
      { label: "思考", message: "thinking: 想一想" },
      { label: "长文", message: "long: 长一点" },
      { label: "skill", message: "/skill:scripted-skill review 并列出风险点" },
      { label: "报错", message: "fail: 出个错" },
      { label: "自定义条目", message: "custom: 填个表单" },
    ],
  },
  {
    id: "tool",
    label: "工具",
    items: [
      { label: "工具", message: "tools: 跑一下构建" },
      { label: "diff", message: "edit: 改一下入口" },
      { label: "读文件", message: "read: 看看手册" },
      { label: "写文件", message: "write: 生成配置" },
      { label: "流式输出", message: "bash-stream: make build" },
      { label: "截断输出", message: "bash-truncated: cat build.log" },
      { label: "长命令", message: "bash-chain: 构建" },
      { label: "多行脚本", message: "bash-heredoc: 统计" },
      { label: "失败", message: "bash-fail: 构建" },
      { label: "后台任务", message: "bg: 起个开发服务器" },
    ],
  },
  {
    id: "ask",
    label: "提问与确认",
    items: [
      { label: "提问", message: "ask: 选一个方案" },
      { label: "确认框", message: "confirm: 要删吗" },
      { label: "输入框", message: "input: 叫什么" },
      { label: "选择框", message: "select: 选个环境" },
      { label: "编辑框", message: "editor: 改一下" },
    ],
  },
  {
    id: "team",
    label: "计划与子代理",
    items: [
      { label: "计划", message: "todos: 写个计划" },
      { label: "子代理", message: "subagents: 派发" },
      { label: "派发", message: "dispatch: 派发子代理" },
    ],
  },
  {
    id: "visual",
    label: "图与交付物",
    items: [
      { label: "图", message: "mermaid: 画个流程图" },
      { label: "交付物", message: "visualize: 落地页" },
    ],
  },
];

export const SCENARIOS: readonly Scenario[] = SCENARIO_GROUPS.flatMap((group) => group.items);

/** 剧本的选择前缀（菜单行尾的等宽小字）；没有前缀的返回空串 */
export function scenarioPrefix(message: string): string {
  const head = message.split(" ")[0] ?? "";
  return head.includes(":") ? head : "";
}

/** 样板页 → 会话文档 */
export type GalleryToLive =
  | { source: "steer-gallery"; type: "theme"; dark: boolean }
  | { source: "steer-gallery"; type: "scenario"; message: string }
  | { source: "steer-gallery"; type: "reset"; slow: boolean }
  | { source: "steer-gallery"; type: "locale"; locale: Locale };

/** 会话文档 → 样板页 */
export type LiveToGallery =
  /** 挂载完成、监听已就位：样板页据此把当前主题与语言补发过来 */
  | { source: "steer-live"; type: "ready" }
  /** 流式位：流式中剧本菜单禁用（中途插话会让两段确定文本的剧本叠在一起） */
  | { source: "steer-live"; type: "streaming"; value: boolean };

export const GALLERY_SOURCE = "steer-gallery";
export const LIVE_SOURCE = "steer-live";
