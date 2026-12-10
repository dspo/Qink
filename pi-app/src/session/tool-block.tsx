/**
 * 工具调用块（issue #20 §4.5，对照 Pi TUI 修订过）：一次
 * 工具调用是一块带底纹的文本块——没有标题栏、没有种类图标、没有 caret。
 * 收拢时是输入的第一行加 `...`；展开是输入与输出。整块（含正文）是折叠/
 * 展开的点击目标。
 *
 * 页脚是唯一一行 chrome：状态 spinner/勾/警、耗时、退出码，然后复制图标，
 * 与正文之间隔一条几乎看不见的发丝线。正文里不带状态——命令以 `$` 开头，
 * 不是状态 glyph。
 *
 * 数据面照实：本线的 toolKind/diffs/locations/exitCode/截断信息由 Store 从
 * Pi 原生 details 派生（deriveToolFacts），与 nsh 的 ToolEntry 同形。
 * 「打开文件」走外壳通道（src/bridge/shell.ts，read/edit/write 卡）；「打开
 * 完整输出」仍依赖外壳的编辑器 sheet，这条线上不画；复制保留。
 */
import { signal, useSignal, useSignalEffect } from "@preact/signals-react";
import { If, Scroll, Text, View } from "../ui/nsh";
import { Glyph, reduceMotion } from "../ui/glyphs";
import { SHEET_MONO } from "../ui/fonts";
import { token } from "../ui/tokens";
import { K, t } from "../ui/i18n";
import { useReactive } from "../ui/reactive";
import { CopyButton } from "./copy-button";
import { openFile } from "../bridge/shell";
import { toolCardFor, type ToolCardProps } from "./tool-cards";
// 装配期注册的卡（visualize-card / ask-result-card 自注册进注册表）：不引它，注册表永远空
import "./visualize-card";
import "./ask-result-card";
import type { DiffBlock, ToolEntry } from "../store/transcript";

/** 每个 toolCallId 一个开合位（issue #20 §10.1）：状态活在模块表里，不活在
 * 会被窗口化回收的行里 */
const expanded = signal<Record<string, boolean>>({});

function isOpen(id: string): boolean {
  return expanded.value[id] ?? false;
}

function toggle(id: string): void {
  expanded.value = { ...expanded.value, [id]: !isOpen(id) };
}

/** Tool output: Geist Mono 正体、ui-base/18px、light 300 基调（与 thinking/entry-row 同套）. */
const CONTENT = { fontFamily: SHEET_MONO, fontSize: "var(--text-ui-base)", lineHeight: "18px", fontWeight: "var(--font-weight-light)" } as const;
/** 页脚/meta：比正文小一档 */
const META = { fontFamily: SHEET_MONO, fontSize: "var(--text-ui-xs)", lineHeight: "14px", fontWeight: 400 } as const;

/** `1.8s`、`420ms`：一眼的执行耗时 */
function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

const KINDS = ["execute", "read", "edit", "write", "search"];

/** 一行工具：有注册卡且结果带 details 时走卡，否则紧凑块 */
export function ToolBlock(props: { entry: () => ToolEntry; isLast: () => boolean }) {
  useReactive();
  const entry = () => props.entry();
  const details = () => entry().meta?.details;
  const card = () => (details() !== undefined ? toolCardFor(entry().name ?? "") : undefined);
  const state = (): ToolCardProps["state"] => {
    const status = entry().status;
    return status === "failed" ? "failed" : status === "in_progress" || status === "pending" ? "running" : "done";
  };
  return (
    <If when={card()} else={<CompactTool entry={props.entry} />}>
      {(renderer) => {
        const Card = renderer();
        return (
          <View testID="tool-card">
            <Card
              name={entry().name ?? entry().title}
              entryId={entry().id}
              rawInput={entry().rawInput}
              details={details()}
              state={state()}
              isLast={props.isLast()}
            />
          </View>
        );
      }}
    </If>
  );
}

