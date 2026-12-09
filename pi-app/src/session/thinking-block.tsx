/**
 * 思考泳道，Pi TUI 的形状——没有 header、
 * 没有 caret、没有单独控件。首行是触发条；展开露出其余，走 Collapsible 的
 * reveal。流式默认展开并显示每一行；settled 默认折叠。
 * 开合状态按条目 id 存在模块 signal 里（窗口化会回收行，状态不活在行里）。
 *
 * 正文走 Markdown 管线（breaks：单换行即换行——思考是一行一行的，软换行
 * 按空格会糊成一段），流式期间 streaming 补全半开语法。观感保持斜体轻字重：
 * 基调定在根上（root 的 13/18、300、斜体、muted-foreground），部件只做例外。
 * 不逐部件补是为列表——CommonMark 的紧列表条目内容不包 <p>，文本直接落在
 * <li> 上，部件级样式盖不住它；补了 listItem，下一个未覆盖的部件还会再漏。
 * 根级继承一次定死，与 entry-row 正文同一策略。例外共三处，理由见下方各
 * 注释：围栏代码块回正体（合成伪斜体不可读）、粗体抬 500（300 下 bolder
 * 只到 400 看不出）、行内代码保斜体（维持行的节奏）。
 * 首行触发条仍是纯文本：正文渲染的是「其余行」，首行被摘出去当触发条——
 * 首行恰是围栏/列表开头这类跨行语法时正文的解析会差一点，已知取舍。
 * 点击折叠与拖选文本是两种交互：nsh 的 onPress 在选区落在本块内时不触发。
 */
import { signal } from "@preact/signals-core";
import { If, Text, View } from "../ui/nsh";
import { Collapsible } from "../ui/collapsible";
import { Markdown } from "@steer/markdown";
import { SHEET_FONT, SHEET_MONO } from "../ui/fonts";
import { token } from "../ui/tokens";
import { K, t } from "../ui/i18n";
import { useReactive } from "../ui/reactive";
import type { AssistantEntry } from "../store/transcript";

const expanded = signal<Record<string, boolean>>({});

function isOpen(id: string): boolean {
  return expanded.value[id] ?? false;
}

function toggle(id: string): void {
  expanded.value = { ...expanded.value, [id]: !isOpen(id) };
}

export function ThinkingBlock(props: { entry: () => AssistantEntry; streaming: () => boolean }) {
  useReactive();
  const entry = () => props.entry();
  const thoughts = () => entry().thoughts ?? "";
  const running = () => props.streaming() && !entry().pi?.settled;
  const open = () => running() || isOpen(entry().id);
  const lines = () => thoughts().split("\n");
  const firstIndex = () => {
    const index = lines().findIndex((line) => line.trim().length > 0);
    return index < 0 ? 0 : index;
  };
  const firstLine = () => lines()[firstIndex()]?.trim() ?? "";
  const rest = () => lines().slice(firstIndex() + 1).join("\n").replace(/\s+$/, "");
  return (
    <If when={!!thoughts()}>
      <View testID="thinking" style={{ userSelect: "text" }}>
        <Collapsible
          open={open()}
          reveal
          content={
            <View
              testID="thinking-body"
              role="button"
              accessibilityLabel={t(K.session.thinking)}
              style={{ paddingVertical: "var(--space-1)", userSelect: "text" }}
              onPress={() => toggle(entry().id)}
            >
              <If when={!!rest()}>
                <Markdown
                  markdown={rest()}
                  options={{ streaming: running(), breaks: true }}
                  selectable
                  style={{ gap: "var(--space-2)" }}
                  styles={{
                    // 基调只在根部：p、li（紧列表不包 p）等全部继承，行内排版
                    // 不随块类型跳字号/字重；与 entry-row 的 root 用法一致
                    root: {
                      fontFamily: SHEET_FONT,
                      fontSize: "var(--text-reading-base)",
                      lineHeight: "1.6",
                      fontStyle: "italic",
                      fontWeight: "var(--font-weight-regular)",
                      color: token("muted-foreground"),
                    },
                    // Fenced code stays upright: slanted mono blocks read
                    // poorly (R1 browser finding); set on pre so pre>code and
                    // shiki spans inherit. Inline code keeps italic, rendered
                    // with the bundled JetBrains Mono true-italic face.
                    codeBlock: { fontStyle: "normal", fontWeight: 400 },
                    // regular 基调下显式抬到 500，保证加粗对比（评审 R2）
                    strong: { fontWeight: 500 },
                    // 行内代码与周围的斜体基调协调：保留 mono 区分代码，但
                    // 继承斜体/regular/同字号，去掉正文级 .md-code 的芯片 chrome
                    // （背景/边框/上下内边距）——芯片盒会撑破行高、叠压相邻行，
                    // 0.92em + 正体也会打断行的节奏
                    code: {
                      fontFamily: SHEET_MONO,
                      fontSize: "1em",
                      fontStyle: "italic",
                      fontWeight: "var(--font-weight-regular)",
                      color: token("code"),
                      backgroundColor: "transparent",
                      borderWidth: 0,
                      borderRadius: 0,
                      padding: 0,
                    },
                  }}
                />
              </If>
            </View>
          }
        >
          <View
            role="button"
            testID={`thinking-toggle-${entry().id}`}
            accessibilityLabel={t(K.session.thinking)}
            accessibilityState={{ expanded: open() }}
            tooltip={t(K.session.thinking)}
            class="hover:bg-hover active:opacity-70 focus-visible:bg-hover"
            style={{ flexDirection: "row", paddingVertical: "var(--space-1)", width: "100%" }}
            onPress={() => toggle(entry().id)}
          >
            {/* 两个 Text、每种折叠态一个、放在 If 分支里：numberOfLines 原地
                翻转的 Text 在原生后端会丢字符串（nsh 的实测注释）；折叠分支也
                像其他单行预览一样约束到行宽，省略号才生效 */}
            <If when={open()}>
              <Text
                class="text-ui-base leading-[18px] italic text-muted-foreground"
                style={{ fontFamily: SHEET_FONT, fontWeight: "var(--font-weight-regular)", flex: 1, minWidth: 0, userSelect: "text" }}
              >
                {firstLine() || t(K.session.thinkingCollapsed)}
              </Text>
            </If>
            <If when={!open()}>
              <Text
                class="text-ui-base leading-[18px] italic text-muted-foreground"
                style={{
                  fontFamily: SHEET_FONT,
                  fontWeight: "var(--font-weight-regular)",
                  numberOfLines: 1,
                  textOverflow: "ellipsis",
                  flex: 1,
                  minWidth: 0,
                  userSelect: "text",
                }}
              >
                {firstLine() || t(K.session.thinkingCollapsed)}
              </Text>
            </If>
          </View>
        </Collapsible>
      </View>
    </If>
  );
}
