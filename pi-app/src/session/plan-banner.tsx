/**
 * 计划横幅（ plan-banner.tsx 的移植）：计划还有活没干完时，composer
 * 上方一条安静的横幅，显示计划此刻的当前项——进行中的一步在 braille
 * spinner 下转动，没有进行的就在下一步下停着。点击打开计划面板；全部干完
 * 或还没有计划就不画。enabled:false（todos 扩展被关）时横幅仍在（面板通道
 * 保留），只是多一行 faint 提示——模型侧已经没有 todo_* 可用。
 *
 * 数据是事件驱动的投影（store 的 sessionPlans，三个刷新源见 sessions.ts），
 * 这里没有轮询；刷新源：装载的 list、todo_* 工具事件、write 应答。
 */
import { useSignal, useSignalEffect } from "@preact/signals-react";
import { If, Text, View } from "../ui/nsh";
import { Glyph, motionStyle, reduceMotion } from "../ui/glyphs";
import { token } from "../ui/tokens";
import { K, t } from "../ui/i18n";
import { useReactive } from "../ui/reactive";
import { planCurrentItem, planFor, planHasItems } from "../store/sessions";
import { openPlanPanel } from "./plan-panel";

/** Braille 点阵 spinner：TUI 的进度 glyph（与工具卡页脚同一个惯例） */
const BRAILLE = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function BrailleSpinner(props: { active: boolean }) {
  // 自己的帧：共享一个帧会被别处的 interval 推着跳
  const spin = useSignal(0);
  useSignalEffect(() => {
    if (!props.active || reduceMotion()) return;
    const timer = setInterval(() => (spin.value = (spin.value + 1) % BRAILLE.length), 80);
    return () => clearInterval(timer);
  });
  // 静止时一个暗帧：计划在等，不是坏了（ 同一语义）
  return (
    <Text testID="plan-banner-spinner" class="text-[12px] leading-[12px]" style={{ color: props.active ? token("brand") : token("faint") }}>
      {props.active ? BRAILLE[spin.value] : "⠸"}
    </Text>
  );
}

export function PlanBanner(props: { sessionId: string }) {
  useReactive();
  const record = () => planFor(props.sessionId);
  const item = () => (record() ? planCurrentItem(record()!.plan) : null);
  // 首次 list 应答之前 enabled 是 unknown：不画，避免 mount 与首答之间的闪烁
  const shown = () => record() !== undefined && record()!.enabled !== undefined && item() !== null;
  // If 的 children 是急切求值的 JSX：里面全部防御读，不画时也不能抛
  return (
    <If when={shown()}>
      <View
        role="button"
        testID="plan-banner"
        accessibilityLabel={t(K.plan.banner)}
        class="flex-row items-center gap-2 rounded-xl border border-line bg-card px-3 py-2 hover:bg-hover active:opacity-80"
        style={{ ...motionStyle("fast") }}
        onPress={() => openPlanPanel(props.sessionId)}
      >
        <BrailleSpinner active={item()?.active === true} />
        <Text class="flex-1 text-[12px] text-foreground" numberOfLines={1}>
          {item()?.title ?? ""}
        </Text>
        <If when={record()?.enabled === false && planHasItems(record()!.plan)}>
          <Text testID="plan-banner-disabled" class="text-[10.5px] text-faint">
            {t(K.plan.disabled)}
          </Text>
        </If>
        <Glyph name="caret-right" size={11} tint={token("faint")} />
      </View>
    </If>
  );
}