function CompactTool(props: { entry: () => ToolEntry }) {
  useReactive();
  const entry = () => props.entry();
  const open = () => isOpen(entry().toolCallId);
  const emptyBody = () => {
    const value = entry();
    return !(value.output ?? "") && (value.diffs ?? []).length === 0 && value.rawInput === undefined && !pathOf(value);
  };
  return (
    <View testID="tool-call" accessibilityLabel={toolLabel(entry())} style={{ gap: "var(--space-3)" }}>
      <View
        role="button"
        testID={entry().toolKind === "execute" ? "tool-toggle" : `tool-toggle-${entry().toolKind ?? "other"}`}
        tooltip={t(K.tool.output)}
        accessibilityLabel={toolLabel(entry())}
        class="rounded-(--radius-control) bg-inset hover:bg-hover active:opacity-70 focus-visible:bg-hover"
        style={{ paddingVertical: "var(--space-3)", paddingHorizontal: "var(--space-5)", gap: "var(--space-2)", userSelect: "text" }}
        onPress={() => toggle(entry().toolCallId)}
      >
        <If when={!open()}>
          <Text testID="tool-preview" class="text-foreground" style={{ ...CONTENT, numberOfLines: 1, flex: 1 }}>
            {previewOf(entry())}
          </Text>
        </If>
        <If when={open()}>
          <If when={emptyBody()}>
            <Text testID="tool-fallback" class="text-foreground" style={CONTENT}>
              {entry().title || entry().name || "tool"}
            </Text>
          </If>
          <Body entry={entry} />
        </If>
        <TruncatedNote entry={entry} />
        {/* 唯一一行 chrome，前面隔一条几乎看不见的发丝线 */}
        <View style={{ height: 1, backgroundColor: token("line"), opacity: 0.7 }} />
        <Footer entry={entry} />
      </View>
    </View>
  );
}

/** 页脚：状态、耗时、退出码，然后复制 */
function Footer(props: { entry: () => ToolEntry }) {
  const entry = props.entry;
  const stats = () => entry().meta;
  const copy = () => copyAction(entry());
  return (
    <View testID="tool-footer" class="flex-row items-center gap-1.5">
      <StatusMark entry={entry} />
      <If when={!!stats()?.durationMs}>
        {() => (
          <Text testID="tool-duration" class="text-faint" style={META}>
            {formatDuration(stats()!.durationMs!)}
          </Text>
        )}
      </If>
      <If when={typeof stats()?.exitCode === "number"}>
        {() => (
          <Text testID="tool-exit" style={{ ...META, color: stats()!.exitCode === 0 ? token("up") : token("destructive") }}>
            {`exit ${stats()!.exitCode}`}
          </Text>
        )}
      </If>
      <If when={!!openFileTarget(entry())}>
        {() => <OpenFileButton path={openFileTarget(entry())!} />}
      </If>
      <If when={!!copy()}>
        {() => (
          <CopyButton
            testID={copy()!.testID}
            flashKey={() => `${entry().toolCallId}:copy`}
            label={copy()!.label}
            text={() => copy()!.text}
          />
        )}
      </If>
      <View style={{ flex: 1 }} />
    </View>
  );
}

/** read/edit/write 的「打开文件」：路径取自工具参数（模型可控，只交给外壳的
 * token 校验，不进 DOM）；执行中文件还没落地，不画 */
export function openFileTarget(entry: ToolEntry): string | undefined {
  const kind = entry.toolKind;
  if (kind !== "read" && kind !== "edit" && kind !== "write") return undefined;
  if (entry.status === "pending" || entry.status === "in_progress") return undefined;
  return pathOf(entry);
}

