/**
 *  session-banner.tsx 的移植：转录的第一行（issue #20 §4.2），`List`
 * 的 header，随滚动离开；空会话不画。**这条线只画有事实的部分**—— 的
 * banner 是 harness 首帧快照（`pi <version> · model · thinking` + 技能/扩展/
 * 警告计数 + 展开明细），本线没有 banner 数据源：`pi <version>` 前缀、
 * skills/extensions/warnings 计数与明细这几样不画（缝留在这里，Pi 的版本号
 * 与扩展清单等宿主透传后照  补）；模型与思考档位读 live 视图
 * （ 同样是 live 赢过 banner 首帧）。
 */
import { signal } from "@preact/signals-core";
import { If, Text, View } from "../ui/nsh";
import { Glyph } from "../ui/glyphs";
import { SHEET_FONT } from "../ui/fonts";
import { token } from "../ui/tokens";
import { viewFor } from "../store/sessions";
import { useReactive } from "../ui/reactive";

/** 每个 session id 一个开合位（List 的 header 也会被窗口化，状态不放在行里） */
const open = signal<Record<string, boolean>>({});

function toggle(id: string): void {
  open.value = { ...open.value, [id]: !open.value[id] };
}

export function SessionBanner(props: { sessionId: string; banner?: () => undefined }) {
  useReactive();
  const live = () => viewFor(props.sessionId);
  // ：banner 是首帧快照，composer 的换模型落在 session.info，live 赢。
  // 本线没有 banner 快照，两处都读 live。
  const model = () => live()?.model;
  const thinking = () => live()?.thinkingLevel;
  const summary = () => {
    const parts: string[] = [];
    if (model()) parts.push(model()!.id || model()!.name || "");
    if (thinking() && thinking() !== "off") parts.push(`thinking ${thinking()}`);
    return parts.filter(Boolean).join(" · ");
  };
  // 没有事实就不画 banner（从不画假的「0 个技能」行）
  if (!model() && !thinking()) return null;
  const isOpen = () => open.value[props.sessionId] ?? false;
  // 明细数据源（skills/extensions/warnings）这条线还没有：没有明细就不画展开
  // 控件（caret + role=button + 空明细 View）——按下去什么都没的控件比不给更糟
  // （评审 nit 7）。数据到位把 hasDetail 接上即放开
  const hasDetail = () => false;
  return (
    <View testID="session-banner" style={{ gap: 4, paddingBottom: 6, userSelect: "text" }}>
      <View
        role={hasDetail() ? "button" : undefined}
        testID="session-banner-toggle"
        accessibilityLabel={summary()}
        tooltip={summary()}
        class={hasDetail() ? "flex-row items-center gap-2 rounded-md px-0.5 py-1 hover:bg-hover focus-visible:bg-hover" : "flex-row items-center gap-2 rounded-md px-0.5 py-1"}
        onPress={hasDetail() ? () => toggle(props.sessionId) : undefined}
      >
        <If when={!!model()}>
          {() => (
            <Text class="text-[12px] font-medium text-foreground" style={{ fontFamily: SHEET_FONT }}>
              {model()!.id || model()!.name}
            </Text>
          )}
        </If>
        <If when={!!thinking() && thinking() !== "off"}>
          <>
            <Text class="text-[12px] text-faint">·</Text>
            <Text class="text-[12px] text-muted-foreground" style={{ fontFamily: SHEET_FONT }}>
              {`thinking ${thinking()}`}
            </Text>
          </>
        </If>
        {/*  在这段有：`pi <version>`（SHEET_MONO）、右侧的技能/扩展/
            警告计数、警告的 alert glyph、展开后的 Group 明细（文案键
            K.banner.* 已备好）。这条线没有对应数据源，不画。 */}
        <View style={{ flex: 1 }} />
        <If when={hasDetail()}>
          <Glyph name={isOpen() ? "caret-down" : "caret-right"} size={9} tint={token("faint")} />
        </If>
      </View>
      <If when={hasDetail() && isOpen()}>
        {/* 明细同上：skills/extensions/warnings 这条线上没有，展开暂为空——
            数据到了照  的 Group 画 */}
        <View testID="session-banner-detail" style={{ gap: 8, paddingLeft: 12 }} />
      </If>
    </View>
  );
}
