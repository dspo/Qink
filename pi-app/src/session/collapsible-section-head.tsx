/**
 * 可折叠分区头（共用件）：横幅明细里的分区头（六面 + 警告段）与转录里同构的
 * 折叠行共用一套交互与措辞，避免两处各写一份后漂移（评审 N2）。
 *
 * 交互契约：整行 role=button（hover/focus 高亮与横幅摘要行同款）、对侧 flex
 * 撑开、行尾 caret（Glyph 自带 aria-hidden）；`expanded` 走 aria-expanded，
 * 读屏文案走 i18n 模板 `sectionState`（`%{label} · %{state}`——分隔符不硬编码
 * 中文全角逗号，en 下不再念成 "Skills，expanded"，评审 N1）。
 */
import type { ReactNode } from "react";
import { K, t } from "../ui/i18n";
import { Glyph } from "../ui/glyphs";
import { Text, View } from "../ui/nsh";
import { SHEET_FONT } from "../ui/fonts";
import { token } from "../ui/tokens";

export function CollapsibleSectionHead(props: {
  /** 头行的测试位（各分区各自命名，保持既有测试选择器不变） */
  testID?: string;
  /** 标题文本的测试位（有的分区单独断言标题） */
  labelTestID?: string;
  /** 标题文本（含计数等已拼好的内容） */
  label: string;
  open: boolean;
  onPress: () => void;
  /** 标题与行尾 caret 之间的附加内容（锁标、计数徽标等） */
  children?: ReactNode;
}) {
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={t(K.session.loadout.sectionState, {
        label: props.label,
        state: t(props.open ? K.session.loadout.sectionExpanded : K.session.loadout.sectionCollapsed),
      })}
      accessibilityState={{ expanded: props.open }}
      class="flex-row items-center gap-2 rounded-(--radius-small) px-0.5 py-1 hover:bg-hover active:opacity-70 focus-visible:bg-hover"
      onPress={props.onPress}
    >
      <Text testID={props.labelTestID} class="text-ui-base leading-[18px] text-muted-foreground" style={{ fontFamily: SHEET_FONT }}>
        {props.label}
      </Text>
      {props.children}
      <View style={{ flex: 1 }} />
      <Glyph name={props.open ? "caret-down" : "caret-right"} size={9} tint={token("faint")} />
    </View>
  );
}