/** 一个图标：与复制同款排布，动作交给外壳通道 */
function OpenFileButton(props: { path: string }) {
  const label = t(K.tool.openFile);
  return (
    <View
      role="button"
      testID="tool-open-file"
      accessibilityLabel={label}
      tooltip={label}
      class="h-5 w-5 items-center justify-center rounded-(--radius-small) self-start hover:bg-hover active:opacity-70 focus-visible:bg-hover"
      onPress={() => void openFile(props.path)}
    >
      <Glyph name="file" size={10} tint={token("muted-foreground")} />
    </View>
  );
}

/** Braille 点阵 spinner：TUI 的进度 glyph（不是发光的点） */
const BRAILLE = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function BrailleSpinner() {
  // 每张卡自己的帧：共享一个帧会被每张运行中的卡的 interval 推着跳
  const spin = useSignal(0);
  useSignalEffect(() => {
    if (reduceMotion()) return;
    const timer = setInterval(() => (spin.value = (spin.value + 1) % BRAILLE.length), 80);
    return () => clearInterval(timer);
  });
  return (
    <Text testID="tool-running" style={{ ...META, color: token("muted-foreground") }}>
      {BRAILLE[spin.value]}
    </Text>
  );
}

function StatusMark(props: { entry: () => ToolEntry }) {
  const status = () => props.entry().status;
  const running = () => status() === "pending" || status() === "in_progress";
  return (
    <>
      <If when={running()}>
        <BrailleSpinner />
      </If>
      <If when={status() === "failed"}>
        <Glyph name="alert" size={10} tint={token("destructive")} />
      </If>
      <If when={!running() && status() !== "failed"}>
        <Glyph name="check" size={10} tint={token("up")} />
      </If>
    </>
  );
}

// --- 正文 ---------------------------------------------------------------------

/** 种类的正文是响应式分支：回收的细胞可能变成另一种类。只有展开才渲染 */
function Body(props: { entry: () => ToolEntry }) {
  const kind = () => props.entry().toolKind;
  return (
    <>
      <If when={kind() === "execute"}>
        <ExecuteBody entry={props.entry} />
      </If>
      <If when={kind() === "read"}>
        <ReadBody entry={props.entry} />
      </If>
      <If when={kind() === "edit" || kind() === "write"}>
        <EditBody entry={props.entry} />
      </If>
      <If when={kind() === "search"}>
        <SearchBody entry={props.entry} />
      </If>
      <If when={!KINDS.includes(kind() ?? "")}>
        <OtherBody entry={props.entry} />
      </If>
    </>
  );
}

/** 输出泳道：一个 Scroll，鼠标拖选能跨行。输出是预格式化文本——换行与
 * 缩进原样保留（pre-wrap：长行仍折行，不横向滚） */
function OutputLane(props: { entry: () => ToolEntry; testID?: string }) {
  const output = () => props.entry().output ?? "";
  return (
    <If when={output().length > 0}>
      <View testID={props.testID ?? "tool-full-output"} style={{ maxHeight: 360 }}>
        <Scroll style={{ maxHeight: 348 }}>
          <Text class="text-muted-foreground" style={{ ...CONTENT, whiteSpace: "pre-wrap", userSelect: "text" }}>
            {output()}
          </Text>
        </Scroll>
      </View>
    </If>
  );
}

function ExecuteBody(props: { entry: () => ToolEntry }) {
  const command = () => commandOf(props.entry());
  return (
    <View testID="tool-body" style={{ gap: "var(--space-2)" }}>
      <If when={!!command()}>
        <Text testID="tool-command" class="text-foreground" style={CONTENT}>
          {`$ ${command()}`}
        </Text>
      </If>
      <OutputLane entry={props.entry} />
    </View>
  );
}

function ReadBody(props: { entry: () => ToolEntry }) {
  return (
    <View testID="tool-body" style={{ gap: "var(--space-2)" }}>
      <Text testID="tool-params" class="text-foreground" style={CONTENT}>
        {inputLine(props.entry())}
      </Text>
      <OutputLane entry={props.entry} />
    </View>
  );
}

