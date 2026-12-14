/**
 * visualize 工具结果卡（v1 session/visualize-card.tsx 的 v2 重写，行为逐条照旧）：
 * 模型的交付物引用变成一张带打开动作的小卡——图标 + 标题（caption 无则文件名）
 * + 相对路径 + 动作。它从不把模型文本插进 HTML、不读文件本身，只把路径交给
 * 外壳通道（桥按会话 cwd 解析）。
 *
 * details 是模型可控数据：先验形状再采信（detailsOf），打开前做二次校验
 * （safeWorkspacePath）——后端的 visualize 工具已经校验过一轮，这里再挡一道：
 * 绝对路径与 `..` 逃逸一律不动。
 *
 * 有意偏差（v1 定案，照旧）：Steer 没有 diff sheet，「对比」落成两个打开动作
 * （当前 + 上一版）加一条 Diff caption；web 可渲染类型（html/htm/png/jpg/
 * jpeg/gif/svg/pdf）在应用内浏览器 sheet 打开（openFileInBrowser，宿主拼
 * file:// 复用 browserSheetRequested 白名单），其余交系统默认应用（openFile）。
 *
 * 视觉：shadcn/ui 的 Button + lucide 图标，Tailwind 类直接落在 v2 令牌上；
 * 无 CSS 文件。
 */
import type { ReactNode } from "react";
import { ExternalLinkIcon, FileIcon, GlobeIcon, HistoryIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import { openFile, openFileInBrowser } from "@/bridge/shell";
import { registerToolCard, type ToolCardProps } from "@/session/tool-cards";

/** structured details 承诺的形状（pi-harness visualize.ts 的 details 原样） */
interface FileDetails {
  kind: "file";
  path: string;
  before?: string;
  caption?: string;
}

/** 先验形状再采信：kind 必须 file、path 非空；before/caption 是非空字符串才带上 */
export function detailsOf(value: unknown): FileDetails | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.kind !== "file" || typeof raw.path !== "string" || raw.path.length === 0) return null;
  return {
    kind: "file",
    path: raw.path,
    ...(typeof raw.before === "string" && raw.before.length > 0 ? { before: raw.before } : {}),
    ...(typeof raw.caption === "string" && raw.caption.length > 0 ? { caption: raw.caption } : {}),
  };
}

/** 二次校验：相对路径、无 `..` 段。绝对路径一律不动——Unix 的 `/`、UNC 与根相对
 *  的 `\`、Windows 盘符的 `C:\` / `c:/`（盘符冒号后接任一斜杠，大小写都算）。
 *  存在性归宿主（桥解析不到就拒绝） */
export function safeWorkspacePath(path: string): boolean {
  if (!path || path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(path)) return false;
  return !path.split(/[\\/]/).includes("..");
}

/** 应用内浏览器 sheet 能直接呈现的类型：html/htm/png/jpg/jpeg/gif/svg/pdf */
export function isWebRenderable(path: string): boolean {
  return /\.(html?|png|jpe?g|gif|svg|pdf)$/i.test(path);
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/**
 * 一个打开动作：先二次校验，再按类型路由——web 可渲染走浏览器 sheet，其余交
 * 系统。actions 是测试注入口（bun 同进程并行跑文件、共享全局 window，组件
 * 测试不能依赖全局通道的现场）；生产走默认的外壳通道绑定。
 */
export function openDeliverable(
  path: string,
  actions: { browser: (path: string) => Promise<void>; system: (path: string) => Promise<void> } = {
    browser: openFileInBrowser,
    system: openFile,
  },
): void {
  if (!safeWorkspacePath(path)) return;
  if (isWebRenderable(path)) void actions.browser(path);
  else void actions.system(path);
}

/**
 * 一张小的文件引用卡（注册到 tool-cards 的 visualize 渲染器）：图标 + 标题
 * （caption 无则文件名）+ 相对路径 + 动作。before 存在时多一个「打开上一版」
 * 动作和一条 Diff caption；html 交付物带一行「本地文件；脚本会运行」提示
 * （打开 before 也走浏览器 sheet，提示看两个路径）。
 */
export function VisualizeCard(props: ToolCardProps): ReactNode {
  useReactive();
  const details = detailsOf(props.details);
  if (!details) return null;
  const hint = /\.html?$/i.test(details.path) || /\.html?$/i.test(details.before ?? "");
  return (
    <div data-testid="visualize-card" className="flex flex-col gap-1 rounded-lg border border-border bg-card px-3 py-2.5">
      <div className="flex items-center gap-1.5">
        {isWebRenderable(details.path) ? (
          <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        ) : (
          <FileIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
        <span data-testid="visualize-filename" className="min-w-0 flex-1 truncate text-sm leading-5 text-foreground">
          {details.caption ?? baseName(details.path)}
        </span>
      </div>
      {/* 相对路径是标识符：等宽 */}
      <p data-testid="visualize-path" className="truncate font-mono text-xs leading-4 text-faint">
        {details.path}
      </p>
      {details.before ? (
        <p data-testid="visualize-diff-note" className="truncate font-mono text-xs leading-4 text-muted-foreground">
          {`Diff: ${details.before} → ${details.path}`}
        </p>
      ) : null}
      <div className="mt-0.5 flex items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="visualize-open"
          aria-label={t(K.visualize.open)}
          title={t(K.visualize.open)}
          onClick={() => openDeliverable(details.path)}
        >
          <ExternalLinkIcon />
          {t(K.visualize.open)}
        </Button>
        {details.before ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="visualize-open-before"
            aria-label={t(K.visualize.openBefore)}
            title={t(K.visualize.openBefore)}
            onClick={() => openDeliverable(details.before ?? "")}
          >
            <HistoryIcon />
            {t(K.visualize.openBefore)}
          </Button>
        ) : null}
      </div>
      {hint ? (
        <p data-testid="visualize-scripts-note" className="text-2xs leading-4 text-faint">
          {t(K.visualize.localScripts)}
        </p>
      ) : null}
    </div>
  );
}

// 装配期注册（tool-row.tsx 引本模块）：同名再注册是替换，重载安全
registerToolCard("visualize", VisualizeCard);
