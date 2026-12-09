/**
 * visualize 工具结果卡（动作面走本仓库的外壳通道）：模型的交付物引用变成一张带打开动作的小卡。它从不把模型
 * 文本插进 HTML、不读文件本身，只把路径交给外壳通道（桥按会话 cwd 解析）。
 *
 * details 是模型可控数据：先验形状再采信（detailsOf），打开前做二次校验
 * （safeWorkspacePath）——后端的 visualize 工具已经校验过一轮，
 * 这里再挡一道：绝对路径与 `..` 逃逸一律不动。
 *
 * 有意偏差：Steer 没有 diff sheet，「对比」落成两个打开动作
 * （当前 + 上一版）加一条 Diff caption；web 可渲染类型（html/htm/png/jpg/
 * jpeg/gif/svg/pdf）在应用内浏览器 sheet 打开（openFileInBrowser，宿主拼
 * file:// 复用 browserSheetRequested 白名单），其余交系统默认应用（openFile）。
 */
import type { ReactNode } from "react";
import { If, Text, View } from "../ui/nsh";
import { Glyph } from "../ui/glyphs";
import { SHEET_FONT, SHEET_MONO } from "../ui/fonts";
import { token } from "../ui/tokens";
import { K, t } from "../ui/i18n";
import { openFile, openFileInBrowser } from "../bridge/shell";
import { registerToolCard, type ToolCardProps } from "./tool-cards";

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

/** 二次校验：相对路径、无 `..` 段。存在性归宿主（桥解析不到就拒绝） */
export function safeWorkspacePath(path: string): boolean {
  if (!path || path.startsWith("/") || path.startsWith("\\")) return false;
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

/** 卡上的文件动作按钮：描边小按钮 */
function ActionButton(props: { testID: string; label: string; onPress: () => void }) {
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={props.label}
      class="rounded-(--radius-small) border border-line hover:bg-hover active:opacity-70 focus-visible:bg-hover"
      style={{ paddingVertical: "var(--space-1)", paddingHorizontal: "var(--space-4)" }}
      onPress={props.onPress}
    >
      <Text class="text-ui-sm leading-[16px] text-foreground" style={{ fontFamily: SHEET_FONT }}>
        {props.label}
      </Text>
    </View>
  );
}

/**
 * 一张小的文件引用卡：图标 + 标题（caption 无则文件名）+ 相对路径 + 动作。
 * before 存在时多一个「打开上一版」动作和一条 Diff caption；html 交付物
 * 带一行「本地文件；脚本会运行」提示（打开 before 也走浏览器 sheet，提示
 * 看两个路径）。
 */
export function VisualizeCard(props: ToolCardProps): ReactNode {
  const details = detailsOf(props.details);
  if (!details) return null;
  const hint = /\.html?$/i.test(details.path) || /\.html?$/i.test(details.before ?? "");
  return (
    <View
      testID="visualize-card"
      class="rounded-(--radius-control) border border-line bg-inset"
      style={{ paddingVertical: "var(--space-4)", paddingHorizontal: "var(--space-5)", gap: "var(--space-1)" }}
    >
      <View class="flex-row items-center gap-1.5">
        <Glyph
          name={isWebRenderable(details.path) ? "globe" : "file"}
          size={12}
          tint={token("muted-foreground")}
        />
        <Text
          testID="visualize-filename"
          class="text-ui-base leading-[18px] text-foreground"
          style={{ fontFamily: SHEET_FONT, flex: 1 }}
        >
          {details.caption ?? baseName(details.path)}
        </Text>
      </View>
      <Text testID="visualize-path" class="text-ui-xs leading-[15px] text-faint" style={{ fontFamily: SHEET_MONO }}>
        {details.path}
      </Text>
      <If when={!!details.before}>
        <Text
          testID="visualize-diff-note"
          class="text-ui-xs leading-[15px] text-muted-foreground"
          style={{ fontFamily: SHEET_MONO }}
        >
          {`Diff: ${details.before} → ${details.path}`}
        </Text>
      </If>
      <View class="flex-row items-center gap-1.5" style={{ marginTop: 2 }}>
        <ActionButton
          testID="visualize-open"
          label={t(K.visualize.open)}
          onPress={() => openDeliverable(details.path)}
        />
        <If when={!!details.before}>
          {() => (
            <ActionButton
              testID="visualize-open-before"
              label={t(K.visualize.openBefore)}
              onPress={() => openDeliverable(details.before ?? "")}
            />
          )}
        </If>
      </View>
      <If when={hint}>
        <Text testID="visualize-scripts-note" class="text-ui-2xs leading-[14px] text-faint" style={{ fontFamily: SHEET_FONT }}>
          {t(K.visualize.localScripts)}
        </Text>
      </If>
    </View>
  );
}

// 装配期注册：同名再注册是替换，重载安全
registerToolCard("visualize", VisualizeCard);