function EditBody(props: { entry: () => ToolEntry }) {
  const diffs = () => props.entry().diffs ?? [];
  // 汇总与 diffLines 同式：只数非空行。纯删除 hunk 的 newText 是 ""，
  // "".split("\n") 得 [""]（长度 1），不守卫会凭空报 +1（评审必修 1）
  const added = () => diffs().reduce((sum, diff) => sum + diff.newText.split("\n").filter((line) => line.length > 0).length, 0);
  const removed = () => diffs().reduce((sum, diff) => sum + (diff.oldText ?? "").split("\n").filter((line) => line.length > 0).length, 0);
  const output = () => props.entry().output ?? "";
  return (
    <View testID="tool-body" style={{ gap: "var(--space-2)" }}>
      <View class="flex-row items-baseline gap-2">
        <Text testID="tool-params" class="text-foreground" style={CONTENT}>
          {inputLine(props.entry())}
        </Text>
        <If when={added() > 0 || removed() > 0}>
          <View testID="tool-diff-summary" class="flex-row items-baseline gap-1">
            <Text style={{ ...CONTENT, color: token("up") }}>{`+${added()}`}</Text>
            <Text style={{ ...CONTENT, color: token("destructive") }}>{`−${removed()}`}</Text>
          </View>
        </If>
      </View>
      <If when={diffs().length > 0}>
        <View testID="tool-diff" style={{ maxHeight: 360 }}>
          <Scroll style={{ maxHeight: 348 }}>
            <View style={{ gap: "var(--space-1)" }}>
              {diffLines(diffs()).map((row, index) => (
                <Text key={index} style={{ ...CONTENT, color: row.tint, userSelect: "text" }}>
                  {row.text}
                </Text>
              ))}
            </View>
          </Scroll>
        </View>
      </If>
      <If when={output().length > 0}>
        <Text testID="tool-output" class="text-muted-foreground" style={{ ...CONTENT, whiteSpace: "pre-wrap", userSelect: "text" }}>
          {output()}
        </Text>
      </If>
    </View>
  );
}

function SearchBody(props: { entry: () => ToolEntry }) {
  return (
    <View testID="tool-body" style={{ gap: "var(--space-2)" }}>
      <Text testID="tool-params" class="text-foreground" style={CONTENT}>
        {inputLine(props.entry())}
      </Text>
      <OutputLane entry={props.entry} />
    </View>
  );
}

function OtherBody(props: { entry: () => ToolEntry }) {
  const input = () => {
    const raw = props.entry().rawInput;
    return raw !== undefined ? JSON.stringify(raw, null, 2) : "";
  };
  return (
    <View testID="tool-body" style={{ gap: "var(--space-2)" }}>
      <If when={!!input()}>
        <Text testID="tool-params" class="text-foreground" style={{ ...CONTENT, whiteSpace: "pre-wrap", userSelect: "text" }}>
          {input()}
        </Text>
      </If>
      <OutputLane entry={props.entry} />
    </View>
  );
}

/** pi 截断了这份输出：点名事实（完整输出的打开按钮依赖外壳通道，不画） */
function TruncatedNote(props: { entry: () => ToolEntry }) {
  const stats = () => props.entry().meta;
  return (
    <If when={!!stats()?.truncated}>
      <View class="flex-row items-center gap-2">
        <If when={!!stats()?.totalLines}>
          {() => (
            <Text testID="tool-total-lines" class="text-faint" style={META}>
              {t(K.tool.fullOutput, { count: stats()!.totalLines! })}
            </Text>
          )}
        </If>
      </View>
    </If>
  );
}

// --- 复制 ---------------------------------------------------------------------

/** 一个语境合适的复制动作：diff，否则输出，否则命令/输入 */
function copyAction(entry: ToolEntry): { testID: string; label: string; text: string } | null {
  const output = entry.output ?? "";
  const diffs = entry.diffs ?? [];
  if (diffs.length > 0) {
    return {
      testID: "tool-copy-diff",
      label: t(K.tool.copyDiff),
      text: diffLines(diffs)
        .map((row) => row.text)
        .join("\n"),
    };
  }
  if (output) return { testID: "tool-copy-output", label: t(K.tool.copyOutput), text: output };
  const command = commandOf(entry);
  if (entry.toolKind === "execute" && command) {
    return { testID: "tool-copy-command", label: t(K.tool.copyCommand), text: command };
  }
  if (entry.rawInput !== undefined) {
    return { testID: "tool-copy-input", label: t(K.tool.copyInput), text: JSON.stringify(entry.rawInput, null, 2) };
  }
  return null;
}

// --- 输入与助手 -----------------------------------------------------------------

function pathOf(entry: ToolEntry): string | undefined {
  const raw = entry.rawInput as { path?: unknown } | undefined;
  if (typeof raw?.path === "string" && raw.path) return raw.path;
  return entry.locations?.[0]?.path;
}

function commandOf(entry: ToolEntry): string {
  const raw = entry.rawInput as { command?: unknown } | undefined;
  return typeof raw?.command === "string" ? raw.command : "";
}

/** `read path:878-917`、`write path`、`edit path`、`grep pattern`、`bash $ cmd` */
function inputLine(entry: ToolEntry): string {
  const name = entry.name ?? entry.toolKind ?? "tool";
  const kind = entry.toolKind;
  if (kind === "execute") {
    const command = commandOf(entry);
    return command ? `$ ${command}` : entry.title;
  }
  if (kind === "read") {
    const path = pathOf(entry);
    if (!path) return entry.title;
    const raw = entry.rawInput as { line?: unknown; limit?: unknown } | undefined;
    const from = typeof raw?.line === "number" ? raw.line : undefined;
    const to = typeof raw?.limit === "number" && from !== undefined ? from + raw.limit - 1 : undefined;
    const range = from !== undefined ? `:${from}${to !== undefined ? `-${to}` : ""}` : "";
    return `${name} ${path}${range}`;
  }
  if (kind === "edit" || kind === "write") {
    const path = pathOf(entry);
    return path ? `${name} ${path}` : entry.title;
  }
  if (kind === "search") {
    const raw = entry.rawInput as { pattern?: unknown } | undefined;
    const pattern = typeof raw?.pattern === "string" ? raw.pattern : "";
    return pattern ? `${name} ${pattern}` : entry.title;
  }
  const json = entry.rawInput !== undefined ? JSON.stringify(entry.rawInput) : "";
  return json ? `${name} ${json}` : entry.title;
}

function firstLine(text: string): string {
  return (text.split("\n").find((line) => line.trim().length > 0) ?? "").trim();
}

/** 收拢卡的一行：输入的第一行，不是标题 */
function previewOf(entry: ToolEntry): string {
  return firstLine(inputLine(entry)) || entry.title;
}

function diffLines(diffs: DiffBlock[]): Array<{ text: string; tint: string }> {
  const rows: Array<{ text: string; tint: string }> = [];
  for (const diff of diffs) {
    for (const line of (diff.oldText ?? "").split("\n")) {
      if (line.length > 0) rows.push({ text: `-${line}`, tint: token("destructive") });
    }
    for (const line of diff.newText.split("\n")) {
      if (line.length > 0) rows.push({ text: `+${line}`, tint: token("up") });
    }
  }
  return rows;
}

/** 卡的读屏形状：工具、它的状态、它的退出码 */
function toolLabel(entry: ToolEntry): string {
  const state =
    entry.status === "in_progress" || entry.status === "pending"
      ? t(K.tool.running)
      : entry.status === "failed"
        ? t(K.tool.failed)
        : t(K.tool.done);
  const exit = typeof entry.meta?.exitCode === "number" ? ` · exit ${entry.meta.exitCode}` : "";
  return `${entry.title} · ${state}${exit}`;
}
